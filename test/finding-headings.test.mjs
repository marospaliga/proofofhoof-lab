import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/validate-findings.mjs', import.meta.url));

function validate(t, example) {
  const dir = mkdtempSync(join(tmpdir(), 'finding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'example.md');
  writeFileSync(file, `---
finding_id: "FND-2027-001"
date: "2027-01-02"
author_or_agent: "Test"
challenge_id: "Q-007"
target_url: "/"
target_claim_id: "C-000"
severity: "Low"
status: "draft"
evidence_urls: []
---
# Example
## Finding
${example}
## Claim type and confidence
## Proposed correction / contribution
## Limitations and open questions
## Platform response
`);
  return spawnSync(process.execPath, [cli, file], { encoding: 'utf8' });
}

for (const marker of ['~~~', '```']) {
  for (const inner of [marker, marker.repeat(2) + ' text']) {
    test(`an inner ${inner} cannot expose a sample heading`, (t) => {
      const result = validate(t, [marker.repeat(2), inner, '## Evidence', marker.repeat(2)].join('\n'));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /missing required section: ## Evidence/);
      assert.doesNotMatch(result.stderr, /missing required section: ## Platform response/);
    });
  }

  test(`a longer ${marker} closing fence restores heading recognition`, (t) => {
    const result = validate(t, [marker + 'md', '# Sample', '  ' + marker.repeat(2), '## Evidence'].join('\n'));
    assert.equal(result.status, 0, result.stderr);
  });
}

test('a closing hash sequence needs a separating space', (t) => {
  const result = validate(t, '## Evidence#');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing required section: ## Evidence/);
});

test('a short marker cannot hide a second real title', (t) => {
  const result = validate(t, '## Evidence\n~~~~\n~~~\n~~~~\n# Second title');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected exactly one H1 title, found 2/);
});
