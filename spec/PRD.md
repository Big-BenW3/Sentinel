# Sentinel — Product Requirements Document

**Product:** Sentinel — Autonomous GitHub QA & Fix Agent for Telegram  
**Version:** 1.0  
**Owner:** Build agent  
**Deploy owner:** Friend (Cloudflare + GitHub infrastructure)  
**Status:** Draft — pending your review before commit

---

## 1. Product

### 1.1 One-line description
Sentinel is an AI-powered QA engineer living inside Telegram. You connect GitHub once, pick any repository, and Sentinel automatically detects what kind of project it is, runs real tests in an isolated sandbox, sends you screenshot proof plus a structured audit report, and — only if real issues are found — offers a One-Tap Fix that patches, re-verifies, and opens a Pull Request for your final approval.

### 1.2 The problem
- You push code but do not know if the site, CLI, or API actually works until users complain.
- Setting up Playwright, mock APIs, and GitHub Actions per repository is heavy and repetitive.
- Existing bots either spam you with low-signal alerts or blindly edit code without proof.
- You need visual proof and a human gate before any fix reaches your codebase.

### 1.3 The solution
One central tester on GitHub Actions (the **Runner Repo**) that clones any target repo into an ephemeral Linux VM, runs tests, captures screenshots, and opens PRs back onto the target repo — with zero config files added to your projects. A Cloudflare Worker (the **Brain**) tracks state, encrypted credentials, and watchlists. Telegram is your remote control.

### 1.4 Target audience
- Solo developers and small teams shipping web apps, CLI tools, or backend APIs on GitHub.
- Users who live in Telegram and want QA results inside chat, not another dashboard.

### 1.5 Goals (v1)
| # | Goal |
|---|------|
| G1 | Scan any repo via `/scan <repo>` and get screenshot proof + audit in under 15 minutes. |
| G2 | Evidence first: no fix is proposed until you see the problems and approve. |
| G3 | One-tap verified fix: patch, re-test up to 3x, open PR with Before/After screenshots. |
| G4 | Zero per-repo config: no GitHub Actions YAML copied into target repos. |
| G5 | Quiet autopilot: watchlist scans run silently unless an issue is found. |
| G6 | Credential safety: auto-delete Telegram messages, AES-GCM encrypt keys, 30-day TTL. |

### 1.6 Non-goals (v1)
- Auto-merge without your tap.
- Slack, Discord, or email notifications.
- Load testing or production chaos at scale.
- IDE plugin or VS Code extension.
- Multi-tenant team billing.

---

## 2. User Journeys

### Journey A: One-time setup
1. User sends `/start` in Telegram.
2. Sentinel replies with a one-click link to authorize GitHub via Cloudflare OAuth.
3. User installs the GitHub App on "All Repositories" or selected repos.
4. Sentinel confirms connection and shows `/repos`.

### Journey B: Manual scan (`/scan`)
1. User sends `/scan my-shop main` (or `/scan https://staging.example.com`).
2. Sentinel posts one live progress card and edits it in place:
   - `[1/4] Cloning repo & detecting stack (Node.js + FastAPI)...`
   - `[2/4] Spinning up Postgres & Mock Stripe API...`
   - `[3/4] Running Playwright & capturing 6 screenshots...`
   - `[4/4] Analyzing logs, network traces & visual layout...`
3. Sentinel sends a Telegram media group (photo album): key pages, mobile layout, terminal output, API response cards.
4. Sentinel sends a structured audit report:
   - **Case A — Clean:** `✅ All 14 checks passed on main (commit a1b2c3d). No fix needed!`
   - **Case B — Issues:** `🚨 Audit Report for my-app (2 Issues Found): ...`
5. If issues found, Sentinel offers: `[One-Tap Fix (All)] [Fix #1 Only] [Fix #2 Only] [Fix with Custom Note] [Ignore]`.

### Journey C: One-tap verified fix
1. User taps `One-Tap Fix`.
2. Sentinel creates branch `sentinel/fix-123`, applies the code fix, and re-runs the exact same tests.
3. Self-correction loop: if tests still fail, the AI sees the new error and iterates up to 3 times.
4. Once verified green, Sentinel opens a GitHub PR with "Before vs. After" screenshots embedded.
5. Sentinel sends the PR link on Telegram: `[Approve & Merge PR] [View Diff] [Close PR]`.
6. User taps approve; Sentinel merges (or user merges manually).

### Journey D: Autopilot watchlist
1. User sends `/watch my-shop` and picks trigger mode: `On Every Push`, `On Pull Requests`, or `Daily Health Check`.
2. Sentinel scans automatically on trigger.
3. **Quiet Mode ON (default):** No progress cards. Only messages you if an issue or regression is found.
4. User sends `/unwatch my-shop` to stop.

### Journey E: PR Guardrail (incoming PRs)
1. Someone opens a PR on a watched repo.
2. Sentinel automatically scans the PR branch.
3. Posts screenshots + review in Telegram.
4. You tap `Merge` or `Request Changes`.

### Journey F: Voice note instructions
1. User replies to any scan report with a voice note explaining a custom test case or fix.
2. Cloudflare Workers AI (Whisper) transcribes it.
3. Instructions pass to the coding agent for the fix loop.

---

## 3. Features

### 3.1 Setup & Repository Discovery
- `/start` — Onboarding + GitHub OAuth link.
- `/repos` — Paginated list of all GitHub repos (public & private) with `[Scan]` and `[Watch]` buttons.
- `/scan <repo> [branch]` — Immediate deep scan (e.g. `/scan my-cli` or `/scan my-web staging`).
- `/scan <url>` — Scans a live staging or Cloudflare Pages preview URL without cloning.
- `/help` — Command tips and troubleshooting.

### 3.2 Smart Intelligence & Auto-Discovery (5-second Recon)
- **Web App:** Detects Next.js, React, Vue, Svelte, Astro, Django, Rails, static HTML. Launches dev server + Playwright (Chromium, desktop & mobile viewports).
- **CLI Application:** Detects `bin` fields, `pyproject.toml` entrypoints, `Cargo.toml`, `go.mod`, bash scripts. Reads `--help` and README, generates test command matrices, runs in virtual terminal (PTY), converts ANSI output to PNG screenshots.
- **Backend / API Service:** Detects Express, FastAPI, NestJS, Go Fiber. Parses OpenAPI/Swagger specs or route files. Runs endpoint fuzzing, schema validation, status checks.
- **Monorepo / Hybrid:** Detects multiple apps (e.g. `/apps/web` + `/packages/cli`), runs separate test suites for each.

### 3.3 Pre-Flight Environment & Auth Inspector
- Scans `.env.example`, config files, and login routes before running tests.
- **Proactive Credential Prompt:** If app needs login or API keys, pauses before failing and messages Telegram:
  `🔍 Pre-Flight Check on my-saas (Web App): Detected a /login wall and STRIPE_TEST_KEY in .env.example. How should I proceed?`
  Buttons: `[Enter Test Credentials] [Auto-Create Dummy Account] [Mock Mode]`.
- **Auto-Wipe & Encrypted Vault:** Passwords/tokens sent in Telegram are immediately deleted from chat history, encrypted, and saved in Cloudflare KV Vault.

### 3.4 Smart API & External Service Mocking
- Spins up lightweight local mock server (MSW / Prism / custom stubs) based on OpenAPI spec, TypeScript interfaces, or `.env` endpoints.
- Tests happy paths (200 OK) and chaos/edge cases (500 errors, timeouts, malformed JSON).
- Mocks for Stripe, OpenAI, Twilio, external databases — never hits real production APIs.

### 3.5 Evidence First, Fix Only If Needed (4-stage pipeline)
- **Stage 1:** Live progress card edited in place.
- **Stage 2:** Visual proof via Telegram media group (photo album).
- **Stage 3:** Structured audit report. Clean bill of health OR issues discovered + fix buttons.
- **Stage 4:** Verified patch & PR approval only after you tap Fix.

### 3.6 Telegram Command Reference

| Command | Description |
|---------|-------------|
| `/start` | Welcome onboarding + GitHub OAuth link |
| `/repos` | Paginated repo list with Scan / Watch buttons |
| `/scan <repo> [branch]` | Trigger immediate deep scan |
| `/scan <url>` | Scan live staging/preview URL |
| `/watchlist` | View repos on autopilot, toggle rules |
| `/watch <repo>` | Add repo to watchlist (push / PR / daily) |
| `/unwatch <repo>` | Remove from automated scanning |
| `/quiet <on\|off>` | Quiet mode (default ON) |
| `/vault` | View/update/wipe saved credentials |
| `/auth <repo>` | Set/update test login credentials (auto-deletes message) |
| `/mocks <repo>` | Configure API mocking rules |
| `/rules <repo>` | Set custom testing instructions |
| `/status` | Running sandboxes, queue, open PRs awaiting approval |
| `/history [repo]` | Last 10 scan reports with PR links |
| `/cancel` | Abort running sandbox scan or fix job |
| `/help` | Command tips + troubleshooting |

### 3.7 Additional Smart v1 Features
- **PR Guardrail Mode:** Automatically scans incoming PRs, posts review in Telegram.
- **Diff-Aware Smart Scoping:** Checks `git diff` first. README-only edits skip heavy browser sandbox; `payments/**` edits focus payment flows.
- **Voice Note Instructions:** Whisper transcription passed to coding agent.

---

## 4. Success Metrics
| Metric | Target |
|--------|--------|
| Scan completion time | < 15 minutes for typical repo |
| False-positive PR rate | < 5% |
| Time from issue detected to PR opened | < 20 minutes |
| Watchlist quiet-mode noise | 0 messages unless issue found |
| Credential message auto-delete | < 48 hours |

---

## 5. Out of Scope for v1
- Auto-merge PRs.
- Notifications outside Telegram.
- Multi-user team workspaces.
- Production load testing.
- Self-hosted runner option (central Runner Repo only).
