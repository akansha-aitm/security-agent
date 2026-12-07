# Scan on push

A push to any repository starts a **scan** run of the agent within a minute or two, instead of waiting for
the nightly run.

```
push to a repo ──webhook──▶ push receiver (Vercel function, push-receiver/)
                              │ checks GitHub's signature, keeps push events on branches in scope
                              ▼
                 POST /repos/<agent>/dispatches  {"event_type": "scan-on-push"}
                              ▼
                 security-scan workflow, mode "scan": every branch changed since the last run
```

The dispatch names no repository on purpose. The workflow keeps only one waiting run (the saved state
must not be written twice at once), so during a burst of pushes some runs are dropped; the next scan run
still picks up every changed branch. The nightly full run stays as a safety net.

The receiver never reads the pushed code and never logs the payload. Its only power is to start the
agent's workflow.

---

## Part 1: test on a personal account

Uses a **repository webhook** on the sample repo and a **fine-grained token** to start the workflow,
so no GitHub App is needed for the test.

### 1. Merge the workflow change

`repository_dispatch` only runs workflows from the default branch: merge the pull request into `main`
of `<you>/security-agent` first.

### 2. Make the sample repo's branches match the scope

The agent and the receiver only look at `dev/` branches by default. If the sample repo still has
`feature/...` branches, rename them (see [TESTING.md](TESTING.md#1-generate-the-sample-project)), or set
both `SCAN_BRANCH_PREFIXES` below to `*`.

### 3. Create the token that starts the workflow

github.com > Settings > Developer settings > Fine-grained tokens > Generate new token:
- Repository access: **only** `<you>/security-agent`
- Permissions: **Contents: Read and write** (needed for `repository_dispatch`), nothing else
- Expiration: 7 days (it is only for the test)

### 4. Generate the webhook secret

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Keep it for steps 5 and 6.

### 5. Deploy the receiver on Vercel

Vercel > Add New > Project > import `<you>/security-agent`:
- **Root Directory: `push-receiver`**, Framework preset: **Other**, no build command
- Environment variables (Production):

| Name | Value |
|---|---|
| `WEBHOOK_SECRET` | the secret from step 4 (type Secret) |
| `AGENT_REPO` | `<you>/security-agent` |
| `SCAN_BRANCH_PREFIXES` | same value as the agent's variable (empty = every branch, `dev/` = default scope) |
| `DISPATCH_TOKEN` | the token from step 3 (type Secret) |

Deploy. The webhook URL is `https://<project>.vercel.app/api/github-webhook`.
Check that this production URL is reachable without a Vercel login (Deployment Protection "Standard"
protects previews only): GitHub cannot log in. Opening it in a browser must answer `method not allowed`.

### 6. Add the webhook on the sample repo

`<you>/security-agent-sample-app` > Settings > Webhooks > Add webhook:
- Payload URL: the URL from step 5
- Content type: **application/json** (the signature is checked on the raw JSON body)
- Secret: the secret from step 4
- Events: **Just the push event**

GitHub sends a ping right away: Recent Deliveries must show **200** (`skipped: ping`).

### 7. Turn on push runs in the agent

`<you>/security-agent` > Settings > Secrets and variables > Actions > **Variables tab > Repository
variables** (not the environment): `ENABLE_PUSH_SCAN` = `true`.

It must be a repository variable: the job's `if:` is evaluated before the job enters the
`security-scan` environment, so environment variables are not visible there. The same applies to
`ENABLE_SCHEDULE`.

Keep `REDIRECT_EMAILS_TO` = your address and `SEND_EMAILS` = `true` in the environment.

### 8. Test

| Test | Expected |
|---|---|
| Push a planted issue to a `dev/` branch of the sample repo (e.g. `NEXT_PUBLIC_STRIPE_SECRET` in a file) | Delivery **202** `scan started`; Actions shows a run triggered by `repository_dispatch`; an email reaches you with the new issue |
| Push to `main` (out of scope with `dev/`) | Delivery **200** `skipped: branch out of scope`; no run |
| Delete the `dev/` branch on GitHub | Delivery **202**; the run closes that branch's issues (listed as fixed in the next digest) |
| Change the webhook secret on GitHub only, then Redeliver | Delivery **401** `bad signature`; no run. Put the secret back afterwards |
| `curl -X POST <url> -d '{}'` without a signature | **401** |

Vercel > project > Logs shows one line per delivery (`scan started` / `skipped (...)`), never the payload.

### 9. Clean up after the test

Delete the repository webhook and revoke the token from step 3. They are replaced in Part 2.

---

## Part 2: the organisation

1. **Receiver hosting**: deploy `push-receiver` in the company's Vercel team (Root Directory
   `push-receiver`), with `AGENT_REPO` = `AI-To-Market-Group/security-agent`, `SCAN_BRANCH_PREFIXES` =
   the same value as the agent's, and a **new** `WEBHOOK_SECRET`.
2. **Dispatch App** (replaces the personal token): Organisation settings > Developer settings > GitHub
   Apps > New:
   - Webhook: **off**. Repository permissions: **Contents: Read and write**, nothing else.
   - Install it on **only the `security-agent` repository**.
   - In Vercel: `DISPATCH_APP_CLIENT_ID` = its Client ID, `DISPATCH_APP_PRIVATE_KEY` = its private key
     (paste the PEM; `\n` escapes are accepted). Do not set `DISPATCH_TOKEN`.
   - Each token the receiver gets is limited to the agent's repository and lasts one hour.
   - Keep it separate from the scanning App: the scanning App can read every repository and must stay
     read-only.
3. **Push webhook on the scanning App** (one webhook for every repository, no file in each repo):
   the scanning App's settings > Webhook: **Active**, URL = the receiver, Secret = the new
   `WEBHOOK_SECRET`; Permissions & events > Subscribe to events: **Push** (Contents: read already allows it).
   GitHub may ask the organisation owner to accept the change.
4. **Agent repo**: repository variable `ENABLE_PUSH_SCAN` = `true`.
5. **Check**: push to a `dev/` branch of a test repo in the organisation, then the App's
   Advanced > Recent deliveries shows **202**, and Actions shows a `repository_dispatch` run.

To turn scan on push off at any time: `ENABLE_PUSH_SCAN` = `false` (deliveries still answer 202, the
runs are skipped), or deactivate the App's webhook.
