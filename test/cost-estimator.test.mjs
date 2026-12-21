import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RATES_2026_USD_PER_MIN,
  STORAGE_USD_PER_GB_DAY,
  classifyRunner,
  expandJobMatrix,
  estimateWorkflowCost,
} from '../src/pricing.mjs';
import { parseYaml } from '../src/yaml-parser.mjs';

test('2026 official per-minute rates match specification exactly', () => {
  assert.equal(RATES_2026_USD_PER_MIN.linux, 0.006);
  assert.equal(RATES_2026_USD_PER_MIN.windows, 0.010);
  assert.equal(RATES_2026_USD_PER_MIN.macos, 0.062);
  assert.equal(RATES_2026_USD_PER_MIN['self-hosted'], 0.0);
  assert.equal(STORAGE_USD_PER_GB_DAY, 0.008);
});

test('classifyRunner distinguishes linux, windows, macos, and self-hosted labels', () => {
  assert.equal(classifyRunner('ubuntu-latest'), 'linux');
  assert.equal(classifyRunner('ubuntu-24.04'), 'linux');
  assert.equal(classifyRunner('windows-latest'), 'windows');
  assert.equal(classifyRunner('windows-2022'), 'windows');
  assert.equal(classifyRunner('macos-latest'), 'macos');
  assert.equal(classifyRunner('macos-14'), 'macos');
  assert.equal(classifyRunner(['self-hosted', 'macos', 'arm64']), 'self-hosted');
  assert.equal(classifyRunner({ labels: ['windows-latest'] }), 'windows');
});

test('expandJobMatrix handles cartesian axes, exclude, and include', () => {
  const job = {
    strategy: {
      matrix: {
        os: ['ubuntu-latest', 'macos-latest'],
        node: [20, 22],
        exclude: [{ os: 'macos-latest', node: 20 }],
        include: [
          { os: 'ubuntu-latest', node: 22, coverage: true },
          { os: 'windows-latest', node: 22 },
        ],
      },
    },
  };

  const expanded = expandJobMatrix(job);
  assert.equal(expanded.hasMatrix, true);
  // 2x2 = 4, minus 1 exclude = 3, plus 1 new include (and 1 augment) = 4
  assert.equal(expanded.matrixSize, 4);
  const augmented = expanded.combinations.find((c) => c.os === 'ubuntu-latest' && c.node === 22);
  assert.equal(augmented.coverage, true);
  assert.ok(expanded.combinations.some((c) => c.os === 'windows-latest'));
});

test('estimateWorkflowCost computes exact 2026 compute, storage, and hung exposure USD', () => {
  const yaml = `
name: Cost Math Check
on: [push]
jobs:
  linux-job:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/upload-artifact@v4
        with:
          name: report
          path: dist/
          retention-days: 10
  win-job:
    runs-on: windows-latest
    timeout-minutes: 20
    steps:
      - run: echo hi
  mac-job:
    runs-on: macos-14
    steps:
      - run: echo mac
`;
  const { data } = parseYaml(yaml);
  const cost = estimateWorkflowCost(data, {
    runsPerMonth: 100,
    avgJobMinutes: 10,
    artifactGbPerRun: 1,
  });

  // Per run:
  // Linux:   10 min * $0.006 = $0.06
  // Windows: 10 min * $0.010 = $0.10
  // macOS:   10 min * $0.062 = $0.62
  // Total per run = $0.78 -> 100 runs/mo = $78.00 compute
  assert.equal(cost.perRunComputeUsd, 0.78);
  assert.equal(cost.monthlyComputeUsd, 78);

  // Storage: 1 GB/run * 100 runs/mo * 10 days * $0.008/(GB*day) = $8.00
  assert.equal(cost.monthlyStorageUsd, 8);
  assert.equal(cost.monthlyTotalUsd, 86);

  // Hung exposure: mac-job has no timeout-minutes -> 360 min * $0.062 = $22.32
  assert.equal(cost.maxHungRunExposureUsd, 22.32);
});
