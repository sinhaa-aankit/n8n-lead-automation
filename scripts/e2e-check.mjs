// End-to-end check against the running Docker stack (n8n + mock CRM + mock sink), used in CI.
//   1. waits until n8n serves the production webhook
//   2. sends the 20 sample leads and checks every answer
//   3. checks what landed in the CRM, the sheet stand-in and Slack
//   4. makes the sheet fail and checks the error branch (502, CRM error log, Slack failure
//      alert), then lets the sheet recover and checks that a retry of the same lead completes
// Writes e2e-output/e2e-results.json and e2e-output/summary.md.
import { mkdirSync, writeFileSync } from 'node:fs';
import { formatTable, loadLeads, sendAll, sendLead, summarize } from './send-sample-leads.mjs';

const N8N = process.env.N8N_URL ?? 'http://localhost:5678';
const CRM = process.env.CRM_URL ?? 'http://localhost:4000';
const SINK = process.env.SINK_URL ?? 'http://localhost:4100';
const TOKEN = process.env.LEAD_WEBHOOK_TOKEN ?? '';
const API_KEY = process.env.CRM_API_KEY ?? '';
const CLAIM_TTL_MS = Number(process.env.SYNC_CLAIM_TTL_MS ?? 120_000);
const WEBHOOK = `${N8N}/webhook/lead`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getJson = async (url, init = {}) => {
  const res = await fetch(url, init);
  return res.json();
};
const crm = (path) => getJson(`${CRM}${path}`, { headers: { 'x-api-key': API_KEY } });
const sink = () => getJson(`${SINK}/__state`);
const control = (body) =>
  getJson(`${SINK}/__control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: String(detail ?? '') });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`);
};

async function waitForWebhook(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(WEBHOOK, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lead-token': 'wrong' },
        body: '{}',
      });
      if (res.status === 401) return;
      last = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
    } catch (err) {
      last = err.message;
    }
    await sleep(2000);
  }
  throw new Error(`webhook ${WEBHOOK} never became active (${last})`);
}

await waitForWebhook();
check('production webhook is active and rejects a wrong token with 401', true);

// ---- 1. the 20 sample leads ----
const leads = loadLeads('samples/leads.json');
const started = Date.now();
const results = await sendAll(leads, { url: WEBHOOK, token: TOKEN, delayMs: 100, backoffMs: 1000 });
const elapsedMs = Date.now() - started;
const summary = summarize(results);
console.log(formatTable(results));
check(
  'every sample lead gets its expected outcome',
  summary.failures.length === 0,
  summary.failures.join('; '),
);
check(
  'outcomes are 9 accepted, 4 duplicate, 7 rejected',
  summary.counts.accepted === 9 && summary.counts.duplicate === 4 && summary.counts.rejected === 7,
  JSON.stringify(summary.counts),
);
check('4 leads flagged high-value', summary.highValue === 4, summary.highValue);

// ---- 2. side effects ----
const stats = await crm('/api/stats');
check('CRM holds 9 unique contacts', stats.contacts === 9, JSON.stringify(stats));
check('all 9 contacts are marked synced', stats.synced === 9, stats.synced);
check(
  'CRM counted 4 duplicate submissions',
  stats.duplicateSubmissions === 4,
  stats.duplicateSubmissions,
);
check('no failures logged', stats.errors === 0, stats.errors);
let state = await sink();
check('sheet stand-in has 9 rows, one per email', state.rows.length === 9, state.rows.length);
check(
  'every row has the 9 sheet columns and a CRM id',
  state.rows.every((r) => r.crm_id && Object.keys(r).length === 9),
);
check('Slack got exactly 4 high-value alerts', state.slack.length === 4, state.slack.length);
const highValueAlerts = state.slack.map((m) => m.text);

// ---- 3. failure branch, then recovery on retry ----
const probe = {
  body: {
    name: 'Retry Probe',
    email: 'retry.probe@example.com',
    company: 'Probe Ltd',
    budget: 30000,
    source: 'e2e',
  },
};
await control({ failSheets: true });
const sheetCallsBefore = state.sheetCalls;
const failed = await sendLead(probe, { url: WEBHOOK, token: TOKEN, retries: 0 });
state = await sink();
check(
  'a sheet outage answers 502 with retryable: true',
  failed.status === 502 && failed.body?.retryable === true,
  `HTTP ${failed.status}`,
);
check(
  'n8n tried the sheet call 3 times',
  state.sheetCalls - sheetCallsBefore === 3,
  state.sheetCalls - sheetCallsBefore,
);
const { errors } = await crm('/api/errors');
const logged = errors.find((e) => e.leadEmail === probe.body.email);
check(
  'the failure is in the CRM error log with the failing step',
  logged && /Sheets/.test(logged.stage ?? ''),
  logged ? `${logged.stage}: ${logged.message}` : 'not found',
);
const failureAlert = state.slack.find((m) => /failed at/.test(m.text ?? ''));
check('Slack got a failure alert', failureAlert, failureAlert?.text ?? 'none');
const [halfDone] = (await crm(`/api/contacts?email=${encodeURIComponent(probe.body.email)}`))
  .contacts;
check('the half-processed lead is in the CRM, not yet synced', halfDone && !halfDone.syncedAt);

await control({ failSheets: false });
await sleep(CLAIM_TTL_MS + 1000); // the failed attempt's claim must expire before a retry takes over
const retried = await sendLead(probe, { url: WEBHOOK, token: TOKEN, retries: 0 });
state = await sink();
check(
  'the retry is accepted once the sheet is back',
  retried.body?.status === 'accepted',
  JSON.stringify(retried.body),
);
check(
  'the retry wrote the sheet row',
  state.rows.some((r) => r.email === probe.body.email),
);
const finalStats = await crm('/api/stats');
check(
  '10 contacts, all synced, after the retry',
  finalStats.contacts === 10 && finalStats.synced === 10,
  JSON.stringify(finalStats),
);
const again = await sendLead(probe, { url: WEBHOOK, token: TOKEN, retries: 0 });
check(
  'sending it once more is a duplicate',
  again.body?.status === 'duplicate',
  again.body?.status,
);

const passed = checks.every((c) => c.ok);
mkdirSync('e2e-output', { recursive: true });
writeFileSync(
  'e2e-output/e2e-results.json',
  `${JSON.stringify(
    {
      passed,
      sampleRun: { elapsedMs, counts: summary.counts, highValue: summary.highValue, results },
      crmStats: finalStats,
      sheetRows: state.rows.length,
      slackMessages: state.slack.length,
      highValueAlerts,
      failureAlert: failureAlert?.text ?? null,
      checks,
    },
    null,
    2,
  )}\n`,
);
const md = [
  `### End-to-end: ${checks.filter((c) => c.ok).length}/${checks.length} checks passed`,
  '',
  `20 sample leads in ${(elapsedMs / 1000).toFixed(1)} s: ${summary.counts.accepted} accepted, ${summary.counts.duplicate} duplicate, ${summary.counts.rejected} rejected, ${summary.highValue} high-value.`,
  '',
  '| | Check | Detail |',
  '| --- | --- | --- |',
  ...checks.map((c) => `| ${c.ok ? '✅' : '❌'} | ${c.name} | ${c.detail.replace(/\|/g, '\\|')} |`),
  '',
].join('\n');
writeFileSync('e2e-output/summary.md', md);
console.log(md);
process.exit(passed ? 0 : 1);
