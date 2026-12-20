# Sentinel — Deploy Handoff (for the infrastructure owner)

**Audience:** Your friend who deploys to Cloudflare and GitHub.  
**What you own:** `wrangler.jsonc`, D1 migrations, KV namespaces, secrets, GitHub App, Runner Repo.  
**What you do NOT touch:** `src/*`, `.github/workflows/*`, testing logic, fix logic.

---

## 1. What you are changing

You are turning on the infrastructure that the code in this repo expects. You are **not** writing application code.

| Item | You own it? | Detail |
|------|-------------|--------|
| Cloudflare Worker deploy | ✅ | `wrangler deploy` |
| D1 database + migrations | ✅ | `wrangler d1 migrations apply` |
| KV namespaces | ✅ | `VAULT`, run correlation map |
| Worker secrets | ✅ | `BOT_TOKEN`, `TELEGRAM_SECRET`, `GITHUB_APP_PEM`, `WORKER_HMAC_SECRET` |
| GitHub App | ✅ | Create, install on repos, note `APP_ID` + PEM |
| Runner Repo | ✅ | `sentinel-runner` + env `sentinel-e2e` secrets |
| Telegram webhook | ✅ | `setWebhook` with `secret_token` |

---

## 2. Environment variables

Set these as Cloudflare Worker secrets (`npx wrangler secret put <NAME>`):

| Secret | Purpose |
|--------|---------|
| `BOT_TOKEN` | Telegram Bot Token (from @BotFather) |
| `TELEGRAM_SECRET` | Webhook secret token (random string, validates `X-Telegram-Bot-Api-Secret-Token`) |
| `GITHUB_APP_ID` | GitHub App numeric ID |
| `GITHUB_APP_PEM` | GitHub App private key (PEM) |
| `WORKER_HMAC_SECRET` | Shared secret for Actions → Worker callback verification |
| `DB` | D1 database binding |
| `VAULT` | KV namespace binding for encrypted credentials |

---

## 3. D1 schema (run locally first, then deploy)

Apply migrations: `npx wrangler d1 migrations apply`

Minimum tables (see `spec/PRD.md` for full detail):

- `users(telegram_id UNIQUE, github_login, created_at)`
- `repos(owner, name UNIQUE, installation_id, default_branch)`
- `watchlist(user_id, repo_id, branch, mode, paths)`
- `scans(repo_id, sha, status, report_json, created_at)`
- `prs(repo_id, number, head_sha, base_sha, state)`
- `rules(repo_id, type, config_json, enabled)`
- `mocks(repo_id, name, body_json, expires_at)`

Indexes: `scans(repo_id, created_at)`, `watchlist(user_id)`.

---

## 4. GitHub App setup

1. Create a GitHub App (organization or user account).
2. Repository permissions:
   - `contents: read`
   - `pull_requests: read + write`
   - `checks: write`
   - `actions: write`
3. Subscribe to events: `push`, `pull_request`, `repository`.
4. Install the app on "All Repositories" or selected repos.
5. Note the `APP_ID` and generate a private key (PEM).
6. Add `GITHUB_APP_ID` and `GITHUB_APP_PEM` as Worker secrets.

---

## 5. Runner Repo setup

Create one private repo: `sentinel-runner`.

1. Add `.github/workflows/sentinel.yml` (provided by build agent).
2. Create a GitHub Environment named `sentinel-e2e`.
3. Add masked secrets to that environment for any test credentials the runner needs (Stripe test keys, etc.).
4. The Worker triggers it via `workflow_dispatch` with a `correlation_id`; secrets are **never** passed in dispatch inputs.

---

## 6. Deploy commands

```bash
# 1. Login
npx wrangler login

# 2. Create D1 database
npx wrangler d1 create sentinel

# 3. Apply migrations
npx wrangler d1 migrations apply sentinel

# 4. Create KV namespace (vault)
npx wrangler kv:namespace create VAULT

# 5. Set secrets
npx wrangler secret put BOT_TOKEN
npx wrangler secret put TELEGRAM_SECRET
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_PEM
npx wrangler secret put WORKER_HMAC_SECRET

# 6. Deploy
npx wrangler deploy

# 7. Set Telegram webhook
curl -X POST https://api.telegram.org/bot<BOT_TOKEN>/setWebhook \
  -d url="https://<worker>.workers.dev/telegram/webhook" \
  -d secret_token="<TELEGRAM_SECRET>" \
  -d allowed_updates='["message","callback_query"]' \
  -d drop_pending_updates=true
```

---

## 7. Verify deploy

| Check | Command / Action |
|-------|------------------|
| Worker health | `GET https://<worker>.workers.dev/healthz` → `ok` |
| Webhook info | `GET https://api.telegram.org/bot<TOKEN>/getWebhookInfo` → `url` matches, `pending_update_count: 0` |
| D1 reachable | `npx wrangler d1 execute sentinel --command="SELECT 1"` |
| Telegram `/start` | Send `/start` to the bot → receive OAuth link |

---

## 8. Rollback

If deploy breaks:

```bash
npx wrangler rollback <deploy_id>
# or redeploy previous known-good commit
git revert <bad-commit>
npx wrangler deploy
```

D1 migrations are additive only; do not drop tables in v1.

---

## 9. What build agent owns (do not edit)

- `src/*` — Worker routes, Telegram handlers, vault crypto
- `.github/workflows/*` — Runner jobs, recon, Playwright, CLI, API mocks
- `tests/*` — vitest and act tests
- `spec/PRD.md`, `README.md` — Product contract

If you find a bug in those files, report it to build agent; do not patch them directly.

---

## 10. Support

Contact build agent for: command behavior, test logic, screenshot formats, fix-loop issues.  
Contact infrastructure owner (you) for: deploy failures, missing secrets, webhook 401s, D1/KV provisioning.
