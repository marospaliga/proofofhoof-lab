import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, resolve, join, relative, sep } from 'node:path';

const root = resolve(process.argv[2] ?? 'dist');
const site = new URL(process.env.SITE_URL || 'http://localhost:4321');
const internalOrigins = new Set([site.origin, 'https://proofofhoof.pages.dev']);
const dynamicPaths = new Set(['/mcp']); // Cloudflare Pages function, not a static file.

function* filesIn(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* filesIn(path);
    else if (entry.isFile()) yield path;
  }
}

function decodeEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, entity) => {
    if (entity.startsWith('#')) {
      const codePoint = entity[1].toLowerCase() === 'x'
        ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return Number.isInteger(codePoint) && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint) : whole;
    }
    return named[entity.toLowerCase()] ?? whole;
  });
}

// Astro's static HTML uses ordinary tags/attributes. Skip raw text and comments
// rather than interpreting examples inside scripts or styles as real links.
function htmlInfo(source) {
  const tags = [];
  const anchors = new Set();
  const links = [];
  let title = null;
  const tagPattern = /<!--[\s\S]*?-->|<(script|style|textarea|title)\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/\1\s*>|<([a-z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  for (const match of source.matchAll(tagPattern)) {
    if (match[1]?.toLowerCase() === 'title' && !title) title = { text: decodeEntities(match[2]), offset: match.index };
    if (!match[3]) continue;
    const name = match[3].toLowerCase();
    const attrs = new Map();
    const attrPattern = /([^\s=/<>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
    for (const attr of match[4].matchAll(attrPattern)) {
      attrs.set(attr[1].toLowerCase(), decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? ''));
    }
    tags.push({ name, attrs, offset: match.index });
    if (attrs.has('id')) anchors.add(attrs.get('id'));
    if (name === 'a' && attrs.has('name')) anchors.add(attrs.get('name'));
    if (attrs.has('href')) links.push({ target: attrs.get('href'), offset: match.index });
  }
  return { tags, anchors, links, title };
}

function markdownInfo(source) {
  // Preserve newlines and offsets for diagnostic locations when dropping code.
  const blank = (text) => text.replace(/[^\n]/g, ' ');
  const withoutFrontmatter = source
    .replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, blank)
    .replace(/<!--[\s\S]*?-->/g, blank);
  let fence;
  const prose = withoutFrontmatter.split('\n').map((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          !marker[2].trim()) fence = undefined;
      return blank(line);
    }
    if (marker) {
      fence = marker[1];
      return blank(line);
    }
    return line;
  }).join('\n');
  const linksOnly = prose.replace(/(`+)[^\n]*?\1/g, blank);
  const { anchors, links } = htmlInfo(linksOnly);
  const slugs = new Map();
  const addHeading = (heading) => {
    const slug = decodeEntities(heading)
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
      .replace(/ /g, '-');
    const count = slugs.get(slug) ?? 0;
    slugs.set(slug, count + 1);
    anchors.add(count ? `${slug}-${count}` : slug);
  };
  for (const heading of prose.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/gm)) {
    addHeading(heading[1]);
  }
  for (const heading of prose.matchAll(/^([^\n]+)\r?\n {0,3}(?:=+|-+)[ \t]*$/gm)) {
    addHeading(heading[1]);
  }
  const linkPattern = /\]\(\s*(?:<([^>]+)>|((?:\\.|[^\s()]+|\([^()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>]+)>|(\S+))|<(https?:\/\/[^>\s]+)>/gm;
  for (const match of linksOnly.matchAll(linkPattern)) {
    links.push({
      target: decodeEntities((match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]).replace(/\\([()])/g, '$1')),
      offset: match.index,
    });
  }
  return { anchors, links };
}

function documentUrl(file) {
  // Directory-style output (Astro trailingSlash: always).
  const path = file === 'index.html' ? '/' : file.endsWith('/index.html')
    ? `/${file.slice(0, -'index.html'.length)}` : `/${file}`;
  return new URL(path.split('/').map(encodeURIComponent).join('/'), site);
}

function main() {
  if (!existsSync(root)) {
    console.error(`No HTML pages: build the site first (${root}).`);
    return 1;
  }
  const files = new Set([...filesIn(root)].map((path) => relative(root, path).split(sep).join('/')));
  const documents = new Map();
  const errors = [];
  let checkedLinks = 0;
  let pageCount = 0;
  // Accessibility checks and links can report offsets out of source order.
  // Index only failing documents, once each, then count preceding newlines.
  const indexes = new Map();
  const fail = (file, source, offset, message) => {
    let breaks = indexes.get(file);
    if (!breaks) {
      breaks = [];
      for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) {
        breaks.push(i);
      }
      indexes.set(file, breaks);
    }
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (breaks[mid] < offset) low = mid + 1;
      else high = mid;
    }
    const line = low + 1;
    errors.push(`${file}:${line}: ${message}`);
  };

  for (const file of [...files].sort()) {
    if (!/\.(?:html|md)$/.test(file)) continue;
    const source = readFileSync(join(root, file), 'utf8');
    // Google's verification file is a plain-text asset despite its suffix.
    if (/^google[\da-f]+\.html$/i.test(file) && source.trim() === `google-site-verification: ${file}`) continue;
    const html = file.endsWith('.html');
    const info = html ? htmlInfo(source) : markdownInfo(source);
    documents.set(file, { anchors: info.anchors, links: info.links, source });
    if (!html) continue;
    pageCount++;
    const htmlTag = info.tags.find(({ name }) => name === 'html');
    if (!htmlTag?.attrs.get('lang')?.trim()) fail(file, source, htmlTag?.offset ?? 0, 'missing non-empty html lang');
    if (!info.title?.text.trim()) fail(file, source, info.title?.offset ?? 0, 'missing non-empty title');
    if (!info.tags.some(({ name }) => name === 'h1')) fail(file, source, 0, 'missing h1');
    for (const tag of info.tags) {
      if (tag.name === 'img' && !tag.attrs.has('alt')) fail(file, source, tag.offset, 'img missing alt attribute');
    }
  }
  if (!pageCount) {
    console.error('No HTML pages: build the site first.');
    return 1;
  }

  for (const [file, { source, links }] of documents) {
    const base = documentUrl(file);
    for (const { target, offset } of links) {
      let url;
      try {
        url = new URL(target, base);
      } catch {
        fail(file, source, offset, `invalid link ${target}`);
        continue;
      }
      if (!internalOrigins.has(url.origin)) continue;
      checkedLinks++;
      let path;
      let fragment;
      try {
        path = decodeURIComponent(url.pathname).replace(/^\/+/, '');
        fragment = decodeURIComponent(url.hash.slice(1));
      } catch {
        fail(file, source, offset, `invalid URL encoding in ${target}`);
        continue;
      }
      if (dynamicPaths.has(url.pathname)) continue;
      const candidates = [path, posix.join(path, 'index.html')];
      const found = candidates.find((candidate) => files.has(candidate));
      if (!found) {
        fail(file, source, offset, `missing target ${target}`);
      } else if (fragment && fragment !== 'top' && documents.has(found) &&
          !documents.get(found).anchors.has(fragment)) {
        fail(file, source, offset, `missing fragment ${target}`);
      }
    }
  }

  const summary = `Checked ${documents.size} documents and ${checkedLinks} internal links: ${errors.length} errors.`;
  if (errors.length) {
    console.error([...new Set(errors), summary].join('\n'));
    return 1;
  }
  console.log(summary);
  return 0;
}

process.exitCode = main();
