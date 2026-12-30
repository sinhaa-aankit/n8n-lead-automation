# Apps Script version: Sheet → Slack

For teams that collect leads in a Google Sheet (from Google Forms, a website form, Zapier or by
hand) and do not run n8n. It does the same as the n8n workflow's alert step: every lead with a
budget at or above the threshold produces one Slack message.

## Install

1. Open the sheet → **Extensions → Apps Script**.
2. Replace `Code.gs` with [Code.gs](Code.gs). In **Project Settings**, tick "Show appsscript.json"
   and replace it with [appsscript.json](appsscript.json) (it limits the script to the current
   spreadsheet, outgoing requests and triggers).
3. **Project Settings → Script properties**:

   | Property               | Value                                                     |
   | ---------------------- | --------------------------------------------------------- |
   | `SLACK_WEBHOOK_URL`    | Your Slack incoming-webhook URL (keep it out of the code) |
   | `HIGH_VALUE_THRESHOLD` | Optional, default `10000`                                 |
   | `SHEET_NAME`           | Optional, default `Leads`                                 |

4. Select `setup` and click **Run** once. It adds a `slack_alerted_at` column and a trigger that
   runs every 5 minutes.

The sheet needs a header row with at least `email` and `budget`; `name`, `company` and `source`
are used when present. Budgets like `12000`, `$12,000` and `12k` are understood.

## How it avoids duplicate alerts

- A row is alerted only while its `slack_alerted_at` cell is empty, and the timestamp is written
  right after Slack accepts the message.
- A script lock stops two runs from overlapping.
- If Slack answers with an error, the row stays unmarked and the next run tries again.

## Differences from the n8n version

| n8n workflow                                       | Apps Script                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------- |
| Reacts within a second of the form submission      | Checks every 5 minutes (or on form submit)                        |
| Dedupes leads by email before they reach the sheet | Alerts per row; dedupe happens upstream                           |
| Retries, error branch, failure alerts              | Retries on the next run; errors in the Apps Script executions log |
| Needs a server running n8n                         | Runs inside Google, free                                          |
