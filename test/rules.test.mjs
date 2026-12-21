import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWorkflowContent } from '../src/analyzer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');

test('RD001 detects missing concurrency, string concurrency, and cancel-in-progress: false', () => {
  const noConc = `
on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`;
  const r1 = analyzeWorkflowContent(noConc);
  assert.ok(r1.findings.some((f) => f.ruleId === 'RD001' && f.check === 'missing-concurrency'));

  const strConc = `
on: pull_request
concurrency: ci-group
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`;
  const r2 = analyzeWorkflowContent(strConc);
  assert.ok(r2.findings.some((f) => f.ruleId === 'RD001' && f.check === 'concurrency-string-no-cancel'));

  const falseCancel = `
on: pull_request
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`;
  const r3 = analyzeWorkflowContent(falseCancel);
  assert.ok(r3.findings.some((f) => f.ruleId === 'RD001' && f.check === 'cancel-in-progress-disabled'));
});

test('RD002 detects uncached setup-* and suppresses when explicit actions/cache is present', () => {
  const uncachedPnpm = `
on: [push]
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: pnpm install --frozen-lockfile && pnpm test
`;
  const r1 = analyzeWorkflowContent(uncachedPnpm);
  const f1 = r1.findings.find((f) => f.ruleId === 'RD002');
  assert.ok(f1, 'Expected RD002 finding');
  assert.equal(f1.patch.value, 'pnpm');

  const withExplicitCache = `
on: [push]
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: actions/cache@v4
        with:
          path: ~/.npm
          key: npm-cache
      - run: npm ci
`;
  const r2 = analyzeWorkflowContent(withExplicitCache);
  assert.equal(r2.findings.filter((f) => f.ruleId === 'RD002').length, 0);
});

test('RD003 flags missing (90d default) and excessive (>14d) artifact retention-days', () => {
  const yaml = `
on: [push]
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  art:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/upload-artifact@v4
        with:
          name: a1
          path: dist/
      - uses: actions/upload-artifact@v4
        with:
          name: a2
          path: logs/
          retention-days: 45
      - uses: actions/upload-artifact@v4
        with:
          name: a3
          path: ok/
          retention-days: 7
`;
  const res = analyzeWorkflowContent(yaml);
  const rd003 = res.findings.filter((f) => f.ruleId === 'RD003');
  assert.equal(rd003.length, 2);
  assert.equal(rd003[0].check, 'default-retention-days');
  assert.equal(rd003[1].check, 'excessive-retention-days');
});

test('RD004 flags unpinned third-party tags, floating branches, and unpinned docker actions', () => {
  const yaml = `
on: [push]
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  sec:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@main
      - uses: thirdparty/tool@v2
      - uses: thirdparty/pinned@0123456789abcdef0123456789abcdef01234567
      - uses: docker://alpine:latest
      - uses: ./local-action
`;
  const res = analyzeWorkflowContent(yaml);
  const rd004 = res.findings.filter((f) => f.ruleId === 'RD004');
  assert.equal(rd004.length, 3);
  assert.ok(rd004.some((f) => f.check === 'floating-branch-first-party'));
  assert.ok(rd004.some((f) => f.check === 'unpinned-third-party-tag'));
  assert.ok(rd004.some((f) => f.check === 'unpinned-docker-action'));
});

test('RD005 flags missing timeout, non-Apple macOS trap, and oversized matrix without false positives on Xcode', () => {
  const vuln = fs.readFileSync(path.join(FIXTURES_DIR, 'vulnerable-ci.yml'), 'utf8');
  const vulnRes = analyzeWorkflowContent(vuln, 'fixtures/vulnerable-ci.yml');
  const ruleIds = new Set(vulnRes.findings.map((f) => f.ruleId));

  // Vulnerable fixture must trigger all 5 rules
  assert.deepEqual([...ruleIds].sort(), ['RD001', 'RD002', 'RD003', 'RD004', 'RD005']);
  assert.ok(vulnRes.findings.some((f) => f.check === 'missing-timeout-minutes'));
  assert.ok(vulnRes.findings.some((f) => f.check === 'macos-runner-trap'));
  assert.ok(vulnRes.findings.some((f) => f.check === 'oversized-matrix'));
  assert.ok(vulnRes.summary.monthlyAvoidableWasteUsd > 400);

  // Clean fixture must produce 0 findings and $0 waste
  const clean = fs.readFileSync(path.join(FIXTURES_DIR, 'clean-ci.yml'), 'utf8');
  const cleanRes = analyzeWorkflowContent(clean, 'fixtures/clean-ci.yml');
  assert.equal(cleanRes.findings.length, 0);
  assert.equal(cleanRes.summary.monthlyAvoidableWasteUsd, 0);

  // Legitimate macOS/Xcode release fixture must produce 0 findings
  const macLegit = fs.readFileSync(path.join(FIXTURES_DIR, 'macos-legit-release.yml'), 'utf8');
  const macRes = analyzeWorkflowContent(macLegit, 'fixtures/macos-legit-release.yml');
  assert.equal(macRes.findings.length, 0);
});
