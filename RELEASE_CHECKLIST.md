# RunnerDiet — 1-Minute Release Checklist

Fast, deterministic post-GitHub-connect steps to publish **RunnerDiet / PR-Guard (`v1.0.0` / `v1`)** to GitHub and the GitHub Marketplace at **0 AED cost**.

---

## Pre-Flight Verification (Local — 10 seconds)

Run inside `/home/antigravity/ventures/runnerdiet/`:

```bash
# 1. Confirm 100% deterministic unit & integration tests pass
npm test

# 2. Confirm self-dogfooding CI workflow passes with $0.00 avoidable waste
node ./bin/runnerdiet.mjs .github/workflows --max-monthly-waste 0 --fail-on low

# 3. Confirm zero external runtime dependencies
node -e "const p=require('./package.json'); console.log('deps:', Object.keys(p.dependencies||{}).length)"
```

Expected:
- `npm test`: **100% pass, 0 fail**
- Self-dogfood CLI: **0 findings, `$0.00/mo` waste, `PASS (exit 0)`**
- `deps: 0`

---

## 1-Minute Push, Tag & Marketplace Publish (Post-GitHub-Connect)

### Step 1 — Initialize Git & Push to Public Repository (20s)
```bash
git init -b main
git add .
git commit -m "feat: RunnerDiet v1.0.0 deterministic CI spend circuit-breaker & auto-patcher"

# Create public repo (or attach existing remote)
gh repo create runnerdiet/runnerdiet-action --public --source=. --remote=origin --push
```

### Step 2 — Verify Green CI on GitHub Actions (15s)
- Open the **Actions** tab on GitHub and confirm `RunnerDiet CI & Self-Dogfood Guard` (`.github/workflows/ci.yml`) turns green on `main` (runs `npm test`, CLI zero-waste gate, and `uses: ./`).

### Step 3 — Tag `v1.0.0` & Major Floating Tag `v1` (10s)
```bash
git tag -a v1.0.0 -m "Release v1.0.0 — Deterministic CI Spend Guard & Auto-Patcher"
git tag -f v1 v1.0.0
git push origin v1.0.0
git push -f origin v1
```

### Step 4 — Draft & Publish GitHub Marketplace Release (15s)
1. Go to **Releases -> Draft a new release** on GitHub (or run `gh release create v1.0.0 --title "v1.0.0 — RunnerDiet CI Spend Guard" --notes-file docs/marketplace-listing.md`).
2. Check **"Publish this Action to the GitHub Marketplace"**.
3. Verify auto-detected `action.yml` metadata:
   - Name: `RunnerDiet — CI Spend Guard & Auto-Patcher`
   - Branding: `shield` / `green`
   - Categories: **Continuous integration** (Primary) + **Code quality** (Secondary)
4. Paste copy from [`docs/marketplace-listing.md`](./docs/marketplace-listing.md) and embed [`docs/preview_pr_guard.png`](./docs/preview_pr_guard.png).
5. Click **Publish release**.

### Step 5 — Post-Publish Smoke Check (Optional — 5s)
- Enable **GitHub Sponsors** (free, 0 AED) on the repo/account and add the `$29/mo` Team / Org Policy Pack tier from `docs/marketplace-listing.md`.
- Open a test PR with a copy of `fixtures/vulnerable-ci.yml` to verify live sticky PR-Guard comment + exit code `2` circuit-breaker badge.
