/**
 * Workflow file discovery, deterministic analysis orchestration,
 * and spend circuit-breaker / severity policy evaluation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yaml-parser.mjs';
import { estimateWorkflowCost, roundUsd } from './pricing.mjs';
import { evaluateRules } from './rules.mjs';
import { generateWorkflowPatch } from './patcher.mjs';

const SEVERITY_RANK = Object.freeze({
  none: 99,
  low: 1,
  medium: 2,
  high: 3,
});

export function isWorkflowFile(filePath) {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.yml') || lower.endsWith('.yaml');
}

/**
 * Discover `.yml` / `.yaml` files from an array of file or directory paths.
 */
export function discoverWorkflowFiles(inputPaths, cwd = process.cwd()) {
  const targets = inputPaths && inputPaths.length > 0 ? inputPaths : ['.github/workflows'];
  const discovered = new Set();

  function walk(absPath) {
    const stat = fs.statSync(absPath);
    if (stat.isFile()) {
      if (isWorkflowFile(absPath)) {
        discovered.add(absPath);
      }
      return;
    }
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(absPath, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        if (entry.name === 'node_modules') continue;
        const child = path.join(absPath, entry.name);
        if (entry.isDirectory()) {
          walk(child);
        } else if (entry.isFile() && isWorkflowFile(child)) {
          discovered.add(child);
        }
      }
    }
  }

  for (const rawTarget of targets) {
    const absPath = path.resolve(cwd, rawTarget);
    if (!fs.existsSync(absPath)) {
      const err = new Error(`Target path not found: ${rawTarget}`);
      err.code = 'ENOENT';
      throw err;
    }
    walk(absPath);
  }

  return Array.from(discovered).sort((a, b) => a.localeCompare(b));
}

/**
 * Analyze a single YAML workflow string deterministically.
 */
export function analyzeWorkflowContent(sourceText, filePath = 'workflow.yml', options = {}) {
  const parsed = parseYaml(sourceText);
  const cost = estimateWorkflowCost(parsed.data, options);
  const { findings, summary } = evaluateRules(parsed, cost, options);
  const patchResult = generateWorkflowPatch(filePath, sourceText, findings);

  return {
    file: filePath,
    workflowName: typeof parsed.data?.name === 'string' ? parsed.data.name : path.basename(filePath),
    cost,
    findings,
    summary,
    patch: patchResult,
  };
}

/**
 * Analyze a list of workflow files/directories and aggregate report totals.
 */
export function analyzePaths(inputPaths, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const startedAt = performance.now();
  const files = discoverWorkflowFiles(inputPaths, cwd);
  const workflows = [];

  for (const absFile of files) {
    const relPath = path.relative(cwd, absFile).replaceAll(path.sep, '/');
    const sourceText = fs.readFileSync(absFile, 'utf8');
    const result = analyzeWorkflowContent(sourceText, relPath || path.basename(absFile), options);
    result.absolutePath = absFile;
    workflows.push(result);
  }

  const totals = aggregateTotals(workflows);
  const policy = evaluatePolicy(totals, options);
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

  return {
    tool: 'runnerdiet',
    version: '1.0.0',
    deterministic: true,
    durationMs,
    assumptions: workflows[0]?.cost?.assumptions ?? {
      runsPerMonth: options.runsPerMonth ?? 200,
      avgJobMinutes: options.avgJobMinutes ?? 8,
      artifactGbPerRun: options.artifactGbPerRun ?? 0.15,
    },
    totals,
    policy,
    workflows,
  };
}

export function aggregateTotals(workflows) {
  let monthlySpendUsd = 0;
  let monthlyComputeUsd = 0;
  let monthlyStorageUsd = 0;
  let monthlyAvoidableWasteUsd = 0;
  let maxHungRunExposureUsd = 0;
  let totalFindings = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  let autoFixableCount = 0;

  for (const wf of workflows) {
    monthlySpendUsd += wf.summary.monthlySpendUsd;
    monthlyComputeUsd += wf.cost.monthlyComputeUsd;
    monthlyStorageUsd += wf.cost.monthlyStorageUsd;
    monthlyAvoidableWasteUsd += wf.summary.monthlyAvoidableWasteUsd;
    maxHungRunExposureUsd = Math.max(maxHungRunExposureUsd, wf.summary.maxHungRunExposureUsd);
    totalFindings += wf.summary.totalFindings;
    high += wf.summary.high;
    medium += wf.summary.medium;
    low += wf.summary.low;
    autoFixableCount += wf.patch.appliedCount;
  }

  const roundedSpend = roundUsd(monthlySpendUsd);
  const roundedWaste = roundUsd(monthlyAvoidableWasteUsd);
  const projectedMonthlySpendUsd = roundUsd(Math.max(0, roundedSpend - roundedWaste));
  const wastePercent = roundedSpend > 0 ? Math.round((roundedWaste / roundedSpend) * 1000) / 10 : 0;

  return {
    workflowsScanned: workflows.length,
    totalFindings,
    high,
    medium,
    low,
    autoFixableCount,
    monthlyComputeUsd: roundUsd(monthlyComputeUsd),
    monthlyStorageUsd: roundUsd(monthlyStorageUsd),
    monthlySpendUsd: roundedSpend,
    monthlyAvoidableWasteUsd: roundedWaste,
    projectedMonthlySpendUsd,
    annualizedSavingsUsd: roundUsd(roundedWaste * 12),
    wastePercent,
    maxHungRunExposureUsd: roundUsd(maxHungRunExposureUsd),
  };
}

/**
 * Evaluate spend circuit-breaker and severity failure policies.
 * Exit codes:
 *   0 = pass
 *   1 = severity policy violation (--fail-on)
 *   2 = spend circuit-breaker tripped (--max-monthly-spend / --max-monthly-waste)
 */
export function evaluatePolicy(totals, options = {}) {
  const maxMonthlySpend =
    typeof options.maxMonthlySpend === 'number' && !Number.isNaN(options.maxMonthlySpend)
      ? options.maxMonthlySpend
      : null;
  const maxMonthlyWaste =
    typeof options.maxMonthlyWaste === 'number' && !Number.isNaN(options.maxMonthlyWaste)
      ? options.maxMonthlyWaste
      : null;
  const failOn = (options.failOn ?? 'none').toLowerCase();
  const minRank = SEVERITY_RANK[failOn] ?? SEVERITY_RANK.none;

  const reasons = [];
  let circuitBreakerTripped = false;
  let severityViolation = false;

  if (maxMonthlySpend !== null && totals.monthlySpendUsd > maxMonthlySpend) {
    circuitBreakerTripped = true;
    reasons.push(
      `Spend circuit-breaker tripped: estimated monthly spend $${totals.monthlySpendUsd.toFixed(2)} exceeds limit $${maxMonthlySpend.toFixed(2)}.`
    );
  }

  if (maxMonthlyWaste !== null && totals.monthlyAvoidableWasteUsd > maxMonthlyWaste) {
    circuitBreakerTripped = true;
    reasons.push(
      `Waste circuit-breaker tripped: estimated monthly avoidable waste $${totals.monthlyAvoidableWasteUsd.toFixed(2)} exceeds limit $${maxMonthlyWaste.toFixed(2)}.`
    );
  }

  const violatingCount =
    (minRank <= SEVERITY_RANK.high ? totals.high : 0) +
    (minRank <= SEVERITY_RANK.medium ? totals.medium : 0) +
    (minRank <= SEVERITY_RANK.low ? totals.low : 0);

  if (violatingCount > 0) {
    severityViolation = true;
    reasons.push(
      `Severity policy failed: ${violatingCount} finding(s) at or above '${failOn}' severity.`
    );
  }

  let exitCode = 0;
  if (circuitBreakerTripped) exitCode = 2;
  else if (severityViolation) exitCode = 1;

  return {
    passed: exitCode === 0,
    exitCode,
    circuitBreakerTripped,
    severityViolation,
    thresholds: {
      maxMonthlySpend,
      maxMonthlyWaste,
      failOn,
    },
    reasons,
  };
}
