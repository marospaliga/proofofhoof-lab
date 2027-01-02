import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/check-links.mjs', import.meta.url));
const page = (body) => `<!doctype html><html lang="en"><head><title>Page</title></head><body><h1>Page</h1>${body}</body></html>`;

function check(t, files) {
  const dist = mkdtempSync(join(tmpdir(), 'site-check-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const path = join(dist, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }
  return spawnSync(process.execPath, [cli, dist], {
    encoding: 'utf8',
    env: { ...process.env, SITE_URL: 'https://local.example' },
  });
}

test('resolves HTML and Markdown links, fragments and built assets', (t) => {
  const result = check(t, {
    'index.html': page(`<a href="/chapter/#a%20b">chapter</a>
      <a href="./chapter">dir</a><a href="notes.md#two-words">notes</a>
      <link rel="icon" href="/favicon.svg"><img src="/favicon.svg" alt="">
      <a href="https://local.example/chapter/?x=1#a%20b">same origin</a>
      <a href="https://outside.example/missing#absent">external</a>
      <a href="mailto:test@example.invalid">mail</a>
      <a href="/mcp">dynamic MCP</a>`),
    'chapter/index.html': page(`<div id="a b"></div><a href="../#top">top</a>`),
    'notes.md': '# Notes\n\n## Two words\n[chapter](chapter/#a%20b)\n<https://local.example/chapter/>\n[ref]: /favicon.svg\n',
    'favicon.svg': '<svg></svg>',
    'google123abc.html': 'google-site-verification: google123abc.html',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /3 documents/);
});

test('reports broken targets and anchors with document line numbers', (t) => {
  const result = check(t, {
    'index.html': page('\n<a href="/does-not-exist/">broken</a>\n<a href="/chapter/#missing">broken anchor</a>'),
    'chapter/index.html': page('<p id="actual">ok</p>'),
    'notes.md': '# Notes\n[wrong](chapter/#absent)\n[missing](never.md)\n[bad](#missing)\n',
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /index\.html:2:.*does-not-exist/);
  assert.match(result.stderr, /index\.html:3:.*missing/);
  assert.match(result.stderr, /notes\.md:2:.*absent/);
  assert.match(result.stderr, /notes\.md:3:.*never\.md/);
  assert.match(result.stderr, /notes\.md:4:.*missing/);
});

test('reports accessibility omissions but allows decorative images', (t) => {
  const result = check(t, {
    'index.html': '<html><head><title> </title></head>\n<body><img src="pic.svg">\n<img src="pic.svg" alt="" /></body></html>',
    'pic.svg': '<svg/>',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index\.html:1:.*lang/);
  assert.match(result.stderr, /index\.html:1:.*title/);
  assert.match(result.stderr, /index\.html:1:.*h1/);
  assert.match(result.stderr, /index\.html:2:.*alt/);
  assert.doesNotMatch(result.stderr, /index\.html:3:.*alt/);
});

test('ignores code samples, HTML comments and script strings', (t) => {
  const result = check(t, {
    'index.html': page('<!-- <a href="/fake/">fake</a> --><script>const text = \'<img src="a">\';</script>'),
    'notes.md': '# Notes\n`[sample](/fake/)`\n\n```html\n<a href="/fake/">\n```\n',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('fails on an unbuilt site instead of silently succeeding', (t) => {
  const result = check(t, {});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no HTML pages/i);
});

test('does not count a title or h1 inside a comment or script as page markup', (t) => {
  const result = check(t, {
    'index.html': '<html lang="en"><head><!-- <title>Fake</title> --></head><body><script>const text = "<h1>Fake</h1>";</script></body></html>',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing non-empty title/);
  assert.match(result.stderr, /missing h1/);
});

test('does not detect links inside commented Markdown, nor close a fence with the wrong delimiter', (t) => {
  const result = check(t, {
    'index.html': page(''),
    'notes.md': '# Notes\n<!-- [sample](/fake/) -->\n~~~~\n```\n[not a link](/fake/)\n~~~~\n[real](/)\n',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('reports lines in check order even when offsets move backwards', (t) => {
  const result = check(t, {
    'index.html': page('🌱<a href="missing">bad</a>\r\n\r\n<img>\n<a href="#lost">bad</a>'),
    'notes.md': '# Notes\n\n[one](/missing)\n<a href="/other">two</a>',
  });
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    'index.html:3: img missing alt attribute',
    'index.html:1: missing target missing',
    'index.html:4: missing fragment #lost',
    'notes.md:4: missing target /other',
    'notes.md:3: missing target /missing',
    'Checked 2 documents and 4 internal links: 5 errors.',
  ]);
});

test('resolves repeated relative links against each document separately', (t) => {
  const result = check(t, {
    'index.html': page('<a href="here">ok</a>'.repeat(50)),
    'here': '',
    'nested/index.html': page('<a href="here">missing</a>'.repeat(50)),
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'nested/index.html:1: missing target here\nChecked 2 documents and 100 internal links: 50 errors.\n');
});
