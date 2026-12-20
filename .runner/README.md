# Sentinel Runner Repo setup

This folder is copied into the central private **`sentinel-runner`** repo
(infra owner, per `spec/HANDOFF.md` §5):

```
sentinel-runner/
  .github/workflows/sentinel.yml   <- .runner/sentinel.yml
  scripts/recon.mjs                <- .runner/scripts/recon.mjs
  scripts/mock-server.mjs          <- .runner/scripts/mock-server.mjs
  scripts/report.mjs               <- .runner/scripts/report.mjs
```

Environment **`sentinel-e2e`** secrets in `sentinel-runner`:

| Secret | Purpose |
|---|---|
| `SENTINEL_CALLBACK_URL` | `https://<worker>.workers.dev` |
| `WORKER_HMAC_SECRET` | same value as the Worker's secret (callback HMAC) |
| `TARGET_REPO_TOKEN` | Token/app installation able to read target repos (checkout). **Never** passed via dispatch inputs. |
| _(app test credentials)_ | Stripe test keys etc. for e2e tests run by the workflow. |

The Worker triggers this workflow with `workflow_dispatch`
(`correlation_id`, repo, branch, sha, mode — identifiers only, no secrets).
Results return via the HMAC-signed callback + uploaded artifacts.
