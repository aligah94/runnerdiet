#!/usr/bin/env node
/**
 * RunnerDiet / PR-Guard CLI
 * Zero-dependency deterministic GitHub Actions cost & hygiene static analyzer.
 *
 * Exit codes:
 *   0 - Clean / within policy & budget guardrails
 *   1 - Severity policy violation (--fail-on)
 *   2 - Spend/waste circuit-breaker tripped (--max-monthly-spend / --max-monthly-waste)
 *   3 - Usage, filesystem, or YAML parse error
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePaths } from '../src/analyzer.mjs';
import {
  formatDiff,
  formatJson,
  formatMarkdown,
  formatPrComment,
  formatText,
} from '../src/formatter.mjs';

const VERSION = '1.0.0';

const HELP_TEXT = `RunnerDiet v${VERSION} — Deterministic GitHub Actions CI Cost & Hygiene Guard

Usage:
  runnerdiet [paths...] [options]

Defaults:
  Scans .github/workflows if no paths are provided.

Output Options:
  -f, --format <fmt>          Output format: text | json | markdown | pr-comment | diff (default: text)
  --patch, --diff             Include unified diff patch in text/markdown output
  --no-diff                   Omit unified diff patch from markdown/pr-comment output
  -o, --output <file>         Write primary formatted output to a file
  --write-patch <file>        Write combined unified diff (.patch) to a file
  --write-comment <file>      Write PR-Guard Markdown comment to a file
  --apply                     Apply deterministic auto-fixes in place to scanned workflow files

Spend Circuit-Breaker & Policy Exit Codes:
  --max-monthly-spend <usd>   Exit 2 if estimated monthly spend exceeds USD threshold
  --max-monthly-waste <usd>   Exit 2 if estimated avoidable monthly waste exceeds USD threshold
  --fail-on <sev>             Exit 1 if findings >= severity: none | low | medium | high (default: none)
  --strict                    Shorthand for --fail-on high

Cost Estimator & Rule Tuning (2026 GHA rates: Linux $0.006, Win $0.010, macOS $0.062/min):
  --runs-per-month <n>        Monthly workflow runs (default: 200)
  --avg-job-minutes <n>       Average job duration in minutes (default: 8)
  --artifact-gb <n>           Average artifact upload size per run in GB (default: 0.15)
  --max-retention-days <n>    Max allowed artifact retention-days (default: 14)
  --max-matrix-size <n>       Max allowed matrix combinations (default: 6)
  --max-timeout-minutes <n>   Max allowed timeout-minutes (default: 60)
  --strict-pinning            Also flag mutable tags on first-party actions/* and github/*

General:
  -h, --help                  Show this help text
  -v, --version               Show version

Exit Codes:
  0  Pass (clean or within thresholds)
  1  Severity policy violation (--fail-on)
  2  Spend / waste circuit-breaker tripped
  3  CLI usage, file, or YAML parse error
`;

function parseNumberArg(flag, raw) {
  const num = Number(raw);
  if (raw === undefined || raw === '' || Number.isNaN(num) || num < 0) {
    throw new Error(`Invalid numeric value for ${flag}: "${raw ?? ''}"`);
  }
  return num;
}

export function parseCliArgs(argv) {
  const args = {
    paths: [],
    format: 'text',
    includeDiff: undefined,
    output: null,
    writePatch: null,
    writeComment: null,
    apply: false,
    maxMonthlySpend: null,
    maxMonthlyWaste: null,
    failOn: 'none',
    runsPerMonth: 200,
    avgJobMinutes: 8,
    artifactGbPerRun: 0.15,
    maxRetentionDays: 14,
    maxMatrixSize: 6,
    maxTimeoutMinutes: 60,
    strictPinning: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      args.paths.push(token);
      continue;
    }

    let flag = token;
    let inlineVal;
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      flag = token.slice(0, eqIdx);
      inlineVal = token.slice(eqIdx + 1);
    }

    const nextVal = () => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '-v':
      case '--version':
        args.version = true;
        break;
      case '-f':
      case '--format': {
        const val = (nextVal() ?? '').toLowerCase();
        if (!['text', 'json', 'markdown', 'pr-comment', 'diff'].includes(val)) {
          throw new Error(`Unsupported format "${val}". Expected: text | json | markdown | pr-comment | diff`);
        }
        args.format = val;
        break;
      }
      case '--patch':
      case '--diff':
        args.includeDiff = true;
        break;
      case '--no-diff':
        args.includeDiff = false;
        break;
      case '-o':
      case '--output':
        args.output = nextVal();
        break;
      case '--write-patch':
        args.writePatch = nextVal();
        break;
      case '--write-comment':
        args.writeComment = nextVal();
        break;
      case '--apply':
        args.apply = true;
        break;
      case '--max-monthly-spend':
        args.maxMonthlySpend = parseNumberArg(flag, nextVal());
        break;
      case '--max-monthly-waste':
        args.maxMonthlyWaste = parseNumberArg(flag, nextVal());
        break;
      case '--fail-on': {
        const val = (nextVal() ?? '').toLowerCase();
        if (!['none', 'low', 'medium', 'high'].includes(val)) {
          throw new Error(`Invalid --fail-on value "${val}". Expected: none | low | medium | high`);
        }
        args.failOn = val;
        break;
      }
      case '--strict':
        args.failOn = 'high';
        break;
      case '--runs-per-month':
        args.runsPerMonth = parseNumberArg(flag, nextVal());
        break;
      case '--avg-job-minutes':
        args.avgJobMinutes = parseNumberArg(flag, nextVal());
        break;
      case '--artifact-gb':
        args.artifactGbPerRun = parseNumberArg(flag, nextVal());
        break;
      case '--max-retention-days':
        args.maxRetentionDays = parseNumberArg(flag, nextVal());
        break;
      case '--max-matrix-size':
        args.maxMatrixSize = parseNumberArg(flag, nextVal());
        break;
      case '--max-timeout-minutes':
        args.maxTimeoutMinutes = parseNumberArg(flag, nextVal());
        break;
      case '--strict-pinning':
        args.strictPinning = true;
        break;
      default:
        throw new Error(`Unknown option: ${flag}. Run "runnerdiet --help" for usage.`);
    }
  }

  return args;
}

export function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr, cwd: process.cwd() }) {
  try {
    const args = parseCliArgs(argv);

    if (args.help) {
      io.stdout.write(HELP_TEXT);
      return 0;
    }

    if (args.version) {
      io.stdout.write(`runnerdiet v${VERSION}\n`);
      return 0;
    }

    const report = analyzePaths(args.paths, {
      cwd: io.cwd,
      runsPerMonth: args.runsPerMonth,
      avgJobMinutes: args.avgJobMinutes,
      artifactGbPerRun: args.artifactGbPerRun,
      maxRetentionDays: args.maxRetentionDays,
      maxMatrixSize: args.maxMatrixSize,
      maxTimeoutMinutes: args.maxTimeoutMinutes,
      strictPinning: args.strictPinning,
      maxMonthlySpend: args.maxMonthlySpend,
      maxMonthlyWaste: args.maxMonthlyWaste,
      failOn: args.failOn,
    });

    if (report.workflows.length === 0) {
      io.stderr.write('RunnerDiet: no .yml/.yaml workflow files found in target path(s).\n');
      return 3;
    }

    if (args.apply) {
      for (const wf of report.workflows) {
        if (wf.patch.appliedCount > 0 && wf.absolutePath) {
          fs.writeFileSync(wf.absolutePath, wf.patch.patchedText, 'utf8');
        }
      }
    }

    const includeDiff =
      args.includeDiff !== undefined
        ? args.includeDiff
        : args.format === 'markdown' || args.format === 'pr-comment';

    let primaryOut;
    if (args.format === 'json') primaryOut = formatJson(report);
    else if (args.format === 'markdown') primaryOut = formatMarkdown(report, { includeDiff });
    else if (args.format === 'pr-comment') primaryOut = formatPrComment(report, { includeDiff });
    else if (args.format === 'diff') primaryOut = formatDiff(report);
    else primaryOut = formatText(report, { includeDiff });

    if (args.writePatch) {
      const target = path.resolve(io.cwd, args.writePatch);
      fs.writeFileSync(target, formatDiff(report), 'utf8');
    }

    if (args.writeComment) {
      const target = path.resolve(io.cwd, args.writeComment);
      fs.writeFileSync(target, formatPrComment(report, { includeDiff: true }), 'utf8');
    }

    if (args.output) {
      const target = path.resolve(io.cwd, args.output);
      fs.writeFileSync(target, primaryOut, 'utf8');
    } else {
      io.stdout.write(primaryOut);
    }

    return report.policy.exitCode;
  } catch (err) {
    io.stderr.write(`RunnerDiet error: ${err.message}\n`);
    return 3;
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const code = runCli(process.argv.slice(2));
  process.exit(code);
}
