/**
 * GitHub Action runtime entrypoint (`using: 'node20'`, zero external dependencies).
 * Reads `INPUT_*` environment variables, writes `$GITHUB_OUTPUT` & `$GITHUB_STEP_SUMMARY`,
 * optionally upserts a sticky PR comment via native `fetch()`, and enforces circuit-breaker exit codes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePaths } from './analyzer.mjs';
import {
  PR_COMMENT_MARKER,
  formatDiff,
  formatMarkdown,
  formatPrComment,
  formatText,
} from './formatter.mjs';

function getInput(env, name, fallback = '') {
  const key = `INPUT_${name.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`;
  const dashedKey = `INPUT_${name.toUpperCase()}`;
  const val = env[key] ?? env[dashedKey];
  return val !== undefined && String(val).trim() !== '' ? String(val).trim() : fallback;
}

function parseOptionalNumber(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const num = Number(raw);
  return Number.isNaN(num) ? null : num;
}

function appendGithubOutput(outputPath, name, value) {
  if (!outputPath) return;
  const str = String(value ?? '');
  if (str.includes('\n')) {
    const delimiter = 'EOF_RUNNERDIET_OUTPUT';
    fs.appendFileSync(outputPath, `${name}<<${delimiter}\n${str}\n${delimiter}\n`, 'utf8');
  } else {
    fs.appendFileSync(outputPath, `${name}=${str}\n`, 'utf8');
  }
}

async function upsertPrComment({ token, repo, prNumber, body, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'RunnerDiet-PR-Guard/1.0.0',
    'Content-Type': 'application/json',
  };

  const listUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  const listRes = await fetchImpl(listUrl, { method: 'GET', headers });
  if (!listRes.ok) {
    throw new Error(`GitHub API list comments failed (${listRes.status})`);
  }
  const comments = await listRes.json();
  const existing = Array.isArray(comments)
    ? comments.find((c) => typeof c?.body === 'string' && c.body.includes(PR_COMMENT_MARKER))
    : null;

  if (existing?.id) {
    const updateUrl = `${apiBase}/repos/${repo}/issues/comments/${existing.id}`;
    const updRes = await fetchImpl(updateUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body }),
    });
    if (!updRes.ok) {
      throw new Error(`GitHub API update comment failed (${updRes.status})`);
    }
    return { action: 'updated', commentId: existing.id };
  }

  const createUrl = `${apiBase}/repos/${repo}/issues/${prNumber}/comments`;
  const createRes = await fetchImpl(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body }),
  });
  if (!createRes.ok) {
    throw new Error(`GitHub API create comment failed (${createRes.status})`);
  }
  const created = await createRes.json();
  return { action: 'created', commentId: created?.id ?? null };
}

function resolvePrNumber(env) {
  if (env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) {
    try {
      const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
      const num = payload?.pull_request?.number ?? payload?.issue?.number ?? null;
      if (num) return Number(num);
    } catch {
      return null;
    }
  }
  return null;
}

export async function runAction(env = process.env, runtimeOpts = {}) {
  const cwd = runtimeOpts.cwd ?? process.cwd();
  const stdout = runtimeOpts.stdout ?? process.stdout;
  const stderr = runtimeOpts.stderr ?? process.stderr;
  const fetchImpl = runtimeOpts.fetchImpl ?? globalThis.fetch;

  const rawPaths = getInput(env, 'path', '.github/workflows');
  const paths = rawPaths
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  const includeDiff = getInput(env, 'include-diff', 'true').toLowerCase() !== 'false';
  const commentOnPr = getInput(env, 'comment-on-pr', 'false').toLowerCase() === 'true';
  const token = getInput(env, 'github-token', env.GITHUB_TOKEN ?? '');

  const report = analyzePaths(paths, {
    cwd,
    runsPerMonth: parseOptionalNumber(getInput(env, 'runs-per-month', '200')) ?? 200,
    avgJobMinutes: parseOptionalNumber(getInput(env, 'avg-job-minutes', '8')) ?? 8,
    artifactGbPerRun: parseOptionalNumber(getInput(env, 'artifact-gb', '0.15')) ?? 0.15,
    maxRetentionDays: parseOptionalNumber(getInput(env, 'max-retention-days', '14')) ?? 14,
    maxMatrixSize: parseOptionalNumber(getInput(env, 'max-matrix-size', '6')) ?? 6,
    maxTimeoutMinutes: parseOptionalNumber(getInput(env, 'max-timeout-minutes', '60')) ?? 60,
    strictPinning: getInput(env, 'strict-pinning', 'false').toLowerCase() === 'true',
    maxMonthlySpend: parseOptionalNumber(getInput(env, 'max-monthly-spend', '')),
    maxMonthlyWaste: parseOptionalNumber(getInput(env, 'max-monthly-waste', '')),
    failOn: getInput(env, 'fail-on', 'none'),
  });

  const markdown = formatMarkdown(report, { includeDiff });
  const prComment = formatPrComment(report, { includeDiff });
  const patchDiff = formatDiff(report);

  stdout.write(formatText(report, { includeDiff: false }));

  if (env.GITHUB_OUTPUT) {
    appendGithubOutput(env.GITHUB_OUTPUT, 'monthly-spend', report.totals.monthlySpendUsd.toFixed(2));
    appendGithubOutput(env.GITHUB_OUTPUT, 'monthly-waste', report.totals.monthlyAvoidableWasteUsd.toFixed(2));
    appendGithubOutput(env.GITHUB_OUTPUT, 'projected-spend', report.totals.projectedMonthlySpendUsd.toFixed(2));
    appendGithubOutput(env.GITHUB_OUTPUT, 'finding-count', report.totals.totalFindings);
    appendGithubOutput(env.GITHUB_OUTPUT, 'high-severity-count', report.totals.high);
    appendGithubOutput(env.GITHUB_OUTPUT, 'circuit-breaker-tripped', String(report.policy.circuitBreakerTripped));
    appendGithubOutput(env.GITHUB_OUTPUT, 'report-markdown', markdown);
    appendGithubOutput(env.GITHUB_OUTPUT, 'patch-diff', patchDiff);
  }

  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
  }

  let commentResult = null;
  if (commentOnPr && token && env.GITHUB_REPOSITORY) {
    const prNumber = resolvePrNumber(env);
    if (prNumber) {
      try {
        commentResult = await upsertPrComment({
          token,
          repo: env.GITHUB_REPOSITORY,
          prNumber,
          body: prComment,
          fetchImpl,
          apiBase: env.GITHUB_API_URL || 'https://api.github.com',
        });
      } catch (err) {
        stderr.write(`::warning::RunnerDiet could not post PR comment: ${err.message}\n`);
      }
    }
  }

  if (!report.policy.passed) {
    for (const reason of report.policy.reasons) {
      stderr.write(`::error::${reason}\n`);
    }
  }

  return {
    exitCode: report.policy.exitCode,
    report,
    commentResult,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runAction(process.env)
    .then(({ exitCode }) => {
      process.exit(exitCode);
    })
    .catch((err) => {
      process.stderr.write(`::error::RunnerDiet action failed: ${err.message}\n`);
      process.exit(3);
    });
}
