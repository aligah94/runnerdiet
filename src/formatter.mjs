/**
 * Output formatters for RunnerDiet / PR-Guard:
 *   - text (CLI human-readable)
 *   - json (machine-readable CI / FinOps pipelines)
 *   - markdown (GitHub Step Summary / docs)
 *   - pr-comment (GitHub Pull Request sticky guard comment)
 *   - diff (combined unified diff suitable for `git apply`)
 */

export const PR_COMMENT_MARKER = '<!-- runnerdiet-pr-guard -->';

function fmtUsd(amount) {
  return `$${Number(amount ?? 0).toFixed(2)}`;
}

function sevBadgeText(severity) {
  if (severity === 'high') return '[HIGH]';
  if (severity === 'medium') return '[MED] ';
  return '[LOW] ';
}

function sevBadgeMd(severity) {
  if (severity === 'high') return 'HIGH';
  if (severity === 'medium') return 'MEDIUM';
  return 'LOW';
}

export function formatDiff(report) {
  const diffs = report.workflows
    .map((wf) => wf.patch?.unifiedDiff)
    .filter((d) => typeof d === 'string' && d.trim().length > 0);
  return diffs.join('\n');
}

export function formatJson(report) {
  const sanitized = {
    tool: report.tool,
    version: report.version,
    deterministic: report.deterministic,
    durationMs: report.durationMs,
    assumptions: report.assumptions,
    totals: report.totals,
    policy: report.policy,
    workflows: report.workflows.map((wf) => ({
      file: wf.file,
      workflowName: wf.workflowName,
      summary: wf.summary,
      cost: {
        perRunComputeUsd: wf.cost.perRunComputeUsd,
        monthlyComputeUsd: wf.cost.monthlyComputeUsd,
        monthlyStorageUsd: wf.cost.monthlyStorageUsd,
        monthlyTotalUsd: wf.cost.monthlyTotalUsd,
        maxHungRunExposureUsd: wf.cost.maxHungRunExposureUsd,
        osBreakdown: wf.cost.osBreakdown,
        jobs: wf.cost.jobs.map((j) => ({
          jobId: j.jobId,
          matrixSize: j.matrixSize,
          osCounts: j.osCounts,
          timeoutMinutes: j.timeoutMinutes,
          perRunComputeUsd: j.perRunComputeUsd,
          monthlyComputeUsd: j.monthlyComputeUsd,
          monthlyStorageUsd: j.monthlyStorageUsd,
          monthlyTotalUsd: j.monthlyTotalUsd,
          hungRunExposureUsd: j.hungRunExposureUsd,
        })),
      },
      findings: wf.findings.map((f) => ({
        ruleId: f.ruleId,
        slug: f.slug,
        check: f.check,
        severity: f.severity,
        line: f.line,
        jobId: f.jobId,
        message: f.message,
        recommendation: f.recommendation,
        estimatedMonthlySavingsUsd: f.estimatedMonthlySavingsUsd,
        savingsCategory: f.savingsCategory,
        ...(f.hungRunExposureUsd !== undefined ? { hungRunExposureUsd: f.hungRunExposureUsd } : {}),
        autoFixable: Boolean(f.patch),
      })),
      patch: {
        appliedCount: wf.patch.appliedCount,
        unifiedDiff: wf.patch.unifiedDiff,
      },
    })),
  };

  return JSON.stringify(sanitized, null, 2) + '\n';
}

export function formatText(report, options = {}) {
  const lines = [];
  const t = report.totals;

  lines.push('RunnerDiet / PR-Guard (Deterministic Static Analyzer)');
  lines.push('='.repeat(60));
  lines.push(
    `Workflows scanned : ${t.workflowsScanned} (${report.durationMs.toFixed(1)} ms | 2026 GHA rates: Linux $0.006, Win $0.010, macOS $0.062/min)`
  );
  lines.push(
    `Estimated spend   : ${fmtUsd(t.monthlySpendUsd)}/mo (compute ${fmtUsd(t.monthlyComputeUsd)} + storage ${fmtUsd(t.monthlyStorageUsd)})`
  );
  lines.push(
    `Avoidable waste   : ${fmtUsd(t.monthlyAvoidableWasteUsd)}/mo (${t.wastePercent.toFixed(1)}%) -> ${fmtUsd(t.annualizedSavingsUsd)}/yr potential savings`
  );
  lines.push(`Projected spend   : ${fmtUsd(t.projectedMonthlySpendUsd)}/mo after applying fixes`);
  lines.push(`Max hung exposure : ${fmtUsd(t.maxHungRunExposureUsd)} per stuck job`);
  lines.push(
    `Findings          : ${t.totalFindings} total (${t.high} high, ${t.medium} medium, ${t.low} low | ${t.autoFixableCount} auto-patchable)`
  );

  for (const wf of report.workflows) {
    lines.push('');
    lines.push(
      `-- ${wf.file} ("${wf.workflowName}") | spend ${fmtUsd(wf.summary.monthlySpendUsd)}/mo | waste ${fmtUsd(wf.summary.monthlyAvoidableWasteUsd)}/mo`
    );

    if (wf.findings.length === 0) {
      lines.push('   PASS: No spend traps or hygiene issues detected.');
      continue;
    }

    for (const f of wf.findings) {
      const impact =
        f.estimatedMonthlySavingsUsd > 0
          ? ` [save ~${fmtUsd(f.estimatedMonthlySavingsUsd)}/mo]`
          : f.hungRunExposureUsd
            ? ` [hung risk ${fmtUsd(f.hungRunExposureUsd)}/run]`
            : '';
      lines.push(`   ${sevBadgeText(f.severity)} ${f.ruleId} (line ${f.line}): ${f.message}${impact}`);
      lines.push(`          Fix: ${f.recommendation}`);
    }
  }

  if (options.includeDiff) {
    const diff = formatDiff(report);
    if (diff) {
      lines.push('');
      lines.push('Suggested Unified Diff Patch:');
      lines.push('-'.repeat(60));
      lines.push(diff.trimEnd());
    }
  }

  lines.push('');
  if (report.policy.passed) {
    lines.push('Policy status     : PASS (exit 0)');
  } else {
    lines.push(`Policy status     : BLOCKED (exit ${report.policy.exitCode})`);
    for (const reason of report.policy.reasons) {
      lines.push(`  ! ${reason}`);
    }
  }

  return lines.join('\n') + '\n';
}

export function formatMarkdown(report, options = {}) {
  const t = report.totals;
  const includeDiff = options.includeDiff !== false;
  const lines = [];

  const statusLabel = report.policy.circuitBreakerTripped
    ? 'CIRCUIT BREAKER TRIPPED'
    : report.policy.severityViolation
      ? 'POLICY CHECK FAILED'
      : t.totalFindings === 0
        ? 'CLEAN'
        : 'OPTIMIZATION OPPORTUNITIES FOUND';

  lines.push(`## RunnerDiet CI Cost & Hygiene Report — ${statusLabel}`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| :--- | ---: |');
  lines.push(`| Workflows scanned | ${t.workflowsScanned} |`);
  lines.push(`| Estimated monthly spend | **${fmtUsd(t.monthlySpendUsd)}/mo** |`);
  lines.push(`| Avoidable monthly waste | **${fmtUsd(t.monthlyAvoidableWasteUsd)}/mo** (${t.wastePercent.toFixed(1)}%) |`);
  lines.push(`| Projected spend after fixes | **${fmtUsd(t.projectedMonthlySpendUsd)}/mo** |`);
  lines.push(`| Annualized savings potential | **${fmtUsd(t.annualizedSavingsUsd)}/yr** |`);
  lines.push(`| Worst-case single hung job exposure | ${fmtUsd(t.maxHungRunExposureUsd)} |`);
  lines.push(`| Findings | ${t.totalFindings} (${t.high} high, ${t.medium} medium, ${t.low} low) |`);
  lines.push('');

  if (report.policy.reasons.length > 0) {
    lines.push('> **Guardrail Triggered:**');
    for (const reason of report.policy.reasons) {
      lines.push(`> - ${reason}`);
    }
    lines.push('');
  }

  for (const wf of report.workflows) {
    lines.push(`### \`${wf.file}\` — ${fmtUsd(wf.summary.monthlySpendUsd)}/mo (save ${fmtUsd(wf.summary.monthlyAvoidableWasteUsd)}/mo)`);
    lines.push('');

    if (wf.findings.length === 0) {
      lines.push('All 5 RunnerDiet spend & hygiene checks passed.');
      lines.push('');
      continue;
    }

    lines.push('| Rule | Severity | Line | Finding | Impact |');
    lines.push('| :--- | :--- | ---: | :--- | ---: |');
    for (const f of wf.findings) {
      const impact =
        f.estimatedMonthlySavingsUsd > 0
          ? `-${fmtUsd(f.estimatedMonthlySavingsUsd)}/mo`
          : f.hungRunExposureUsd
            ? `Risk ${fmtUsd(f.hungRunExposureUsd)}`
            : 'Supply-chain';
      const safeMsg = f.message.replaceAll('|', '\\|');
      lines.push(`| \`${f.ruleId}\` | **${sevBadgeMd(f.severity)}** | ${f.line} | ${safeMsg} | ${impact} |`);
    }
    lines.push('');
  }

  if (includeDiff) {
    const diff = formatDiff(report);
    if (diff) {
      lines.push('<details>');
      lines.push(`<summary>Auto-generated unified diff patch (${t.autoFixableCount} deterministic fix(es) — ready for <code>git apply</code>)</summary>`);
      lines.push('');
      lines.push('```diff');
      lines.push(diff.trimEnd());
      lines.push('```');
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  lines.push(
    `<sub>Deterministic analysis (${report.durationMs.toFixed(1)} ms, zero LLM calls) using 2026 GitHub Actions rates: Linux $0.006/min, Windows $0.010/min, macOS $0.062/min, storage $0.008/GB-day (${report.assumptions.runsPerMonth} runs/mo, ${report.assumptions.avgJobMinutes} min/job).</sub>`
  );

  return lines.join('\n') + '\n';
}

export function formatPrComment(report, options = {}) {
  return `${PR_COMMENT_MARKER}\n${formatMarkdown(report, options)}`;
}
