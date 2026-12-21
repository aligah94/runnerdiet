/**
 * 2026 GitHub Actions deterministic cost estimator.
 *
 * Official 2026 standard runner per-minute rates (USD):
 *   - Linux   (2-core standard): $0.006 / min
 *   - Windows (2-core standard): $0.010 / min
 *   - macOS   (3/4-core M1/M2):  $0.062 / min
 *   - Self-hosted:               $0.000 / min (GitHub runner billing)
 *
 * Artifact / cache overage storage rate:
 *   - $0.008 / GB-day ($0.24 / GB-month)
 */

export const RATES_2026_USD_PER_MIN = Object.freeze({
  linux: 0.006,
  windows: 0.010,
  macos: 0.062,
  'self-hosted': 0.0,
});

export const STORAGE_USD_PER_GB_DAY = 0.008;
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_TIMEOUT_MINUTES = 360;

export const DEFAULT_COST_ASSUMPTIONS = Object.freeze({
  runsPerMonth: 200,
  avgJobMinutes: 8,
  artifactGbPerRun: 0.15,
  recommendedRetentionDays: 7,
  recommendedTimeoutMinutes: 15,
});

export function roundUsd(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Normalize a `runs-on` value (string, string[], or object) into a list of label strings.
 */
export function extractRunnerLabels(runsOn) {
  if (!runsOn) return [];
  if (typeof runsOn === 'string') return [runsOn];
  if (Array.isArray(runsOn)) {
    return runsOn.filter((x) => typeof x === 'string');
  }
  if (typeof runsOn === 'object') {
    const labels = [];
    if (typeof runsOn.labels === 'string') labels.push(runsOn.labels);
    else if (Array.isArray(runsOn.labels)) {
      labels.push(...runsOn.labels.filter((x) => typeof x === 'string'));
    }
    if (typeof runsOn.group === 'string') labels.push(runsOn.group);
    return labels;
  }
  return [];
}

/**
 * Classify a runner label (or list of labels) into 'linux' | 'windows' | 'macos' | 'self-hosted'.
 */
export function classifyRunner(runsOn) {
  const labels = extractRunnerLabels(runsOn).map((l) => l.toLowerCase());
  if (labels.length === 0) return 'linux';

  if (labels.some((l) => l.includes('self-hosted'))) {
    return 'self-hosted';
  }
  if (labels.some((l) => l.includes('macos') || l.includes('osx') || l.includes('darwin'))) {
    return 'macos';
  }
  if (labels.some((l) => l.includes('windows') || l.includes('win-'))) {
    return 'windows';
  }
  if (labels.some((l) => l.includes('ubuntu') || l.includes('linux'))) {
    return 'linux';
  }
  return 'linux';
}

export function getRatePerMinute(os) {
  return RATES_2026_USD_PER_MIN[os] ?? RATES_2026_USD_PER_MIN.linux;
}

/**
 * Resolve `${{ matrix.<key> }}` placeholders inside a string using a concrete matrix combination.
 */
export function resolveMatrixExpression(value, combo) {
  if (typeof value === 'string') {
    return value.replace(/\$\{\{\s*matrix\.([a-zA-Z0-9_-]+)\s*\}\}/g, (_, key) => {
      return combo && key in combo ? String(combo[key]) : value;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveMatrixExpression(item, combo));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveMatrixExpression(v, combo);
    }
    return out;
  }
  return value;
}

/**
 * Expand a GitHub Actions `strategy.matrix` into concrete cell objects.
 * Supports axes cartesian product, `exclude`, and `include` (augment or append).
 */
export function expandJobMatrix(job) {
  const matrix = job?.strategy?.matrix;
  if (!matrix || typeof matrix !== 'object') {
    return { combinations: [{}], matrixSize: 1, hasMatrix: false };
  }

  const axisEntries = Object.entries(matrix).filter(
    ([key, val]) => key !== 'include' && key !== 'exclude' && Array.isArray(val) && val.length > 0
  );

  let combinations = [{}];
  if (axisEntries.length > 0) {
    for (const [axisKey, values] of axisEntries) {
      const next = [];
      for (const combo of combinations) {
        for (const val of values) {
          next.push({ ...combo, [axisKey]: val });
        }
      }
      combinations = next;
    }
  } else if (Array.isArray(matrix.include) && matrix.include.length > 0) {
    combinations = [];
  }

  // Apply excludes
  if (Array.isArray(matrix.exclude)) {
    for (const rule of matrix.exclude) {
      if (!rule || typeof rule !== 'object') continue;
      const ruleEntries = Object.entries(rule);
      combinations = combinations.filter((combo) => {
        const matchesAll = ruleEntries.every(([k, v]) => String(combo[k]) === String(v));
        return !matchesAll;
      });
    }
  }

  // Apply includes
  if (Array.isArray(matrix.include)) {
    const axisKeys = new Set(axisEntries.map(([k]) => k));
    for (const inc of matrix.include) {
      if (!inc || typeof inc !== 'object') continue;
      const sharedAxisKeys = Object.keys(inc).filter((k) => axisKeys.has(k));
      if (sharedAxisKeys.length > 0 && combinations.length > 0) {
        let matchedAny = false;
        combinations = combinations.map((combo) => {
          const matches = sharedAxisKeys.every((k) => String(combo[k]) === String(inc[k]));
          if (matches) {
            matchedAny = true;
            return { ...combo, ...inc };
          }
          return combo;
        });
        if (!matchedAny) {
          combinations.push({ ...inc });
        }
      } else {
        combinations.push({ ...inc });
      }
    }
  }

  if (combinations.length === 0) {
    combinations = [{}];
  }

  return {
    combinations,
    matrixSize: combinations.length,
    hasMatrix: axisEntries.length > 0 || (Array.isArray(matrix.include) && matrix.include.length > 0),
  };
}

/**
 * Estimate monthly compute and artifact storage spend for a parsed workflow object.
 */
export function estimateWorkflowCost(workflow, userOptions = {}) {
  const assumptions = {
    ...DEFAULT_COST_ASSUMPTIONS,
    ...userOptions,
  };

  const jobsObj = workflow?.jobs && typeof workflow.jobs === 'object' ? workflow.jobs : {};
  const jobEstimates = [];

  let totalRunComputeUsd = 0;
  let totalMonthlyStorageUsd = 0;
  let totalHungExposureUsd = 0;
  const osBreakdown = {
    linux: { instances: 0, monthlyMinutes: 0, monthlyUsd: 0 },
    windows: { instances: 0, monthlyMinutes: 0, monthlyUsd: 0 },
    macos: { instances: 0, monthlyMinutes: 0, monthlyUsd: 0 },
    'self-hosted': { instances: 0, monthlyMinutes: 0, monthlyUsd: 0 },
  };

  for (const [jobId, job] of Object.entries(jobsObj)) {
    if (!job || typeof job !== 'object') continue;

    // Reusable workflow calls (`uses: org/repo/.github/workflows/...`) don't declare `runs-on` directly
    if (job.uses && !job['runs-on']) {
      continue;
    }

    const { combinations, matrixSize, hasMatrix } = expandJobMatrix(job);
    const timeoutMinutes =
      typeof job['timeout-minutes'] === 'number' && job['timeout-minutes'] > 0
        ? job['timeout-minutes']
        : DEFAULT_TIMEOUT_MINUTES;

    const jobOsCounts = { linux: 0, windows: 0, macos: 0, 'self-hosted': 0 };
    let jobPerRunComputeUsd = 0;
    let maxRateForJob = 0;

    for (const combo of combinations) {
      const resolvedRunsOn = resolveMatrixExpression(job['runs-on'] ?? 'ubuntu-latest', combo);
      const os = classifyRunner(resolvedRunsOn);
      const rate = getRatePerMinute(os);

      jobOsCounts[os] += 1;
      maxRateForJob = Math.max(maxRateForJob, rate);

      const instanceRunUsd = assumptions.avgJobMinutes * rate;
      jobPerRunComputeUsd += instanceRunUsd;

      osBreakdown[os].instances += 1;
      osBreakdown[os].monthlyMinutes += assumptions.avgJobMinutes * assumptions.runsPerMonth;
      osBreakdown[os].monthlyUsd += instanceRunUsd * assumptions.runsPerMonth;
    }

    // Artifact storage estimate for upload-artifact steps in this job
    let jobMonthlyStorageUsd = 0;
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      if (!step || typeof step !== 'object' || typeof step.uses !== 'string') continue;
      if (/^actions\/upload-artifact@/i.test(step.uses)) {
        const rawDays = step.with?.['retention-days'];
        const days = typeof rawDays === 'number' && rawDays > 0 ? rawDays : DEFAULT_RETENTION_DAYS;
        // Steady-state monthly storage cost:
        // (GB uploaded per run * runs per month * matrixSize) * retentionDays * $0.008/(GB*day)
        const monthlyGbUploaded = assumptions.artifactGbPerRun * assumptions.runsPerMonth * matrixSize;
        jobMonthlyStorageUsd += monthlyGbUploaded * days * STORAGE_USD_PER_GB_DAY;
      }
    }

    const jobMonthlyComputeUsd = jobPerRunComputeUsd * assumptions.runsPerMonth;
    const hungExposureUsd = timeoutMinutes * maxRateForJob;

    totalRunComputeUsd += jobPerRunComputeUsd;
    totalMonthlyStorageUsd += jobMonthlyStorageUsd;
    totalHungExposureUsd = Math.max(totalHungExposureUsd, hungExposureUsd);

    jobEstimates.push({
      jobId,
      matrixSize,
      hasMatrix,
      osCounts: jobOsCounts,
      timeoutMinutes,
      perRunComputeUsd: roundUsd(jobPerRunComputeUsd),
      monthlyComputeUsd: roundUsd(jobMonthlyComputeUsd),
      monthlyStorageUsd: roundUsd(jobMonthlyStorageUsd),
      monthlyTotalUsd: roundUsd(jobMonthlyComputeUsd + jobMonthlyStorageUsd),
      hungRunExposureUsd: roundUsd(hungExposureUsd),
      rawMonthlyComputeUsd: jobMonthlyComputeUsd,
      rawMonthlyStorageUsd: jobMonthlyStorageUsd,
    });
  }

  for (const key of Object.keys(osBreakdown)) {
    osBreakdown[key].monthlyUsd = roundUsd(osBreakdown[key].monthlyUsd);
  }

  const monthlyComputeUsd = totalRunComputeUsd * assumptions.runsPerMonth;
  const monthlyTotalUsd = monthlyComputeUsd + totalMonthlyStorageUsd;

  return {
    assumptions,
    rates: RATES_2026_USD_PER_MIN,
    perRunComputeUsd: roundUsd(totalRunComputeUsd),
    monthlyComputeUsd: roundUsd(monthlyComputeUsd),
    monthlyStorageUsd: roundUsd(totalMonthlyStorageUsd),
    monthlyTotalUsd: roundUsd(monthlyTotalUsd),
    maxHungRunExposureUsd: roundUsd(totalHungExposureUsd),
    osBreakdown,
    jobs: jobEstimates,
  };
}
