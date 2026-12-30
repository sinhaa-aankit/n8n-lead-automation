# n8n lead automation

[![CI](https://github.com/sinhaa-aankit/n8n-lead-automation/actions/workflows/ci.yml/badge.svg)](https://github.com/sinhaa-aankit/n8n-lead-automation/actions/workflows/ci.yml)
![n8n 2.50.22](https://img.shields.io/badge/n8n-2.50.22-EA4B71)
![Node 22](https://img.shields.io/badge/node-%E2%89%A522.13-339933)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

A self-hosted n8n workflow that takes leads from a website form, checks them, removes
duplicates, and sends each one where it needs to go: a Google Sheet, a CRM, and Slack when the
lead is worth a fast reply. Nobody has to copy anything by hand. If a step fails, the workflow
retries it, logs the failure, alerts the team and tells the form to send the lead again.

The repo contains:

- the n8n workflow, exported as JSON with no credentials inside
- a small mock CRM (Node.js, Express and SQLite) for the workflow to call
- a script that sends 20 sample leads (good, duplicate and bad) and checks the answer to each
- a Google Apps Script version of the Sheet → Slack step, for teams that don't run n8n
- tests, and a CI job that runs the whole thing in a real n8n container

## The business problem

Leads arrive through a website form. In many small teams, someone reads each one, pastes it into
a spreadsheet, creates or updates the contact in the CRM, and pings sales in Slack when the
budget is large. That causes four problems:

- **Slow replies.** Good leads wait until someone gets to the inbox.
- **Duplicates.** The same person fills in the form twice, or types their email in a different
  case, and ends up in the sheet and the CRM twice.
- **Bad data.** Missing emails, typos, budgets typed as "lots" and bot submissions get copied in.
- **Silent failures.** When a copy-paste step is skipped, nobody notices.

This workflow handles every lead in about a second, with the same rules every time.

## How it works

```mermaid
flowchart LR
    form([Website form]) -->|POST + x-lead-token| hook[Lead webhook]
    hook --> tok{Token valid?}
    tok -- no --> r401[[401 unauthorized]]
    tok -- yes --> val[Validate & normalize]
    val --> ok{Valid lead?}
    ok -- no --> r422[[422 + field errors]]
    ok -- yes --> crm[CRM: upsert contact<br/>dedupe by email]
    crm --> new{New or unfinished?}
    new -- "no: already handled" --> dup[[200 duplicate]]
    new -- yes --> sheet[Google Sheets:<br/>append or update by email]
    sheet --> hv{Budget ≥ threshold?}
    hv -- yes --> slack[Slack: high-value alert]
    hv -- no --> synced[CRM: mark synced]
    slack --> synced
    synced --> r200[[200 accepted]]

    crm -. "failed after 3 tries" .-> log
    sheet -. "failed after 3 tries" .-> log
    slack -. "failed after 3 tries" .-> log
    synced -. "failed after 3 tries" .-> log
    log[Log failure to CRM] --> alert[Slack: failure alert] --> r502[[502 retryable]]

    classDef fail fill:#fde2e1,stroke:#d33;
    class log,alert,r502 fail;
```

Each step in more detail:

1. **Webhook and token.** The form posts JSON to `/webhook/lead` with a shared secret in the
   `x-lead-token` header. A wrong or missing token gets `401`.
2. **Validate and normalize** (a Code node, source in
   [workflows/code/validate-lead.js](workflows/code/validate-lead.js)):
   - The email is required, trimmed, lower-cased and format-checked.
   - The name is required. It is built from `firstName` and `lastName` when `name` is missing.
   - The phone must have 7–15 digits and is stored as digits with a `+` prefix.
   - The budget can be written as `12000`, `"$12,000"`, `"12k"` or `"1.5m"`.
   - A hidden `website` field (honeypot) catches bots.
   - Control characters are removed and lengths are capped.
   - A bad lead gets `422` with one error per field.
3. **CRM upsert, which is also the dedupe step.** The CRM stores contacts with a unique,
   case-insensitive email. It answers with the contact and a `claimed` flag:
   - `claimed: true` means this request should do the rest of the steps. That is the case for a
     new contact, or for an earlier submission whose steps never finished.
   - `claimed: false` means the lead was already handled. Empty fields in a repeat submission
     never erase stored data, and new details (a phone number, say) are merged in.
   - Two identical leads sent at the same moment produce one claim, because the upsert runs in
     a single SQLite transaction.
4. **Google Sheets: append or update**, matched on the `email` column, so even a replayed lead
   can't create a second row.
5. **Slack alert** for leads with a budget at or above `HIGH_VALUE_THRESHOLD` (default
   10 000).
6. **Mark synced** in the CRM, then answer `200 {"status":"accepted"}`.

**Why the CRM comes before the sheet.** The brief lists the sheet first. I put the CRM upsert
first because it is the only step that can dedupe atomically. A Google Sheet can't lock a row,
so two copies of a lead that arrive together could both pass a "does this email exist?" check.
The CRM decides once, and the sheet step is also keyed on email as a second safety net.

### Failures and retries

- Every external call (CRM, Sheets, Slack) retries 3 times, 2 seconds apart.
- If the last try fails, the error output goes to **Log failure to CRM** → **Slack: failure
  alert** → `502 {"retryable": true}`. The sender retries with backoff, as
  [scripts/send-sample-leads.mjs](scripts/send-sample-leads.mjs) does.
- A retry can finish the half-done lead: once the earlier claim is older than
  `SYNC_CLAIM_TTL_MS`, the CRM hands the lead to the retry. A lead that was fully processed
  stays a duplicate.
- A second workflow, [workflows/error-handler.json](workflows/error-handler.json), is set as the
  main workflow's error workflow. It catches anything the branch above doesn't, such as a crash
  in a Code node, then logs it and alerts Slack.

## Repository layout

| Path                                                           | What it is                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [workflows/lead-intake.json](workflows/lead-intake.json)       | The main n8n workflow (import this)                                      |
| [workflows/error-handler.json](workflows/error-handler.json)   | The error workflow                                                       |
| [workflows/code/](workflows/code/)                             | JavaScript of the Code nodes, unit-tested                                |
| [scripts/build-workflows.mjs](scripts/build-workflows.mjs)     | Builds the workflow JSON from the code above (`npm run build:workflows`) |
| [crm/](crm/)                                                   | Mock CRM: Express 5, `node:sqlite`, zod; dashboard at `/dashboard`       |
| [samples/leads.json](samples/leads.json)                       | 20 sample leads, each with the outcome it should get                     |
| [scripts/send-sample-leads.mjs](scripts/send-sample-leads.mjs) | Sends the samples and checks every answer                                |
| [apps-script/](apps-script/)                                   | Google Apps Script version of Sheet → Slack                              |
| [docker-compose.yml](docker-compose.yml)                       | n8n 2.50.22 + the CRM                                                    |
| [scripts/e2e-check.mjs](scripts/e2e-check.mjs)                 | The end-to-end check CI runs against real n8n                            |

## Setup

You need Docker with Compose, and Node 22.13 or later to run the sample sender and the tests.

### 1. Configure

```bash
git clone https://github.com/sinhaa-aankit/n8n-lead-automation.git
cd n8n-lead-automation
cp .env.example .env
```

Fill in `.env`. Every value in `.env.example` is a placeholder:

| Variable               | What to put there                                                                 |
| ---------------------- | --------------------------------------------------------------------------------- |
| `N8N_ENCRYPTION_KEY`   | A long random string. n8n encrypts stored credentials with it                     |
| `LEAD_WEBHOOK_TOKEN`   | A random token. Your form sends it in `x-lead-token`                              |
| `CRM_API_KEY`          | A random key of 16 or more characters for the mock CRM                            |
| `SLACK_WEBHOOK_URL`    | Your Slack incoming-webhook URL (Slack app → Incoming Webhooks → Add New Webhook) |
| `GOOGLE_SHEET_ID`      | The id from the sheet URL: `docs.google.com/spreadsheets/d/<id>/edit`             |
| `HIGH_VALUE_THRESHOLD` | Budget that triggers a Slack alert (default `10000`)                              |

To make a random value: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

### 2. Prepare the Google Sheet

Create a sheet with a tab named **Leads** whose first row is exactly:

```
submitted_at | name | email | company | phone | budget | source | message | crm_id
```

### 3. Start n8n and the CRM, and import the workflows

```bash
docker compose up -d --build
docker compose --profile setup run --rm n8n-import
docker compose restart n8n
```

Open http://localhost:5678 and create the owner account. Both workflows are now in the
workflow list. They are inactive, because the Sheets credential is not attached yet.

If you prefer the UI, you can instead use **Workflows → Import from File** on each JSON file in
[workflows/](workflows/). Import `error-handler.json` first.

### 4. Attach the Google Sheets credential

1. Open **Lead intake: validate, dedupe, sheet, CRM, Slack**, then double-click **Google
   Sheets: append or update**.
2. Under **Credential to connect with**, choose **Create new credential**, then **Google Sheets
   OAuth2 API**. Enter your Google Cloud OAuth client id and secret (placeholders:
   `YOUR_CLIENT_ID.apps.googleusercontent.com` / `YOUR_CLIENT_SECRET`) and sign in.
   [n8n's Google credential guide](https://docs.n8n.io/integrations/builtin/credentials/google/)
   shows how to create the OAuth client.
3. Save the workflow. Under **Settings**, check that **Error workflow** is set to **Lead intake:
   error handler**.
4. Click **Publish** (or toggle **Active**) to turn on the production webhook.

The CRM URL, CRM key, Slack URL and sheet id come from the environment through `$env.*`
expressions, so the Google credential is the only thing you attach by hand.

### 5. Send the sample leads

```bash
npm install
LEAD_WEBHOOK_TOKEN=<your token> npm run send-leads
```

The script prints one line per lead and exits with code 1 if any lead got an outcome it didn't
expect. Then look at the results in three places:

- the sheet should have 9 rows
- Slack should have 4 high-value alerts
- the CRM dashboard at http://localhost:4000/dashboard shows the contacts and any logged
  errors. Your browser will ask for a login: leave the user name empty and use `CRM_API_KEY` as
  the password.

### Connect your real form

Point the form (or Webflow, WordPress, Typeform and the like, through their webhook settings) at
`https://<your-n8n-host>/webhook/lead`. Send JSON with a header `x-lead-token: <token>`. A
successful request returns `200 {"status":"accepted" | "duplicate"}`. For a `502`, send again
later. To use your real CRM, replace the three CRM HTTP nodes. Keep the "upsert by email and
return whether this request claimed it" contract, or put a small dedupe table in front.

## What the sample leads test

[samples/leads.json](samples/leads.json) has 20 leads. Each one says which outcome it should get.

| Outcome                 | Leads | Examples                                                                                                                                                                                         |
| ----------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| accepted                | 9     | a normal lead, a budget written as `12k` or `$8,500`, a mixed-case email, an international phone, a budget of zero                                                                               |
| duplicate               | 4     | the same email in a different case or with extra spaces, a repeat that adds a phone number (merged into the CRM, no second row or alert), and one of two identical leads sent at the same moment |
| rejected (422)          | 7     | missing email, invalid email, missing name, budget `"lots"`, honeypot filled in, phone too short, body that is an array                                                                          |
| high-value Slack alerts | 4     |                                                                                                                                                                                                  |

## Before and after

|                     | Manual                                                     | With this workflow                                                                                      |
| ------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Time per lead       | 3–5 minutes of copying between inbox, sheet, CRM and Slack | About a second, with no one involved                                                                    |
| Time to first alert | Whenever someone checks the inbox                          | Seconds, for every lead over the threshold                                                              |
| Duplicates          | Caught only if someone notices                             | Blocked by email, case-insensitive, including simultaneous submits                                      |
| Bad data and spam   | Copied in, cleaned up later                                | Rejected at the door with a reason per field                                                            |
| A step fails        | Nobody knows                                               | 3 retries, then logged and alerted in Slack; the sender is told to retry and the retry finishes the job |
| Audit trail         | None                                                       | n8n execution history, the CRM error log, and the sheet's `crm_id` column                               |

The manual times are typical estimates, not measured. The automated side is measured in CI; see
the results below.

## Tests and CI

```bash
npm test               # unit and integration tests (node:test)
npm run test:coverage
npm run lint && npm run format:check
npm run check:workflows   # fails if workflows/*.json is out of date with its source
```

The tests cover:

- **The CRM API:** auth, validation, merge rules, case-insensitive dedupe, claim expiry, 20
  concurrent identical upserts producing one claim, the error log, stats and dashboard escaping.
- **The sample sender:** all 20 samples against a stand-in webhook, retries on `502`, network
  errors and the outcome checks.
- **The Code-node JavaScript:** validation and error formatting. The validation code is also
  run as embedded in the exported JSON.
- **The exported workflows:** no credentials or hard-coded hosts, every node connected, every
  external call retrying into the error branch, and every path answering the caller.
- **The Apps Script:** run in a sandbox with fake Google services.

The **end-to-end job** starts n8n 2.50.22, the CRM and a mock sink in Docker, then imports and
publishes the workflow through the n8n CLI. It runs
[scripts/e2e-check.mjs](scripts/e2e-check.mjs):

- sends the 20 samples to the real production webhook
- checks the CRM, the sheet rows and the Slack messages
- makes the sheet fail and checks for the `502`, the 3 tries, the error-log entry and the
  failure alert
- lets the sheet recover and checks that the retried lead completes

CI has no Google or Slack account. In the CI copy of the workflow, only the Google Sheets node
is replaced by an HTTP call to the mock sink, with the same name, column expressions, retries
and error output. Slack's URL points at the same sink. Everything else is the exported workflow
running unchanged.

### Results

_Pending: the first CI run is waiting for a GitHub runner. This section will show the measured
numbers from the end-to-end job (timings, outcome counts and every check) once it has run.
Until then, the unit tests above run locally: 67 tests, all passing._

## Screenshots

_Pending: CI captures these with Playwright from the running stack, and they will be added here
after the first run:_

- **Workflow canvas**: the full lead intake workflow in the n8n editor, with the error branch
- **Executions list**: the 20 sample leads as successful executions
- **Error workflow**: Error Trigger → Format error → Log to CRM → Slack
- **CRM dashboard**: the 10 contacts, submission counts, synced status and the logged failure

## Apps Script version

For clients who keep leads in a Google Sheet without n8n, [apps-script/](apps-script/) has the
same Sheet → Slack step as a time-driven Google Apps Script. It reads the Slack URL from Script
Properties, uses a lock, and stamps each row after Slack accepts it, so a row is never alerted
twice and a failed post is retried on the next run. See
[apps-script/README.md](apps-script/README.md).

## Security notes

- No credentials, tokens or webhook URLs are in the repo. The workflow JSON reads them from
  n8n's environment. The Google credential lives encrypted in n8n's database. `.env` is
  git-ignored, and only `.env.example` with placeholders is committed. A test fails if the
  workflow JSON contains a Slack URL, a key pattern or any non-localhost host.
- The webhook requires a shared token. The CRM compares API keys in constant time and limits
  request bodies to 32 kB.
- Docker ports are bound to `127.0.0.1`. Put n8n behind HTTPS and set `N8N_SECURE_COOKIE=true`
  before exposing it.
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` lets expressions read the variables above. Only give
  people you trust edit access to this n8n instance, because editors can read those variables.

## License

[MIT](LICENSE) © 2026 Ankit Kumar Sinha
