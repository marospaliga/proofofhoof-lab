#!/usr/bin/env node
/**
 * Zero-dependency validator for research findings.
 *
 * Usage:
 *   npm run validate:findings
 *   node scripts/validate-findings.mjs research/findings/FND-2026-001.md
 *
 * With no arguments it validates every Markdown file under research/findings
 * and research/examples, skipping TEMPLATE.md and README.md. It checks YAML
 * frontmatter against research/schema/finding.schema.json, requires a single H1
 * title, and requires the sections from research/findings/TEMPLATE.md.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_PATH = path.join(ROOT, 'research', 'schema', 'finding.schema.json');
const DEFAULT_TARGETS = ['research/findings', 'research/examples'];
const SKIPPED_FILES = new Set(['TEMPLATE.md', 'README.md']);
const REQUIRED_SECTIONS = [
  'Finding',
  'Evidence',
  'Claim type and confidence',
  'Proposed correction / contribution',
  'Limitations and open questions',
  'Platform response',
];

function parseScalar(raw) {
  const value = raw.trim();
  if (value === '') return '';
  if (value === '[]') return [];
  if (value === '{}') return {};
  if (value.startsWith('[') && value.endsWith(']')) return parseInlineArray(value);
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function parseInlineArray(text) {
  const inner = text.slice(1, -1);
  const items = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (const char of inner) {
    if (quote) {
      current += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\' && quote === '"') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ',') {
      if (current.trim() !== '') items.push(parseScalar(current));
      current = '';
    } else {
      current += char;
    }
  }

  if (quote) throw new Error('unterminated quoted string in inline array');
  if (current.trim() !== '') items.push(parseScalar(current));
  return items;
}

function parseFrontmatter(text) {
  const data = {};
  let currentKey = null;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const item = line.match(/^\s*-\s*(.*)$/);
    if (item) {
      if (!currentKey) throw new Error('frontmatter list item has no key');
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(parseScalar(item[1]));
      continue;
    }

    const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!pair) throw new Error(`cannot parse frontmatter line: ${line}`);
    const [, key, raw] = pair;
    if (raw.trim() === '') {
      data[key] = [];
      currentKey = key;
    } else {
      data[key] = parseScalar(raw);
      currentKey = null;
    }
  }

  return data;
}

function scanHeadings(lines) {
  const sections = new Set();
  let titles = 0;
  let fence = null;
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          !marker[2].trim()) fence = null;
      continue;
    }
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = marker[1];
      continue;
    }
    if (/^#\s+\S/.test(line)) titles++;
    if (/^##\s/.test(line)) {
      const text = line.slice(2).trimEnd().replace(/\s+#+$/, '').trim();
      sections.add(text.toLowerCase().replace(/\s+/g, ' '));
    }
  }
  return { titles, sections };
}

function extractFinding(source) {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const frontmatterMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!frontmatterMatch) {
    throw new Error('must start with YAML frontmatter delimited by ---');
  }

  const frontmatter = parseFrontmatter(frontmatterMatch[1]);
  const markdown = frontmatterMatch[2];
  const lines = markdown.split('\n');
  const titleIndex = lines.findIndex((line) => line.trim() !== '');
  if (titleIndex === -1) throw new Error('document has no title');
  if (!/^#\s+\S/.test(lines[titleIndex])) {
    throw new Error('the first non-empty line must be a single H1 title');
  }

  const { titles, sections } = scanHeadings(lines);
  if (titles !== 1) {
    throw new Error(`expected exactly one H1 title, found ${titles}`);
  }

  const title = lines[titleIndex].replace(/^#\s+/, '').replace(/\s+#+\s*$/, '').trim();
  const body = lines.slice(titleIndex + 1).join('\n').trim();
  const missingSections = REQUIRED_SECTIONS.filter(
    (section) => !sections.has(section.toLowerCase()),
  );

  return { record: { ...frontmatter, title, body }, missingSections };
}

function isValidDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function typeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function validateAgainstSchema(value, schema, at = '$') {
  const errors = [];

  if (schema.type && typeOf(value) !== schema.type) {
    errors.push(`${at} must be ${schema.type}`);
    return errors;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${at} must be one of: ${schema.enum.join(', ')}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${at} must not be empty`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${at} does not match ${schema.pattern}`);
    }
    if (schema.format === 'date' && !isValidDate(value)) {
      errors.push(`${at} must be a real calendar date in YYYY-MM-DD form`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${at} must have at least ${schema.minItems} item(s)`);
    }
    if (schema.uniqueItems) {
      const serialized = value.map((item) => JSON.stringify(item));
      if (new Set(serialized).size !== serialized.length) {
        errors.push(`${at} must not contain duplicate items`);
      }
    }
    if (schema.items) {
      value.forEach((item, index) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${at}[${index}]`));
      });
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${at}.${key} is required`);
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (key in value) {
        errors.push(...validateAgainstSchema(value[key], propertySchema, `${at}.${key}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in (schema.properties ?? {}))) {
          errors.push(`${at}.${key} is not a known frontmatter field`);
        }
      }
    }
  }

  return errors;
}

async function collectMarkdown(target) {
  const absolute = path.resolve(ROOT, target);
  const info = await stat(absolute);
  if (info.isFile()) return [absolute];
  if (!info.isDirectory()) return [];

  const files = [];
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    if (SKIPPED_FILES.has(entry.name)) continue;
    const full = path.join(absolute, entry.name);
    if (entry.isDirectory()) files.push(...(await collectMarkdown(full)));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
  }
  return files;
}

async function main() {
  const schema = JSON.parse(await readFile(SCHEMA_PATH, 'utf8'));
  const targets = process.argv.slice(2);
  const files = [];

  for (const target of targets.length ? targets : DEFAULT_TARGETS) {
    files.push(...(await collectMarkdown(target)));
  }

  const unique = [...new Set(files.map((file) => path.resolve(file)))].sort();
  if (unique.length === 0) {
    console.error('No finding Markdown files found.');
    process.exitCode = 1;
    return;
  }

  let failures = 0;
  for (const file of unique) {
    const shown = path.relative(ROOT, file).split(path.sep).join('/');
    const errors = [];
    let missingSections = [];

    try {
      const source = await readFile(file, 'utf8');
      const finding = extractFinding(source);
      missingSections = finding.missingSections;
      errors.push(...validateAgainstSchema(finding.record, schema));
    } catch (error) {
      errors.push(error.message);
    }

    for (const section of missingSections) {
      errors.push(`missing required section: ## ${section}`);
    }

    if (errors.length === 0) {
      console.log(`✓ ${shown}`);
    } else {
      failures += 1;
      console.error(`✗ ${shown}`);
      for (const error of errors) console.error(`  - ${error}`);
    }
  }

  console.log(`\n${unique.length - failures} valid, ${failures} invalid.`);
  if (failures > 0) process.exitCode = 1;
}

await main();
