# AAO IPR Bot — GitHub App setup

The IPR signature workflow exists in two forms:

- **Local**: `adcontextprotocol/adcp` writes to `signatures/ipr-signatures.json` on its own `ipr-ledger` branch.
- **Cross-repo**: every other AAO repository (`adcp-client`, `adcp-client-python`, `adcp-go`, `adcp-sdk-java`) writes signatures back to that same branch in adcp.

Both write with a GitHub App installation token. Checking a signature only reads the public ledger and uses the default `GITHUB_TOKEN`.

This document describes how the App is configured and what to do when it needs to be rotated, replaced, or scoped.

## App configuration

| Field | Value |
|---|---|
| Name | `AAO IPR Bot` |
| Owner | `adcontextprotocol` (organization) |
| Homepage URL | `https://agenticadvertising.org/governance/ipr` |
| Webhooks | Disabled |
| Identifying / authorizing users | All defaults; no user OAuth flow |

### Repository permissions

| Permission | Level | Why |
|---|---|---|
| Contents | Read & write | Read for checkout, write to commit signature updates to adcp |
| Pull requests | Write | Post the request/confirmation comments |
| Commit statuses | Write | Set the `IPR Policy / Signature` check |
| Metadata | Read | Mandatory; always granted |

No organization permissions are needed.

### Installation scope

Install on these repos only:

- `adcontextprotocol/adcp`
- `adcontextprotocol/adcp-client`
- `adcontextprotocol/adcp-client-python`
- `adcontextprotocol/adcp-go`

`adcontextprotocol/creative-agent` is **archived** and read-only — no PR workflow is needed there since the repo can't accept contributions. If it ever gets unarchived, add the workflow at that point.

`prebid/salesagent` lives in a different organization. If we want it covered, install a separate App in the `prebid` org or add the repo to a future cross-org strategy.

## Secrets

`adcp`, `adcp-client`, `adcp-client-python`, `adcp-go` and `adcp-sdk-java` each have an environment named `ipr-ledger` that allows `main` only. (It shares its name with the ledger branch in adcp. The workflows run from `main`, so that is the branch the environment allows.) The environment holds the App's private key. The App ID is an organization secret shared with the same repos.

| Secret | Where | Source |
|---|---|---|
| `IPR_APP_ID` | Organization secret | App ID shown on the App's settings page (numeric) |
| `IPR_APP_PRIVATE_KEY` | `ipr-ledger` environment in each repo | Full contents of the `.pem` file generated when creating the App |

The `.pem` file should not be checked into any repo. After generation, load its full contents (including the BEGIN/END lines) into each repo's environment and delete the local copy:

```bash
gh secret set IPR_APP_PRIVATE_KEY --env ipr-ledger --repo adcontextprotocol/<repo> < key.pem
```

## How the workflows use the App

### `adcp` — local flow

`.github/workflows/ipr-agreement.yml` runs in adcp on PR + comment events. It checks out `main` for the scripts and the `ipr-ledger` branch for the signatures, then runs `scripts/ipr/check-and-record.mjs`. It has two jobs:

- `check` (`pull_request_target`) reads the ledger and posts the `IPR Policy / Signature` status with the default `GITHUB_TOKEN`. It never writes, so it uses a per-PR concurrency group that cancels superseded checks. PRs never wait behind each other.
- `record` (comments containing the sign phrase) records new signatures and pushes them to `ipr-ledger` with an AAO IPR Bot installation token. It uses the `ipr-ledger` environment and keeps the repo-wide `adcp-ipr-signature-write` group.

A push that races a signature is resolved in the script. The check re-reads the ledger branch after posting `pending`, and the write re-marks the PR's latest head after its push. Whichever finishes last, the head ends up `success`. A failed re-read leaves the status `pending` (fail closed).

### Downstream — cross-repo flow

Each downstream repo has a tiny caller workflow (~15 lines) that invokes the reusable workflow at `adcontextprotocol/adcp/.github/workflows/ipr-check-callable.yml@main`. The callable:

1. In the `record` job only, mints an installation token via `actions/create-github-app-token` scoped to `adcontextprotocol/adcp`. The job's `ipr-ledger` environment is the calling repo's own. The caller must still pass both secrets by name.
2. Checks out `adcontextprotocol/adcp@main` into `.ipr-code/` for the scripts, and the `ipr-ledger` branch into `.ipr-ledger/` for the signatures. The `record` job uses the installation token for the ledger.
3. Runs `scripts/ipr/check-and-record.mjs` with `LEDGER_DIR=.ipr-ledger`. The script reads/writes signatures there; `git push` from inside the directory uses the installation token configured by the checkout step.
4. API calls back to the event repo (comments, status check) use the caller repo's default `GITHUB_TOKEN` — no cross-repo write required for those.

The callable uses the same `check` / `record` split as adcp's own workflow. Per-repo concurrency groups (`adcp-ipr-signature-write` in each repo, on the `record` job only) serialize signature writes within each repo. GitHub Actions concurrency is scoped per-repo, so the script handles the cross-repo race. When a push fails because the ledger branch moved, the script resets to the new ledger and applies the signature again, skipping the write if that author is already recorded. It retries up to 5 times with exponential backoff. It does not rebase, because two signatures appended at the same time edit the same lines of the JSON file and would conflict.

## Rotation

To rotate the private key without downtime:

1. Generate a new private key on the App's settings page (this leaves the old key valid until you delete it).
2. Update `IPR_APP_PRIVATE_KEY` in the `ipr-ledger` environment of each of these repos with the new `.pem` contents.
3. On a PR, have someone who has already signed post the sign phrase again. The `record` job mints a token and finds the existing signature, so it proves the key without writing. Do this in each of them.
4. Delete the old key from the App's settings page.

The App ID does not change during rotation.

## Revocation

If the App is compromised:

1. Delete the private key on the App's settings page (immediate revocation of any minted tokens within an hour).
2. Uninstall the App from all repositories (Settings → Integrations → Installed GitHub Apps → AAO IPR Bot → Configure → Uninstall).
3. Delete `IPR_APP_PRIVATE_KEY` from every `ipr-ledger` environment, and the `IPR_APP_ID` organization secret.
4. Investigate the audit log in the App's settings page for unexpected token use.

The signatures committed historically remain valid; only the future signing path is affected.

## Adoption checklist for a new downstream repo

1. Confirm the repo is in the App's installation scope (org settings → Installed GitHub Apps → AAO IPR Bot → Configure).
2. Create an environment named `ipr-ledger` in the new repo, allow `main` only, and load `IPR_APP_PRIVATE_KEY` into it. Do this before step 3, because GitHub creates a missing environment without any rules. Then give the repo access to the `IPR_APP_ID` organization secret (org settings → Secrets and variables → Actions → click the secret → "Repository access").
3. Add this caller workflow at `.github/workflows/ipr-agreement.yml` in the new repo:

   ```yaml
   name: IPR Agreement
   on:
     issue_comment:
       types: [created]
     pull_request_target:
       types: [opened, synchronize, reopened]
   permissions:
     pull-requests: write
     statuses: write
   jobs:
     check:
       uses: adcontextprotocol/adcp/.github/workflows/ipr-check-callable.yml@main
       secrets:
         IPR_APP_ID: ${{ secrets.IPR_APP_ID }}
         IPR_APP_PRIVATE_KEY: ${{ secrets.IPR_APP_PRIVATE_KEY }}
   ```

4. Open a test PR from a fresh fork or unsigned account to verify the full path: comment fires, signature lands in `adcp@ipr-ledger:signatures/ipr-signatures.json`, status check goes green.

## Verifying branch protection

When `IPR Policy / Signature` is added as a required status check on a repo's `main` ruleset, run this smoke test:

1. Open any tiny PR (e.g. a whitespace nudge in a doc).
2. Confirm `IPR Policy / Signature` posts on the PR's commit.
3. Try to merge without an approving review — GitHub should block with "Required check is missing" or "Required reviews not met".
4. On adcp, confirm the next signature event still pushes a `chore(ipr):` commit to the `ipr-ledger` branch. If those pushes start failing, check that the ruleset on `ipr-ledger` lets the **AAO IPR Bot** push. The bot needs no exception on `main`.
