# RunnerDiet / PR-Guard

**Deterministic GitHub Actions CI cost analyzer, spend circuit-breaker, and unified-diff auto-patcher.**

> **Zero LLM calls. Zero runtime dependencies. Executes offline in < 50 ms.**

RunnerDiet statically parses `.github/workflows/*.yml`, models monthly spend using **2026 GitHub Actions runner & storage rates**, flags the 5 highest-impact cost and supply-chain traps, blocks runaway PRs with configurable spend circuit-breakers, and generates `git apply`-ready unified diffs and sticky PR comments.

---

## Why RunnerDiet?

A single misconfigured PR workflow—missing `concurrency`, uncached `setup-node`, default 90-day artifact retention, missing `timeout-minutes`, or an unnecessary `macos-latest` runner (**10.33x Linux cost**) inside a 3x3 matrix—can silently burn **$500–$700+/month** on a single repository.

| 2026 GitHub Actions Resource | Standard Rate (USD) | Relative Multiplier |
| :--- | ---: | ---: |
| **Linux** (2-core standard `ubuntu-*`) | **$0.006 / min** | 1.0x baseline |
| **Windows** (2-core standard `windows-*`) | **$0.010 / min** | 1.67x Linux |
| **macOS** (M1/M2 `macos-*`) | **$0.062 / min** | **10.33x Linux** |
| **Artifact Storage** (overage / paid tier) | **$0.008 / GB-day** | $0.24 / GB-month |

---

## The 5 Deterministic Rules

| Rule ID | Check | What It Catches | Auto-Patch? |
| :--- | :--- | :--- | :---: |
| **`RD001`** | `missing-concurrency` | Missing `concurrency` or `cancel-in-progress: true` on `pull_request`/`push` workflows (overlapping duplicate runs). | Yes |
| **`RD002`** | `uncached-setup-action` | `actions/setup-node`, `setup-python`, `setup-java`, `setup-go`, `setup-dotnet`, and `ruby/setup-ruby` without built-in caching (suppressed if `actions/cache` is present). | Yes |
| **`RD003`** | `excessive-artifact-retention` | `actions/upload-artifact` omitting `retention-days` (defaults to **90 days**) or exceeding threshold (`> 14` days). | Yes |
| **`RD004`** | `unpinned-third-party-action` | Third-party actions not pinned to an immutable 40-char commit SHA, floating `@main`/`@latest` refs, or unpinned `docker://` tags. | Advisory |
| **`RD005`** | `runner-and-matrix-trap` | Missing/excessive `timeout-minutes` (default 360 min = **$22.32** per hung macOS job), non-Apple `macos-*` runner traps, and oversized matrices (`> 6` cells). | Yes (timeout & static runner) |

---

## Quick Start: GitHub Action (GitHub Marketplace)

Add `.github/workflows/runnerdiet.yml` to enforce spend guardrails and post a sticky PR-Guard comment with one-click unified diff patches on every workflow change:

```yaml
name: RunnerDiet PR-Guard

on:
  pull_request:
    paths:
      - '.github/workflows/**'

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  ci-spend-guard:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v4

      - name: Run RunnerDiet CI Cost & Hygiene Guard
        id: diet
        uses: runnerdiet/runnerdiet-action@v1
        with:
          path: .github/workflows
          runs-per-month: '200'
          avg-job-minutes: '8'
          max-monthly-waste: '50'    # Spend circuit-breaker: exits 2 if waste > $50/mo
          fail-on: 'high'            # Policy gate: exits 1 on any high-severity finding
          comment-on-pr: 'true'
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

### Action Inputs & Outputs

- **Inputs:** `path`, `runs-per-month`, `avg-job-minutes`, `artifact-gb`, `max-monthly-spend`, `max-monthly-waste`, `fail-on`, `max-retention-days`, `max-matrix-size`, `max-timeout-minutes`, `strict-pinning`, `include-diff`, `comment-on-pr`, `github-token`.
- **Outputs:** `monthly-spend`, `monthly-waste`, `projected-spend`, `finding-count`, `high-severity-count`, `circuit-breaker-tripped`, `report-markdown`, `patch-diff`.

---

## Quick Start: Local CLI (Node.js >= 20)

Zero `npm install` required—runs directly with Node.js ESM:

```bash
# Scan .github/workflows and print terminal audit + unified diff
node ./bin/runnerdiet.mjs .github/workflows --diff

# Generate a PR-Guard Markdown report
node ./bin/runnerdiet.mjs fixtures/vulnerable-ci.yml --format pr-comment

# Generate a git-apply-ready patch file
node ./bin/runnerdiet.mjs .github/workflows --format diff > runnerdiet.patch
git apply runnerdiet.patch

# Apply deterministic safe fixes in place
node ./bin/runnerdiet.mjs .github/workflows --apply

# Enforce spend & waste circuit-breakers in CI
node ./bin/runnerdiet.mjs .github/workflows \
  --max-monthly-spend 250 \
  --max-monthly-waste 40 \
  --fail-on high
```

### Circuit-Breaker Exit Codes

| Exit Code | Meaning |
| :---: | :--- |
| `0` | Clean — all checks and budget limits passed |
| `1` | Severity policy failed (`--fail-on low\|medium\|high`) |
| `2` | **Spend / Waste Circuit-Breaker Tripped** (`--max-monthly-spend` or `--max-monthly-waste`) |
| `3` | CLI usage, missing path, or YAML parse error |

---

## Sample Output (`fixtures/vulnerable-ci.yml`)

Running RunnerDiet on `fixtures/vulnerable-ci.yml` (`200 runs/mo`, `8 min/job`) completes in **< 50 ms** and identifies **$601.76/mo ($7,221.12/yr)** in avoidable waste (87.3% of workflow spend):

```diff
--- a/fixtures/vulnerable-ci.yml
+++ b/fixtures/vulnerable-ci.yml
@@ -9,10 +9,15 @@
     branches:
       - main
 
+concurrency:
+  group: ${{ github.workflow }}-${{ github.ref }}
+  cancel-in-progress: true
+
 jobs:
   test-matrix:
     name: Cross-Platform Unit Tests
     runs-on: ${{ matrix.os }}
+    timeout-minutes: 15
...
   lint-and-docs:
     name: Docs & Python Lint
-    runs-on: macos-latest
+    runs-on: ubuntu-latest
+    timeout-minutes: 15
```

---

## Architecture & Security Guarantees

- **100% Deterministic Static Analysis:** Built-in zero-dependency YAML 1.2 subset parser with exact line & block range maps (`src/yaml-parser.mjs`). No LLMs, no AI API tokens, no hallucinated SHAs, no network calls during analysis.
- **Zero Supply-Chain Bloat:** `0` runtime npm dependencies. Runs identically offline, in air-gapped runners, and in GitHub Actions `node20`.
- **Zero False Positives on Apple Builds:** Legitimate `macos-*` workflows invoking `xcodebuild`, `swift`, `fastlane`, `pod`, or `codesign` are automatically recognized and exempted from the macOS runner trap.

---

## Self-Serve Tiers (Open Core & Autonomous Upgrade Path)

| Tier | Distribution | Price | Included |
| :--- | :--- | :--- | :--- |
| **OSS Core & GitHub Action** | Public GitHub Marketplace + CLI (MIT) | **Free ($0)** | Unlimited local & single-repo scans, all 5 rules (`RD001`–`RD005`), 2026 cost estimator, spend circuit-breakers, unified diff auto-patching, sticky PR comments. |
| **Team / Org Policy Pack** | Self-serve via GitHub Sponsors / Stripe Payment Link | **$29 / mo / org** | Multi-repo org-wide spend rollups, custom `.runnerdiet.json` policy baselines, monthly FinOps CSV/JSON exports, priority rule updates. |

---

## Development & Verification

```bash
npm test          # Run full node:test unit & integration suite
npm run smoke     # Run CLI text audit across fixtures/
npm run smoke:pr  # Preview PR-Guard Markdown output
```

## License

MIT — see [LICENSE](./LICENSE).
