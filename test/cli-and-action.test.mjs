import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAction } from '../src/action.mjs';
import { PR_COMMENT_MARKER } from '../src/formatter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT_DIR, 'bin/runnerdiet.mjs');

function execCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      exitCode: err.status ?? 1,
      stdout: err.stdout?.toString('utf8') ?? '',
      stderr: err.stderr?.toString('utf8') ?? '',
    };
  }
}

test('CLI exits 0 on clean fixture and reports $0 avoidable waste', () => {
  const res = execCli(['fixtures/clean-ci.yml', '--format', 'json', '--fail-on', 'low', '--max-monthly-waste', '1']);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.totals.totalFindings, 0);
  assert.equal(data.totals.monthlyAvoidableWasteUsd, 0);
});

test('CLI exits 1 on --fail-on high when vulnerable workflow has high-severity findings', () => {
  const res = execCli(['fixtures/vulnerable-ci.yml', '--fail-on', 'high']);
  assert.equal(res.exitCode, 1);
  assert.match(res.stdout, /BLOCKED \(exit 1\)/);
});

test('CLI exits 2 when spend or waste circuit-breaker threshold is exceeded', () => {
  const spendRes = execCli(['fixtures/vulnerable-ci.yml', '--max-monthly-spend', '100']);
  assert.equal(spendRes.exitCode, 2);
  assert.match(spendRes.stdout, /Spend circuit-breaker tripped/);

  const wasteRes = execCli(['fixtures/vulnerable-ci.yml', '--max-monthly-waste', '50', '--fail-on', 'high']);
  // Circuit breaker (exit 2) takes precedence over severity violation (exit 1)
  assert.equal(wasteRes.exitCode, 2);
  assert.match(wasteRes.stdout, /Waste circuit-breaker tripped/);
});

test('CLI exits 3 on missing path or invalid flags', () => {
  const missing = execCli(['fixtures/does-not-exist.yml']);
  assert.equal(missing.exitCode, 3);
  assert.match(missing.stderr, /Target path not found/);

  const badFlag = execCli(['--format', 'xml']);
  assert.equal(badFlag.exitCode, 3);
  assert.match(badFlag.stderr, /Unsupported format/);
});

test('CLI --apply patches a copied vulnerable workflow in place cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerdiet-apply-'));
  try {
    const tmpFile = path.join(tmpDir, 'ci.yml');
    fs.copyFileSync(path.join(ROOT_DIR, 'fixtures/vulnerable-ci.yml'), tmpFile);

    const patchOut = path.join(tmpDir, 'fix.patch');
    const commentOut = path.join(tmpDir, 'pr.md');

    const res = execCli([
      tmpFile,
      '--apply',
      '--write-patch',
      patchOut,
      '--write-comment',
      commentOut,
    ]);
    assert.equal(res.exitCode, 0);
    assert.ok(fs.existsSync(patchOut));
    assert.ok(fs.existsSync(commentOut));
    assert.ok(fs.readFileSync(commentOut, 'utf8').startsWith(PR_COMMENT_MARKER));

    // Re-scan applied file: concurrency, setup caches, timeouts, retention-days all fixed
    const verify = execCli([tmpFile, '--format', 'json']);
    assert.equal(verify.exitCode, 0);
    const json = JSON.parse(verify.stdout);
    const remainingIds = json.workflows[0].findings.map((f) => f.ruleId);
    assert.ok(!remainingIds.includes('RD001'));
    assert.ok(!remainingIds.includes('RD002'));
    assert.ok(!remainingIds.includes('RD003'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitHub Action runtime writes GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and upserts sticky PR comment', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerdiet-action-'));
  try {
    const outputFile = path.join(tmpDir, 'github_output.txt');
    const summaryFile = path.join(tmpDir, 'github_summary.md');
    const eventFile = path.join(tmpDir, 'event.json');
    fs.writeFileSync(outputFile, '', 'utf8');
    fs.writeFileSync(summaryFile, '', 'utf8');
    fs.writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 42 } }), 'utf8');

    const apiCalls = [];
    const mockFetch = async (url, init) => {
      apiCalls.push({ url, method: init.method, body: init.body });
      if (init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 999, body: `${PR_COMMENT_MARKER}\nold report` }],
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 999 }),
      };
    };

    const stdoutChunks = [];
    const stderrChunks = [];
    const result = await runAction(
      {
        INPUT_PATH: 'fixtures/vulnerable-ci.yml',
        INPUT_MAX_MONTHLY_WASTE: '100',
        INPUT_COMMENT_ON_PR: 'true',
        INPUT_GITHUB_TOKEN: 'test-token-mock',
        GITHUB_REPOSITORY: 'runnerdiet/demo-repo',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
      {
        cwd: ROOT_DIR,
        fetchImpl: mockFetch,
        stdout: { write: (s) => stdoutChunks.push(s) },
        stderr: { write: (s) => stderrChunks.push(s) },
      }
    );

    assert.equal(result.exitCode, 2);
    assert.equal(result.commentResult.action, 'updated');
    assert.equal(result.commentResult.commentId, 999);
    assert.equal(apiCalls.length, 2);
    assert.equal(apiCalls[1].method, 'PATCH');
    assert.match(apiCalls[1].url, /\/issues\/comments\/999$/);

    const ghOutput = fs.readFileSync(outputFile, 'utf8');
    assert.match(ghOutput, /circuit-breaker-tripped=true/);
    assert.match(ghOutput, /monthly-spend=/);
    assert.match(ghOutput, /monthly-waste=/);

    const ghSummary = fs.readFileSync(summaryFile, 'utf8');
    assert.match(ghSummary, /CIRCUIT BREAKER TRIPPED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Self-dogfooding .github/workflows/ci.yml passes RunnerDiet with 0 findings and $0.00 waste', () => {
  const res = execCli([
    '.github/workflows/ci.yml',
    '--format',
    'json',
    '--max-monthly-waste',
    '0',
    '--fail-on',
    'low',
  ]);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.totals.workflowsScanned, 1);
  assert.equal(data.totals.totalFindings, 0);
  assert.equal(data.totals.monthlyAvoidableWasteUsd, 0);
  assert.equal(data.policy.passed, true);
});

