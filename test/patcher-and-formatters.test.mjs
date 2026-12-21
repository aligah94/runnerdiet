import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWorkflowContent, analyzePaths } from '../src/analyzer.mjs';
import {
  PR_COMMENT_MARKER,
  formatDiff,
  formatJson,
  formatMarkdown,
  formatPrComment,
  formatText,
} from '../src/formatter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');

test('auto-generated YAML patch parses cleanly and eliminates all auto-fixable findings', () => {
  const vulnPath = path.join(FIXTURES_DIR, 'vulnerable-ci.yml');
  const original = fs.readFileSync(vulnPath, 'utf8');

  const before = analyzeWorkflowContent(original, 'fixtures/vulnerable-ci.yml');
  assert.ok(before.patch.appliedCount >= 8, `Expected >= 8 auto-fixes, got ${before.patch.appliedCount}`);
  assert.match(before.patch.unifiedDiff, /^--- a\/fixtures\/vulnerable-ci\.yml/m);
  assert.match(before.patch.unifiedDiff, /^\+\+\+ b\/fixtures\/vulnerable-ci\.yml/m);
  assert.match(before.patch.unifiedDiff, /^@@ -\d+,\d+ \+\d+,\d+ @@/m);

  // Re-analyze the patched YAML deterministically
  const after = analyzeWorkflowContent(before.patch.patchedText, 'fixtures/vulnerable-ci.yml');

  // All RD001, RD002, RD003, missing-timeout, and static macOS runner findings must be gone
  assert.equal(after.findings.filter((f) => f.ruleId === 'RD001').length, 0);
  assert.equal(after.findings.filter((f) => f.ruleId === 'RD002').length, 0);
  assert.equal(after.findings.filter((f) => f.ruleId === 'RD003').length, 0);
  assert.equal(after.findings.filter((f) => f.check === 'missing-timeout-minutes').length, 0);
  assert.equal(
    after.findings.filter((f) => f.jobId === 'lint-and-docs' && f.check === 'macos-runner-trap').length,
    0
  );

  // Spend must drop dramatically after auto-patching
  assert.ok(
    after.summary.monthlySpendUsd < before.summary.monthlySpendUsd * 0.65,
    `Expected spend to drop significantly: before=$${before.summary.monthlySpendUsd}, after=$${after.summary.monthlySpendUsd}`
  );
  // Hung run exposure on lint-and-docs and test-matrix dropped from $22.32 (360 min) to $0.93 (15 min)
  assert.equal(after.summary.maxHungRunExposureUsd, 0.93);
});

test('all output formatters (text, json, markdown, pr-comment, diff) render valid structured output', () => {
  const report = analyzePaths([FIXTURES_DIR], { cwd: path.resolve(__dirname, '..') });

  const text = formatText(report, { includeDiff: true });
  assert.match(text, /RunnerDiet \/ PR-Guard/);
  assert.match(text, /RD001/);
  assert.match(text, /RD005/);
  assert.match(text, /--- a\/fixtures\/vulnerable-ci\.yml/);

  const jsonStr = formatJson(report);
  const parsedJson = JSON.parse(jsonStr);
  assert.equal(parsedJson.deterministic, true);
  assert.equal(parsedJson.totals.workflowsScanned, 3);
  assert.ok(Array.isArray(parsedJson.workflows));
  assert.equal(parsedJson.workflows.length, 3);

  const md = formatMarkdown(report, { includeDiff: true });
  assert.match(md, /## RunnerDiet CI Cost & Hygiene Report/);
  assert.match(md, /\| Rule \| Severity \| Line \| Finding \| Impact \|/);
  assert.match(md, /```diff/);

  const pr = formatPrComment(report, { includeDiff: true });
  assert.ok(pr.startsWith(PR_COMMENT_MARKER));

  const diffOnly = formatDiff(report);
  assert.match(diffOnly, /\+concurrency:/);
  assert.match(diffOnly, /\+    timeout-minutes: 15/);
  assert.match(diffOnly, /\+          cache: 'npm'/);
  assert.match(diffOnly, /\+          retention-days: 7/);
});
