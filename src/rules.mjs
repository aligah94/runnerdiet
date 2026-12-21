/**
 * Deterministic 5-rule static analysis engine for GitHub Actions workflows.
 *
 * Rules:
 *   RD001 (missing-concurrency)          - Missing concurrency / cancel-in-progress on PR/push workflows
 *   RD002 (uncached-setup-action)        - Uncached actions/setup-* dependency steps
 *   RD003 (excessive-artifact-retention) - Default (90d) or excessive (>14d) artifact retention-days
 *   RD004 (unpinned-third-party-action)  - Third-party actions not pinned to a 40-char commit SHA
 *   RD005 (runner-and-matrix-trap)       - Missing timeout-minutes, non-Apple macOS runner traps, oversized matrices
 */

import {
  DEFAULT_COST_ASSUMPTIONS,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TIMEOUT_MINUTES,
  RATES_2026_USD_PER_MIN,
  STORAGE_USD_PER_GB_DAY,
  classifyRunner,
  expandJobMatrix,
  getRatePerMinute,
  resolveMatrixExpression,
  roundUsd,
} from './pricing.mjs';

export const RULE_CATALOG = Object.freeze({
  RD001: {
    id: 'RD001',
    slug: 'missing-concurrency',
    title: 'Missing concurrency cancellation',
    category: 'spend',
  },
  RD002: {
    id: 'RD002',
    slug: 'uncached-setup-action',
    title: 'Uncached setup-* dependency step',
    category: 'spend',
  },
  RD003: {
    id: 'RD003',
    slug: 'excessive-artifact-retention',
    title: 'Excessive or default artifact retention-days',
    category: 'storage',
  },
  RD004: {
    id: 'RD004',
    slug: 'unpinned-third-party-action',
    title: 'Unpinned third-party GitHub Action',
    category: 'security',
  },
  RD005: {
    id: 'RD005',
    slug: 'runner-and-matrix-trap',
    title: 'Runner, matrix, or timeout cost trap',
    category: 'spend',
  },
});

export const DEFAULT_RULE_OPTIONS = Object.freeze({
  maxRetentionDays: 14,
  recommendedRetentionDays: 7,
  maxMatrixSize: 6,
  maxTimeoutMinutes: 60,
  recommendedTimeoutMinutes: 15,
  strictPinning: false,
});

const FIRST_PARTY_OWNERS = new Set(['actions', 'github']);
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const FLOATING_REF_RE = /^(main|master|latest|dev|develop|head|trunk|canary|nightly)$/i;

const MACOS_TOOLING_RE =
  /\b(xcodebuild|xcrun|swift|pod|brew|codesign|productbuild|hdiutil|create-dmg|fastlane|carthage|notarytool|simctl|macos|darwin|ios|iphoneos|iphonesimulator|apple)\b|\.xcodeproj|\.xcworkspace|electron-builder[^\n]*--mac|tauri|setup-xcode|apple-actions\//i;

const MACOS_JOB_NAME_RE = /\b(ios|macos|osx|xcode|apple|darwin|dmg|cocoa|swift)\b/i;

function getWorkflowTriggers(workflow) {
  const on = workflow?.on;
  if (!on) return { events: [], hasBranchOrPrTrigger: false };

  if (typeof on === 'string') {
    const events = [on];
    return {
      events,
      hasBranchOrPrTrigger: ['pull_request', 'pull_request_target', 'push', 'merge_group'].includes(on),
    };
  }

  if (Array.isArray(on)) {
    const events = on.map(String);
    return {
      events,
      hasBranchOrPrTrigger: events.some((e) =>
        ['pull_request', 'pull_request_target', 'push', 'merge_group'].includes(e)
      ),
    };
  }

  if (typeof on === 'object') {
    const events = Object.keys(on);
    const hasPr =
      events.includes('pull_request') ||
      events.includes('pull_request_target') ||
      events.includes('merge_group');
    let hasBranchPush = false;
    if (events.includes('push')) {
      const pushCfg = on.push;
      // Only skip concurrency if push triggers EXCLUSIVELY on tags (release tag builds)
      if (!pushCfg || typeof pushCfg !== 'object') {
        hasBranchPush = true;
      } else {
        const hasTagsOnly =
          (pushCfg.tags || pushCfg['tags-ignore']) &&
          !pushCfg.branches &&
          !pushCfg['branches-ignore'] &&
          !pushCfg.paths;
        hasBranchPush = !hasTagsOnly;
      }
    }
    return {
      events,
      hasBranchOrPrTrigger: hasPr || hasBranchPush,
    };
  }

  return { events: [], hasBranchOrPrTrigger: false };
}

function inferPackageManager(steps, ecosystem) {
  const allRuns = steps
    .map((s) => (typeof s?.run === 'string' ? s.run : ''))
    .join('\n')
    .toLowerCase();

  if (ecosystem === 'node') {
    if (/\bpnpm\b/.test(allRuns)) return 'pnpm';
    if (/\byarn\b/.test(allRuns)) return 'yarn';
    return 'npm';
  }
  if (ecosystem === 'python') {
    if (/\bpoetry\b/.test(allRuns)) return 'poetry';
    if (/\bpipenv\b/.test(allRuns)) return 'pipenv';
    return 'pip';
  }
  if (ecosystem === 'java') {
    if (/\bgradle\b|\.\/gradlew/.test(allRuns)) return 'gradle';
    if (/\bsbt\b/.test(allRuns)) return 'sbt';
    return 'maven';
  }
  return null;
}

function jobHasExplicitCache(steps) {
  return steps.some((step) => {
    const uses = typeof step?.uses === 'string' ? step.uses : '';
    return /^(actions\/cache|Swatinem\/rust-cache|taiki-e\/cache-cargo-install-action)@/i.test(uses);
  });
}

function jobUsesMacosTooling(jobId, job) {
  if (MACOS_JOB_NAME_RE.test(jobId) || (typeof job.name === 'string' && MACOS_JOB_NAME_RE.test(job.name))) {
    return true;
  }
  const steps = Array.isArray(job.steps) ? job.steps : [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (typeof step.run === 'string' && MACOS_TOOLING_RE.test(step.run)) return true;
    if (typeof step.uses === 'string' && MACOS_TOOLING_RE.test(step.uses)) return true;
    if (typeof step.name === 'string' && MACOS_JOB_NAME_RE.test(step.name)) return true;
  }
  return false;
}

function parseActionUses(uses) {
  if (typeof uses !== 'string') return null;
  const trimmed = uses.trim();
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return { kind: 'local', raw: trimmed };
  }
  if (trimmed.startsWith('docker://')) {
    const image = trimmed.slice('docker://'.length);
    const hasDigest = /@sha256:[0-9a-f]{64}$/i.test(image);
    return { kind: 'docker', raw: trimmed, image, hasDigest };
  }
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx === -1) {
    return { kind: 'github', raw: trimmed, owner: trimmed.split('/')[0] ?? '', repoPath: trimmed, ref: '' };
  }
  const repoPath = trimmed.slice(0, atIdx);
  const ref = trimmed.slice(atIdx + 1);
  const [owner = '', repo = ''] = repoPath.split('/');
  return { kind: 'github', raw: trimmed, owner, repo, repoPath, ref };
}

function getLine(lineMap, path, fallback = 1) {
  return lineMap?.get(path) ?? fallback;
}

/**
 * Evaluate all 5 rules against a parsed workflow + cost estimate.
 */
export function evaluateRules(parsed, costEstimate, userOptions = {}) {
  const options = {
    ...DEFAULT_COST_ASSUMPTIONS,
    ...DEFAULT_RULE_OPTIONS,
    ...userOptions,
  };

  const { data: workflow, lineMap, blockRanges } = parsed;
  const findings = [];
  const jobCostById = new Map(costEstimate.jobs.map((j) => [j.jobId, j]));

  // ---------------------------------------------------------------------------
  // RULE RD001: Missing concurrency / cancel-in-progress
  // ---------------------------------------------------------------------------
  const { hasBranchOrPrTrigger } = getWorkflowTriggers(workflow);
  const jobsObj = workflow?.jobs && typeof workflow.jobs === 'object' ? workflow.jobs : {};
  const jobEntries = Object.entries(jobsObj).filter(([, j]) => j && typeof j === 'object');

  const allJobsHaveCancelConcurrency =
    jobEntries.length > 0 &&
    jobEntries.every(
      ([, j]) =>
        j.concurrency &&
        typeof j.concurrency === 'object' &&
        j.concurrency['cancel-in-progress'] === true
    );

  if (hasBranchOrPrTrigger && !allJobsHaveCancelConcurrency) {
    const conc = workflow.concurrency;
    const estSavings = roundUsd(costEstimate.monthlyComputeUsd * 0.25);

    if (!conc) {
      const onRange = blockRanges?.get('on');
      findings.push({
        ruleId: 'RD001',
        slug: RULE_CATALOG.RD001.slug,
        check: 'missing-concurrency',
        severity: 'high',
        line: onRange?.startLine ?? getLine(lineMap, 'on', 1),
        jobId: null,
        message:
          'Workflow lacks a `concurrency` block with `cancel-in-progress: true`. Rapid pushes to open PRs/branches spawn overlapping duplicate runs.',
        recommendation:
          'Add top-level `concurrency` with `group: ${{ github.workflow }}-${{ github.ref }}` and `cancel-in-progress: true`.',
        estimatedMonthlySavingsUsd: estSavings,
        savingsCategory: 'compute',
        patch: {
          type: 'add-concurrency',
          afterLine: onRange?.endLine ?? getLine(lineMap, 'on', 1),
        },
      });
    } else if (typeof conc === 'string') {
      findings.push({
        ruleId: 'RD001',
        slug: RULE_CATALOG.RD001.slug,
        check: 'concurrency-string-no-cancel',
        severity: 'medium',
        line: getLine(lineMap, 'concurrency', 1),
        jobId: null,
        message:
          '`concurrency` is defined as a bare string without `cancel-in-progress: true`, so superseded PR runs queue instead of cancelling.',
        recommendation: 'Expand `concurrency` to a mapping with `cancel-in-progress: true`.',
        estimatedMonthlySavingsUsd: estSavings,
        savingsCategory: 'compute',
        patch: {
          type: 'upgrade-concurrency-string',
          line: getLine(lineMap, 'concurrency', 1),
          group: conc,
        },
      });
    } else if (typeof conc === 'object' && conc['cancel-in-progress'] !== true) {
      const concRange = blockRanges?.get('concurrency');
      const cancelLine = lineMap?.get('concurrency.cancel-in-progress') ?? null;
      findings.push({
        ruleId: 'RD001',
        slug: RULE_CATALOG.RD001.slug,
        check: 'cancel-in-progress-disabled',
        severity: 'medium',
        line: cancelLine ?? getLine(lineMap, 'concurrency', 1),
        jobId: null,
        message:
          '`concurrency.cancel-in-progress` is missing or `false`. Superseded workflow runs will keep burning runner minutes.',
        recommendation: 'Set `cancel-in-progress: true` under `concurrency`.',
        estimatedMonthlySavingsUsd: estSavings,
        savingsCategory: 'compute',
        patch: {
          type: 'enable-cancel-in-progress',
          cancelLine,
          blockEndLine: concRange?.endLine ?? getLine(lineMap, 'concurrency', 1),
          blockIndent: concRange?.indent ?? 0,
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Per-Job Rules: RD002, RD003, RD004, RD005
  // ---------------------------------------------------------------------------
  for (const [jobId, job] of jobEntries) {
    const jobPath = `jobs.${jobId}`;
    const jobLine = getLine(lineMap, jobPath, 1);
    const jobRange = blockRanges?.get(jobPath);
    const jobCost = jobCostById.get(jobId);
    const steps = Array.isArray(job.steps) ? job.steps : [];

    // Check reusable workflow call pinning (RD004 on job-level `uses`)
    if (typeof job.uses === 'string') {
      const parsedUses = parseActionUses(job.uses);
      if (
        parsedUses?.kind === 'github' &&
        !FIRST_PARTY_OWNERS.has(parsedUses.owner.toLowerCase()) &&
        !FULL_SHA_RE.test(parsedUses.ref)
      ) {
        findings.push({
          ruleId: 'RD004',
          slug: RULE_CATALOG.RD004.slug,
          check: 'unpinned-reusable-workflow',
          severity: 'high',
          line: getLine(lineMap, `${jobPath}.uses`, jobLine),
          jobId,
          message: `Reusable workflow \`${job.uses}\` is not pinned to a full 40-character commit SHA.`,
          recommendation: `Pin \`${parsedUses.repoPath}\` to an immutable 40-character commit SHA (e.g., \`${parsedUses.repoPath}@<40-char-sha> # ${parsedUses.ref || 'pinned'}\`).`,
          estimatedMonthlySavingsUsd: 0,
          savingsCategory: 'security',
          patch: null,
        });
      }
      if (!job['runs-on']) continue;
    }

    const hasExplicitCache = jobHasExplicitCache(steps);

    // Inspect each step for RD002, RD003, RD004
    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx];
      if (!step || typeof step !== 'object') continue;
      const stepPath = `${jobPath}.steps[${idx}]`;
      const stepLine = getLine(lineMap, `${stepPath}.uses`, getLine(lineMap, stepPath, jobLine));
      const stepRange = blockRanges?.get(stepPath);
      const withRange = blockRanges?.get(`${stepPath}.with`);

      if (typeof step.uses !== 'string') continue;
      const uses = step.uses.trim();

      // -----------------------------------------------------------------------
      // RULE RD002: Uncached setup-* dependency steps
      // -----------------------------------------------------------------------
      if (!hasExplicitCache) {
        let missingCacheKey = null;
        let suggestedCacheValue = null;
        let setupLabel = null;

        if (/^actions\/setup-node@/i.test(uses)) {
          if (!step.with?.cache) {
            missingCacheKey = 'cache';
            suggestedCacheValue = inferPackageManager(steps, 'node');
            setupLabel = 'actions/setup-node';
          }
        } else if (/^actions\/setup-python@/i.test(uses)) {
          if (!step.with?.cache) {
            missingCacheKey = 'cache';
            suggestedCacheValue = inferPackageManager(steps, 'python');
            setupLabel = 'actions/setup-python';
          }
        } else if (/^actions\/setup-java@/i.test(uses)) {
          if (!step.with?.cache) {
            missingCacheKey = 'cache';
            suggestedCacheValue = inferPackageManager(steps, 'java');
            setupLabel = 'actions/setup-java';
          }
        } else if (/^actions\/setup-go@/i.test(uses)) {
          const refMatch = uses.match(/@v(\d+)/i);
          const major = refMatch ? Number(refMatch[1]) : 4;
          if (step.with?.cache === false || (major < 4 && !step.with?.cache)) {
            missingCacheKey = 'cache';
            suggestedCacheValue = true;
            setupLabel = 'actions/setup-go';
          }
        } else if (/^actions\/setup-dotnet@/i.test(uses)) {
          if (step.with?.cache !== true) {
            missingCacheKey = 'cache';
            suggestedCacheValue = true;
            setupLabel = 'actions/setup-dotnet';
          }
        } else if (/^ruby\/setup-ruby@/i.test(uses)) {
          if (step.with?.['bundler-cache'] !== true) {
            missingCacheKey = 'bundler-cache';
            suggestedCacheValue = true;
            setupLabel = 'ruby/setup-ruby';
          }
        }

        if (missingCacheKey) {
          const jobMonthly = jobCost?.rawMonthlyComputeUsd ?? 0;
          const estSavings = roundUsd(jobMonthly * 0.25);
          const existingLine = lineMap?.get(`${stepPath}.with.${missingCacheKey}`) ?? null;
          findings.push({
            ruleId: 'RD002',
            slug: RULE_CATALOG.RD002.slug,
            check: 'uncached-setup-action',
            severity: (jobCost?.osCounts.macos ?? 0) > 0 || (jobCost?.matrixSize ?? 1) >= 4 ? 'high' : 'medium',
            line: stepLine,
            jobId,
            message: `Job \`${jobId}\` uses \`${setupLabel}\` without built-in dependency caching (\`with.${missingCacheKey}\`), causing full cold installs on every run.`,
            recommendation: `Set \`${missingCacheKey}: ${typeof suggestedCacheValue === 'string' ? `'${suggestedCacheValue}'` : suggestedCacheValue}\` in the \`with:\` block.`,
            estimatedMonthlySavingsUsd: estSavings,
            savingsCategory: 'compute',
            patch: {
              type: existingLine ? 'replace-key-value' : 'add-step-with-key',
              line: existingLine,
              stepEndLine: stepRange?.endLine ?? stepLine,
              stepIndent: (stepRange?.indent ?? 6) + 2,
              withStartLine: withRange?.startLine ?? null,
              withEndLine: withRange?.endLine ?? null,
              withIndent: withRange?.indent ?? (stepRange?.indent ?? 6) + 2,
              key: missingCacheKey,
              value: suggestedCacheValue,
            },
          });
        }
      }

      // -----------------------------------------------------------------------
      // RULE RD003: Excessive / default artifact retention-days
      // -----------------------------------------------------------------------
      if (/^actions\/upload-artifact@/i.test(uses)) {
        const rawDays = step.with?.['retention-days'];
        const hasDays = typeof rawDays === 'number' && rawDays > 0;
        const effectiveDays = hasDays ? rawDays : DEFAULT_RETENTION_DAYS;

        if (!hasDays || effectiveDays > options.maxRetentionDays) {
          const matrixSize = jobCost?.matrixSize ?? 1;
          const monthlyGb = options.artifactGbPerRun * options.runsPerMonth * matrixSize;
          const savedDays = Math.max(0, effectiveDays - options.recommendedRetentionDays);
          const estSavings = roundUsd(monthlyGb * savedDays * STORAGE_USD_PER_GB_DAY);
          const existingLine = lineMap?.get(`${stepPath}.with.retention-days`) ?? null;

          findings.push({
            ruleId: 'RD003',
            slug: RULE_CATALOG.RD003.slug,
            check: hasDays ? 'excessive-retention-days' : 'default-retention-days',
            severity: effectiveDays >= 60 ? 'medium' : 'low',
            line: existingLine ?? stepLine,
            jobId,
            message: hasDays
              ? `Job \`${jobId}\` retains uploaded artifacts for ${effectiveDays} days (threshold: <= ${options.maxRetentionDays} days), inflating storage overage charges.`
              : `Job \`${jobId}\` omits \`retention-days\` on \`actions/upload-artifact\`, defaulting to 90 days of paid artifact storage.`,
            recommendation: `Set \`retention-days: ${options.recommendedRetentionDays}\` under \`with:\`.`,
            estimatedMonthlySavingsUsd: estSavings,
            savingsCategory: 'storage',
            patch: {
              type: existingLine ? 'replace-key-value' : 'add-step-with-key',
              line: existingLine,
              stepEndLine: stepRange?.endLine ?? stepLine,
              stepIndent: (stepRange?.indent ?? 6) + 2,
              withStartLine: withRange?.startLine ?? null,
              withEndLine: withRange?.endLine ?? null,
              withIndent: withRange?.indent ?? (stepRange?.indent ?? 6) + 2,
              key: 'retention-days',
              value: options.recommendedRetentionDays,
            },
          });
        }
      }

      // -----------------------------------------------------------------------
      // RULE RD004: Unpinned third-party actions
      // -----------------------------------------------------------------------
      const parsedUses = parseActionUses(uses);
      if (parsedUses?.kind === 'github') {
        const isFirstParty = FIRST_PARTY_OWNERS.has(parsedUses.owner.toLowerCase());
        const isFullSha = FULL_SHA_RE.test(parsedUses.ref);
        const isFloatingBranch = !parsedUses.ref || FLOATING_REF_RE.test(parsedUses.ref);

        if (!isFirstParty && !isFullSha) {
          findings.push({
            ruleId: 'RD004',
            slug: RULE_CATALOG.RD004.slug,
            check: isFloatingBranch ? 'floating-branch-third-party' : 'unpinned-third-party-tag',
            severity: 'high',
            line: stepLine,
            jobId,
            message: `Third-party action \`${uses}\` uses mutable ref \`@${parsedUses.ref || 'none'}\` instead of an immutable 40-char commit SHA.`,
            recommendation: `Pin \`${parsedUses.repoPath}\` to its exact 40-character commit SHA (e.g., \`${parsedUses.repoPath}@<40-char-sha> # ${parsedUses.ref || 'v1'}\`).`,
            estimatedMonthlySavingsUsd: 0,
            savingsCategory: 'security',
            patch: null,
          });
        } else if (isFirstParty && (isFloatingBranch || (options.strictPinning && !isFullSha))) {
          findings.push({
            ruleId: 'RD004',
            slug: RULE_CATALOG.RD004.slug,
            check: isFloatingBranch ? 'floating-branch-first-party' : 'strict-unpinned-first-party',
            severity: isFloatingBranch ? 'high' : 'medium',
            line: stepLine,
            jobId,
            message: `Action \`${uses}\` uses ${isFloatingBranch ? `mutable branch ref \`@${parsedUses.ref}\`` : 'a mutable tag under strict pinning'}.`,
            recommendation: `Pin \`${parsedUses.repoPath}\` to a full 40-character commit SHA.`,
            estimatedMonthlySavingsUsd: 0,
            savingsCategory: 'security',
            patch: null,
          });
        }
      } else if (parsedUses?.kind === 'docker' && !parsedUses.hasDigest) {
        findings.push({
          ruleId: 'RD004',
          slug: RULE_CATALOG.RD004.slug,
          check: 'unpinned-docker-action',
          severity: 'high',
          line: stepLine,
          jobId,
          message: `Docker action \`${uses}\` is not pinned to an immutable \`@sha256:...\` image digest.`,
          recommendation: `Pin the container image by digest (\`docker://<image>@sha256:<digest>\`).`,
          estimatedMonthlySavingsUsd: 0,
          savingsCategory: 'security',
          patch: null,
        });
      }
    }

    // -------------------------------------------------------------------------
    // RULE RD005A: Missing or excessive timeout-minutes
    // -------------------------------------------------------------------------
    const timeoutVal = job['timeout-minutes'];
    const hasTimeout = typeof timeoutVal === 'number' && timeoutVal > 0;
    const timeoutLine = lineMap?.get(`${jobPath}.timeout-minutes`) ?? null;

    if (!hasTimeout || timeoutVal > options.maxTimeoutMinutes) {
      const effectiveTimeout = hasTimeout ? timeoutVal : DEFAULT_TIMEOUT_MINUTES;
      const runsOnLine = getLine(lineMap, `${jobPath}.runs-on`, jobLine);
      const maxRate =
        (jobCost?.osCounts.macos ?? 0) > 0
          ? RATES_2026_USD_PER_MIN.macos
          : (jobCost?.osCounts.windows ?? 0) > 0
            ? RATES_2026_USD_PER_MIN.windows
            : RATES_2026_USD_PER_MIN.linux;
      const hungExposureUsd = roundUsd(effectiveTimeout * maxRate);
      const cappedExposureUsd = roundUsd(options.recommendedTimeoutMinutes * maxRate);

      findings.push({
        ruleId: 'RD005',
        slug: RULE_CATALOG.RD005.slug,
        check: hasTimeout ? 'excessive-timeout-minutes' : 'missing-timeout-minutes',
        severity: !hasTimeout && (jobCost?.osCounts.macos ?? 0) > 0 ? 'high' : hasTimeout ? 'medium' : 'high',
        line: timeoutLine ?? jobLine,
        jobId,
        message: hasTimeout
          ? `Job \`${jobId}\` sets \`timeout-minutes: ${effectiveTimeout}\` (> ${options.maxTimeoutMinutes} min). A single hung run can burn $${hungExposureUsd.toFixed(2)}.`
          : `Job \`${jobId}\` omits \`timeout-minutes\` (defaults to 360 min / 6 hrs). A single hung run can burn $${hungExposureUsd.toFixed(2)} instead of $${cappedExposureUsd.toFixed(2)}.`,
        recommendation: `Set \`timeout-minutes: ${options.recommendedTimeoutMinutes}\` on job \`${jobId}\`.`,
        estimatedMonthlySavingsUsd: 0,
        hungRunExposureUsd: hungExposureUsd,
        savingsCategory: 'risk',
        patch: {
          type: timeoutLine ? 'replace-key-value' : 'add-job-timeout',
          line: timeoutLine,
          afterLine: runsOnLine,
          jobIndent: (jobRange?.indent ?? 2) + 2,
          key: 'timeout-minutes',
          value: options.recommendedTimeoutMinutes,
        },
      });
    }

    // -------------------------------------------------------------------------
    // RULE RD005B: macOS runner trap ($0.062/min = 10.33x Linux $0.006/min)
    // -------------------------------------------------------------------------
    const macInstances = jobCost?.osCounts.macos ?? 0;
    if (macInstances > 0 && !jobUsesMacosTooling(jobId, job)) {
      const rateDiff = RATES_2026_USD_PER_MIN.macos - RATES_2026_USD_PER_MIN.linux;
      const estSavings = roundUsd(rateDiff * options.avgJobMinutes * macInstances * options.runsPerMonth);
      const runsOnLine = getLine(lineMap, `${jobPath}.runs-on`, jobLine);
      const staticMacos =
        typeof job['runs-on'] === 'string' && !job['runs-on'].includes('${{') && classifyRunner(job['runs-on']) === 'macos';

      findings.push({
        ruleId: 'RD005',
        slug: RULE_CATALOG.RD005.slug,
        check: 'macos-runner-trap',
        severity: 'high',
        line: runsOnLine,
        jobId,
        message: `Job \`${jobId}\` runs ${macInstances} macOS instance(s) at $0.062/min (10.33x Linux $0.006/min) without macOS/Apple-specific tooling (Xcode/Swift/Homebrew/iOS).`,
        recommendation: staticMacos
          ? `Switch \`runs-on\` on job \`${jobId}\` from \`${job['runs-on']}\` to \`ubuntu-latest\` to cut runner cost by 90.3%.`
          : `Remove \`macos-*\` from the PR matrix on job \`${jobId}\` (or gate macOS builds to release tags only).`,
        estimatedMonthlySavingsUsd: estSavings,
        savingsCategory: 'compute',
        patch: staticMacos
          ? {
              type: 'replace-key-value',
              line: runsOnLine,
              key: 'runs-on',
              value: 'ubuntu-latest',
            }
          : null,
      });
    }

    // -------------------------------------------------------------------------
    // RULE RD005C: Oversized matrix trap
    // -------------------------------------------------------------------------
    const { combinations, matrixSize } = expandJobMatrix(job);
    if (matrixSize > options.maxMatrixSize) {
      const excessCells = matrixSize - options.maxMatrixSize;
      // Estimate cost of excess cells using average cell rate in this job
      let totalCellRate = 0;
      for (const combo of combinations) {
        const resolved = resolveMatrixExpression(job['runs-on'] ?? 'ubuntu-latest', combo);
        totalCellRate += getRatePerMinute(classifyRunner(resolved));
      }
      const avgCellRate = totalCellRate / combinations.length;
      // Conservative: pruning excess combinations saves 50% of excess cells across monthly PR runs
      const estSavings = roundUsd(excessCells * avgCellRate * options.avgJobMinutes * options.runsPerMonth * 0.5);
      const matrixLine = getLine(lineMap, `${jobPath}.strategy.matrix`, getLine(lineMap, `${jobPath}.strategy`, jobLine));

      findings.push({
        ruleId: 'RD005',
        slug: RULE_CATALOG.RD005.slug,
        check: 'oversized-matrix',
        severity: matrixSize >= 9 || macInstances > 0 ? 'high' : 'medium',
        line: matrixLine,
        jobId,
        message: `Job \`${jobId}\` expands to ${matrixSize} matrix combinations (threshold: <= ${options.maxMatrixSize}), multiplying runner bill on every trigger.`,
        recommendation: `Trim the PR matrix on job \`${jobId}\` to <= ${options.maxMatrixSize} core targets (e.g., latest LTS + Linux on PRs; run full matrix on nightly/release).`,
        estimatedMonthlySavingsUsd: estSavings,
        savingsCategory: 'compute',
        patch: null,
      });
    }
  }

  // Deterministic capped savings aggregation (avoids double-counting overlapping compute rules)
  const rawComputeSavings = findings
    .filter((f) => f.savingsCategory === 'compute')
    .reduce((sum, f) => sum + f.estimatedMonthlySavingsUsd, 0);
  const rawStorageSavings = findings
    .filter((f) => f.savingsCategory === 'storage')
    .reduce((sum, f) => sum + f.estimatedMonthlySavingsUsd, 0);

  const cappedComputeSavings = Math.min(rawComputeSavings, costEstimate.monthlyComputeUsd * 0.85);
  const cappedStorageSavings = Math.min(rawStorageSavings, costEstimate.monthlyStorageUsd);
  const totalMonthlyAvoidableWasteUsd = roundUsd(cappedComputeSavings + cappedStorageSavings);
  const projectedMonthlySpendUsd = roundUsd(
    Math.max(0, costEstimate.monthlyTotalUsd - totalMonthlyAvoidableWasteUsd)
  );

  // Sort findings deterministically by line number, then ruleId, then check
  findings.sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId) || a.check.localeCompare(b.check));

  return {
    findings,
    summary: {
      totalFindings: findings.length,
      high: findings.filter((f) => f.severity === 'high').length,
      medium: findings.filter((f) => f.severity === 'medium').length,
      low: findings.filter((f) => f.severity === 'low').length,
      monthlySpendUsd: costEstimate.monthlyTotalUsd,
      monthlyAvoidableWasteUsd: totalMonthlyAvoidableWasteUsd,
      projectedMonthlySpendUsd,
      annualizedSavingsUsd: roundUsd(totalMonthlyAvoidableWasteUsd * 12),
      maxHungRunExposureUsd: costEstimate.maxHungRunExposureUsd,
    },
  };
}
