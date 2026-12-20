# Sentinel — Implementation Plan

**Source specs:** [`PRD.md`](./PRD.md) (product contract), [`HANDOFF.md`](./HANDOFF.md) (infra/deploy owner), [`../README.md`](../README.md) (overview, commands, stack, commit style)
**Status:** Implemented (Phases 0–6) on branch `feat/sentinel-implementation`. Remaining before go-live is the infra track (HANDOFF §6): real D1/KV ids, secrets, GitHub App, `sentinel-runner` repo. Decisions resolved as recommended in §9: D1 GitHub App install flow (no user OAuth), D2 tap-to-approve-then-merge, D3 pluggable fix engine (`src/fix.ts`, Workers AI when bound), D4 immediate delete + sweep.
**Ownership split (from HANDOFF):** Infra owner = `wrangler.jsonc`, D1/KV provisioning, secrets, GitHub App, Runner Repo, Telegram webhook. Build agent = `src/*`, `.github/workflows/*` (runner), `tests/*`, test/fix logic.

---

## 1. What exists today vs. what must be built

| Area | Spec'd in | Exists today | To build |
|---|---|---|---|
| Product contract | `PRD.md` | ✅ (now `spec/PRD.md`) | — |
| Deploy guide | `HANDOFF.md` | ✅ (now `spec/HANDOFF.md`) | — |
| Worker (`Brain`) | PRD §1.3, §3; README "Tech stack" | ❌ | Hono app, Telegram webhook, GitHub App auth, D1/KV, runner dispatch + callback, scheduled jobs |
| Runner Repo (workshop) | PRD §1.3, §3.2–3.4; HANDOFF §5 | ❌ | `workflow_dispatch` pipeline: recon → env/mock → test → evidence → fix → PR |
| Tests | README "Local development" | ❌ | vitest (worker) + `act` (runner) |
| Infra config | HANDOFF §2–6 | ❌ | `wrangler.jsonc`, D1 migrations, KV `VAULT`, secrets, GitHub App, `sentinel-e2e` env |

---

## 2. Architecture (as spec'd — do not re-litigate in v1)

```
Telegram ─▶ Cloudflare Worker (Brain) ─▶ GitHub Actions Runner Repo (workshop, ephemeral)
                │  D1 (state)                │  clones target repo, tests, screenshots
                │  KV VAULT (encrypted creds)│  opens PR back on target repo
                │  Queues/Cron (planned)     │
                ◀── HMAC-signed callback + artifacts (screenshots/logs)
```

Key invariants from the specs:

1. **Zero per-repo config** — no Actions YAML in target repos (G4). One central private `sentinel-runner` repo.
2. **Evidence before fix** — no patch until the user taps Fix (G2, PRD §3.5).
3. **Secrets never travel in `workflow_dispatch` inputs** (HANDOFF §5.4). Runner gets test credentials from its `sentinel-e2e` environment secrets; user creds are decrypted by the Worker and injected via the environment, never dispatch payloads.
4. **Worker never runs heavy testing itself** (README). It orchestrates, stores state, talks to Telegram/GitHub.
5. **Quiet autopilot** — watchlist scans send nothing unless an issue/regression is found (G5).
6. **Human gate on merge** — see §9 open decision D2 on auto-merge wording.

---

## 3. Target repository layout

```
spec/
  PRD.md                    # product contract (moved)
  HANDOFF.md                # deploy-only guide for infra owner (moved)
  IMPLEMENTATION_PLAN.md    # this file
src/
  index.ts                  # Hono entry: routes below
  telegram/                 # webhook, commands, callback_query handler, progress-card editor
  github/                   # App JWT → installation token (KV-cached), API client, PR/checks
  db/                       # D1 queries (users, repos, watchlist, scans, prs, rules, mocks)
  vault/                    # AES-GCM encrypt/decrypt, 30-day TTL, auto-delete sweep
  runner/                   # workflow_dispatch trigger, correlation map, HMAC callback verify, /cancel
  scans/                    # scan orchestration state machine, quiet-mode gating
  ai/                       # Workers AI Whisper transcription (voice notes)
.runner/                    # (deployed into sentinel-runner repo) workflow + recon/test/fix scripts
tests/                      # vitest: routes, vault crypto, HMAC; act: runner workflows
migrations/                 # D1 migrations (HANDOFF §3 schema)
wrangler.jsonc              # infra owner (HANDOFF §9 boundary)
```

Runner scripts live in `.runner/` here and are copied/synced into `sentinel-runner` by the infra owner per HANDOFF §5.1 (file provided by build agent).

---

## 4. Data model (D1 + KV)

From HANDOFF §3 — extend during Phase 1, additive migrations only in v1 (HANDOFF §8):

```sql
users(telegram_id UNIQUE, github_login, created_at)
repos(owner, name UNIQUE(owner,name), installation_id, default_branch)
watchlist(user_id, repo_id, branch, mode, paths)      -- mode: push | pr | daily
scans(repo_id, sha, status, report_json, created_at)  -- status: queued|running|needs_creds|clean|failed|fixed
prs(repo_id, number, head_sha, base_sha, state)
rules(repo_id, type, config_json, enabled)            -- custom test instructions (/rules)
mocks(repo_id, name, body_json, expires_at)           -- /mocks rules, TTL-bound
```

Indexes: `scans(repo_id, created_at)`, `watchlist(user_id)` (HANDOFF §3).

KV:
- `VAULT` — AES-GCM-encrypted credentials per repo/user, 30-day TTL (G6), wiped via `/vault`.
- Correlation map — `correlation_id → {scan_id, chat_id, message_id, repo, branch, mode}` for async runner callbacks + progress-card edits.
- GitHub installation-token cache (short TTL, until expiry).

---

## 5. Worker routes & Telegram surface

### HTTP routes (`src/index.ts`)
| Route | Purpose | Auth |
|---|---|---|
| `GET /healthz` | Deploy check → `ok` (HANDOFF §7) | — |
| `POST /telegram/webhook` | grammY/`cloudflare-mod` webhook | `X-Telegram-Bot-Api-Secret-Token` == `TELEGRAM_SECRET` |
| `POST /runner/callback` | Runner stage results, screenshots manifest, fix result | HMAC (`WORKER_HMAC_SECRET`) over body |
| `POST /github/webhook` | `push` / `pull_request` / `repository` → watchlist + PR Guardrail | GitHub App webhook secret |
| `GET /auth/github` | GitHub App install/authorize landing (see D1 in §9) | signed `state` = telegram_id |
| scheduled (Cron) | Daily watchlist scans, vault-expiry sweep, stuck-scan timeout | — |

### Telegram commands (PRD §3.6 / README — implement in this order)
`/start` → `/help` → `/repos` → `/scan <repo> [branch]` → `/scan <url>` → `/watch` → `/unwatch` → `/watchlist` → `/quiet` → `/auth` → `/vault` → `/mocks` → `/rules` → `/status` → `/history` → `/cancel`

Buttons/callbacks: `[Scan] [Watch]`, pre-flight `[Enter Test Credentials] [Auto-Create Dummy Account] [Mock Mode]`, fix `[One-Tap Fix (All)] [Fix #n Only] [Fix with Custom Note] [Ignore]`, PR `[Approve & Merge PR] [View Diff] [Close PR]`.

---

## 6. Runner pipeline (in `sentinel-runner`, triggered by `workflow_dispatch`)

Correlation: Worker generates `correlation_id`, stores it in KV, passes it as a dispatch input (not a secret). Every stage reports back to `/runner/callback` final + intermediate stage events so the progress card can edit in place (`[1/4]…[4/4]`, PRD Journey B).

1. **Recon (5-second, PRD §3.2)** — classify target: Web (Next/React/Vue/Svelte/Astro/Django/Rails/static), CLI (`bin`, entrypoints, `--help`/README), API (Express/FastAPI/Nest/Fiber, OpenAPI/routes), Monorepo/Hybrid (`/apps/*` + `/packages/*` → per-app suites).
2. **Diff-aware scoping (PRD §3.7)** — `git diff` first; docs-only → skip browser sandbox; `payments/**` → focus payment flows. Decide scope before spinning services.
3. **Pre-flight inspector (PRD §3.3)** — scan `.env.example`, config, login routes. If creds needed and none in vault/env → callback `needs_creds` → Worker pauses scan, prompts user; resume on credential submission / dummy-account / mock-mode choice.
4. **Environment + mocking (PRD §3.4)** — services (e.g. Postgres), MSW/Prism 5/custom stubs from OpenAPI/TS types/`.env` endpoints; happy-path + chaos (500/timeout/malformed). Never real prod APIs.
5. **Test + evidence (PRD §3.5)** — Playwright Chromium desktop+mobile for web; PTY + ANSI→PNG for CLI; schemathesis/endpoint checks for APIs. Upload screenshots/logs/report JSON as artifacts (`upload-artifact@v4`).
6. **Fix loop (only after user tap, PRD Journey C)** — branch `sentinel/fix-<id>`, apply patch, re-run same tests, self-correct up to **3×**, then open PR with Before/After screenshots. See open decision D3 — fix engine is unspecified in specs.
7. **`/scan <url>` variant** — same evidence stages minus clone/env: Playwright against the live URL (staging/preview). No PR possible; report + fix buttons degrade to advice-only (confirm in Phase 3).

Budgets: scan < 15 min typical (G1), issue→PR < 20 min (§4 metrics). Enforce with workflow timeouts + Worker-side stuck-scan sweep via Cron.

---

## 7. Phased implementation

Commit budget: **< 25 commits for initial release** (README), Conventional Commits, batched by logical change. Phases below map roughly 1–3 commits each.

### Phase 0 — Repo hygiene & scaffolding *(build agent)*
- [x] This plan + move `PRD.md`/`HANDOFF.md` into `spec/`; fix references in `README.md`.
- [ ] Scaffold Worker: `package.json` (Hono, grammY + `cloudflare-mod`, wrangler), TS config, `src/index.ts` with `/healthz`.
- [ ] `vitest` setup + one smoke test (`/healthz`).
- **Acceptance:** `npx wrangler dev` serves `/healthz` → `ok` locally (HANDOFF §7 check, local leg).

### Phase 1 — Persistence & vault *(build agent writes code; infra owner provisions)*
- [ ] D1 migrations for §4 schema + indexes (additive-only).
- [ ] D1 query layer (`src/db/`).
- [ ] Vault: AES-GCM encrypt/decrypt (key from Worker secret, never KV), 30-day TTL, `/vault` view/update/wipe.
- **Acceptance:** vault crypto round-trip test; credential message delete attempted immediately + sweep job enforces < 48 h (see D4); `wrangler d1 migrations apply` clean.

### Phase 2 — Telegram onboarding & GitHub connection *(Journeys A–B)*
- [ ] Webhook secret verification; `/start` (OAuth/install link), `/help`.
- [ ] GitHub App JWT → installation token, KV-cached; `/repos` paginated with Scan/Watch buttons.
- [ ] `/scan <repo> [branch]` → correlation record + progress card (stages stubbed until Phase 3 runner responds).
- **Acceptance:** `/start` → install → `/repos` lists real repos (HANDOFF §7 `/start` check).

### Phase 3 — Runner: recon + evidence for web/CLI/API *(Journey B, PRD §3.2/3.5)*
- [ ] `sentinel-runner` workflow skeleton: `workflow_dispatch(correlation_id, repo, sha/branch)`, HMAC callbacks per stage, artifact upload.
- [ ] Recon classifier + diff-aware scoping; dev-server/service bring-up per stack.
- [ ] Playwright (web, desktop+mobile), PTY screenshots (CLI), schemathesis (API).
- [ ] Worker: fetch artifacts via GitHub API → Telegram media group; structured audit report (Clean vs Issues, PRD Journey B.4–5).
- [ ] Pre-flight inspector + credential prompt + resume (PRD §3.3); mock server happy/chaos paths (§3.4).
- [ ] `/scan <url>` mode; `/cancel` via Actions cancel API; `/status`, `/history`.
- **Acceptance:** `/scan my-shop main` → 4-stage card → photo album → report, < 15 min (G1); `act` runs recon+screenshots locally.

### Phase 4 — Autopilot: watchlist, PR Guardrail, quiet mode *(Journeys D–E)*
- [ ] `/watch` (push/PR/daily), `/unwatch`, `/watchlist`, `/quiet on|off` (default ON).
- [ ] GitHub webhook handler + Cron daily scans; quiet gating (notify only on issue/regression).
- [ ] PR Guardrail: incoming PR → auto-scan → Telegram review with Merge/Request Changes.
- **Acceptance:** push to watched repo with a break → exactly one Telegram alert; clean push → silence (G5, §4 metric).

### Phase 5 — One-Tap Fix & PR loop *(Journey C — gated on D3)*
- [ ] Fix callback actions (All / #n / custom note); branch `sentinel/fix-<id>` in runner.
- [ ] Re-test loop ≤ 3 iterations; stop if unchanged failures; open PR with Before/After screenshots.
- [ ] PR buttons: Approve & Merge / View Diff / Close (merge semantics per D2).
- [ ] Voice-note instructions → Workers AI Whisper (`@cf/openai/whisper`) → fix prompt (Journey F).
- **Acceptance:** tap Fix on seeded bug → green re-test → PR opened < 20 min from detection (G3); false-positive PR rate tracked toward < 5%.

### Phase 6 — Hardening & release
- [ ] `/rules`, `/mocks` full config surface; monorepo/hybrid suites.
- [ ] Rate/timeout guards, stuck-run sweep, per-user scan queue (`/status`).
- [ ] Docs: README layout/commands updated, HANDOFF cross-checked against shipped config.
- [ ] Release pass: HANDOFF §6–7 deploy + verify checklist executed end-to-end by infra owner.

### Infra track (parallel, infra owner — HANDOFF §2–6)
`wrangler.jsonc` → D1 create + migrations → KV `VAULT` → secrets (`BOT_TOKEN`, `TELEGRAM_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_PEM`, `WORKER_HMAC_SECRET`) → GitHub App (perms: contents R, PR R/W, checks W, actions W; events push/PR/repository) → `sentinel-runner` + `sentinel-e2e` env → `wrangler deploy` → Telegram `setWebhook`. Rollback per HANDOFF §8.

---

## 8. Testing strategy (from README + HANDOFF §9)

| Layer | Tool | Covers |
|---|---|---|
| Worker routes, vault crypto, HMAC verify | vitest (`npm test`) | webhook secret check, AES-GCM round-trip, callback HMAC reject/accept, correlation lookup |
| Runner workflows | `act` | recon classification fixtures, screenshot capture, mock chaos cases |
| E2E (deployed) | Manual checklist | HANDOFF §7: `/healthz`, webhook info, D1 `SELECT 1`, Telegram `/start` |

---

## 9. Open decisions & spec gaps (resolve before the phase that needs them)

| # | Decision | Why it matters | Needed by |
|---|---|---|---|
| D1 | **GitHub auth flow:** PRD says "authorize via Cloudflare OAuth" (Journey A) but HANDOFF specifies a **GitHub App install**. These differ: App-install gives `installation_id` + tokens scoped to installed repos (sufficient for `/repos`, scans, PRs) and avoids storing user OAuth tokens. **Recommendation: GitHub App install flow only.** | Phase 2 auth design; secret inventory | Phase 2 |
| D2 | **Approve & Merge:** PRD non-goals say "no auto-merge" (G/§5) yet Journey C.5–6 has Sentinel merging after a tap. **Recommendation: tap = explicit user approval, then merge via API; never merge untapped.** Confirm this reading. | Phase 5 merge code + GitHub App perms | Phase 5 |
| D3 | **Fix engine unspecified:** specs say "AI/coding agent" applies patches (Journey C, F) but no model/tool is named. Pick: Workers AI text model vs. external agent in runner. Define the `FixEngine` interface (input: report + note → patch) so the runner stays swappable. | Phase 5 entirely; cost/latency | Phase 5 (decide by Phase 3) |
| D4 | **Credential deletion timing:** PRD §3.3 says "immediately deleted", G6/§4 say < 48 h. **Recommendation: attempt `deleteMessage` on receipt; Cron sweep guarantees < 48 h.** | Vault/message handling | Phase 1 |
| D5 | **Artifact transfer:** screenshots reach Telegram via Worker fetching Actions artifacts with the installation token (no Bot token in runner). Confirm artifact size/retention limits vs. Telegram photo limits; downscale/compress if needed. | Phase 3 evidence path | Phase 3 |
| D6 | **`/scan <url>` fixes:** no repo → no PR. Buttons should offer report-only actions. Confirm UX. | Phase 3 | Phase 3 |
| D7 | **`cloudflare-mod` + grammY versions** and Queues vs. Cron-only scheduling are named in README without versions/semantics. Pin versions in Phase 0; prefer Cron + D1 status polling for v1 unless queue depth demands Queues. | Scaffold reproducibility | Phase 0 |

---

## 10. Risks

- **Runner cold-start + service bring-up** blows the 15-min budget on monorepos → diff-aware scoping (Phase 3) and per-stack fixtures are the mitigation; measure against §4 metrics.
- **Fix-loop false positives** (> 5% target) → evidence-first gating (G2) + ≤3 iterations with failure-diff check before opening a PR (Phase 5).
- **Credential leakage** via logs/artifacts → vault-only storage, secrets only in `sentinel-e2e` env, redaction pass on runner logs before callback (Phases 1/3).
- **GitHub App token scope** — installation token can only act on installed repos; `/scan` of an uninstalled repo must surface a friendly install prompt, not a 404 (Phase 2).

---

## 11. Definition of done (v1)

All Phase 0–6 acceptance criteria pass; PRD goals G1–G6 demonstrable end-to-end on one web, one CLI, and one API fixture repo; HANDOFF §7 verify checklist green on the deployed Worker; total commits < 25.
