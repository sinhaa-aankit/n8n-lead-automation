#!/usr/bin/env node
// Sends the sample leads to the n8n webhook and checks every response against what the lead
// is expected to produce (accepted, duplicate or rejected).
//
//   LEAD_WEBHOOK_TOKEN=... node scripts/send-sample-leads.mjs [--url http://localhost:5678/webhook/lead]
//                                                            [--file samples/leads.json] [--delay 150] [--json out.json]
//
// Exit code 0 when every lead got the expected outcome, 1 otherwise.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseArgs(argv, env = process.env) {
  const get = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
  };
  return {
    url: get('--url', env.LEAD_WEBHOOK_URL ?? 'http://localhost:5678/webhook/lead'),
    file: get('--file', 'samples/leads.json'),
    delayMs: Number(get('--delay', '150')),
    jsonOut: get('--json', null),
    token: env.LEAD_WEBHOOK_TOKEN ?? '',
  };
}

export function loadLeads(file) {
  const leads = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(leads) || leads.length === 0)
    throw new Error(`${file}: expected a non-empty array`);
  leads.forEach((lead, i) => {
    if (!['accepted', 'duplicate', 'rejected', 'accepted-or-duplicate'].includes(lead.expect)) {
      throw new Error(`${file}: lead #${i + 1} has an unknown "expect" value`);
    }
  });
  return leads;
}

/** Maps an HTTP answer from the workflow to an outcome. */
export function outcomeOf(status, body) {
  if (status === 200 && body?.status === 'accepted') return 'accepted';
  if (status === 200 && body?.status === 'duplicate') return 'duplicate';
  if (status === 422) return 'rejected';
  if (status === 401) return 'unauthorized';
  return 'error';
}

/**
 * Sends one lead. Retries 5xx answers and network errors with backoff, which is what a form
 * backend should do: the workflow answers 502 (retryable) when a downstream system failed.
 */
export async function sendLead(
  lead,
  { url, token, fetchImpl = fetch, retries = 3, backoffMs = 500 },
) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const started = Date.now();
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lead-token': token },
        body: JSON.stringify(lead.body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text.slice(0, 200) };
      }
      if (res.status >= 500 && attempt <= retries) {
        await sleep(backoffMs * 2 ** (attempt - 1));
        continue;
      }
      return {
        status: res.status,
        body,
        outcome: outcomeOf(res.status, body),
        attempts: attempt,
        ms: Date.now() - started,
      };
    } catch (err) {
      if (attempt <= retries) {
        await sleep(backoffMs * 2 ** (attempt - 1));
        continue;
      }
      return {
        status: 0,
        body: { error: err.message },
        outcome: 'error',
        attempts: attempt,
        ms: Date.now() - started,
      };
    }
  }
}

/** Sends leads in order; leads sharing a "batch" value are sent at the same moment. */
export async function sendAll(leads, opts) {
  const results = new Array(leads.length);
  for (let i = 0; i < leads.length; i++) {
    const batch = leads[i].batch;
    const group = batch
      ? leads.map((l, j) => [l, j]).filter(([l, j]) => l.batch === batch && j >= i)
      : [[leads[i], i]];
    if (batch && results[i]) continue;
    const answers = await Promise.all(group.map(([lead]) => sendLead(lead, opts)));
    group.forEach(([lead, j], k) => {
      results[j] = { index: j + 1, lead, ...answers[k] };
    });
    if (opts.delayMs) await sleep(opts.delayMs);
  }
  return results;
}

export function summarize(results) {
  const counts = { accepted: 0, duplicate: 0, rejected: 0, unauthorized: 0, error: 0 };
  for (const r of results) counts[r.outcome] += 1;

  const failures = [];
  for (const r of results) {
    const ok =
      r.lead.expect === 'accepted-or-duplicate'
        ? r.outcome === 'accepted' || r.outcome === 'duplicate'
        : r.outcome === r.lead.expect;
    if (!ok)
      failures.push(`#${r.index} expected ${r.lead.expect}, got ${r.outcome} (HTTP ${r.status})`);
  }
  // Leads sent at the same moment: exactly one of each batch may be accepted.
  const batches = new Map();
  for (const r of results) {
    if (!r.lead.batch) continue;
    batches.set(r.lead.batch, [...(batches.get(r.lead.batch) ?? []), r]);
  }
  for (const [name, group] of batches) {
    const accepted = group.filter((r) => r.outcome === 'accepted').length;
    if (accepted !== 1)
      failures.push(`batch "${name}": expected exactly 1 accepted, got ${accepted}`);
  }

  const expectedHighValue = results.filter(
    (r) => r.lead.highValue && r.outcome === 'accepted',
  ).length;
  const highValue = results.filter(
    (r) => r.outcome === 'accepted' && r.body?.highValue === true,
  ).length;
  if (results.some((r) => r.body?.highValue !== undefined) && highValue !== expectedHighValue) {
    failures.push(
      `expected ${expectedHighValue} high-value leads, the workflow flagged ${highValue}`,
    );
  }
  return {
    total: results.length,
    counts,
    highValue,
    retried: results.filter((r) => r.attempts > 1).length,
    failures,
  };
}

export function formatTable(results) {
  const rows = results.map((r) => [
    `#${r.index}`,
    r.outcome,
    String(r.status),
    r.lead.expect,
    r.attempts > 1 ? `${r.attempts}` : '',
    r.lead.note ?? '',
  ]);
  const header = ['lead', 'outcome', 'http', 'expected', 'tries', 'note'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  return [header, ...rows]
    .map((r) =>
      r
        .map((c, i) => c.padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.token) {
    console.error('Set LEAD_WEBHOOK_TOKEN (the same value n8n has).');
    process.exit(2);
  }
  const leads = loadLeads(opts.file);
  console.log(`Sending ${leads.length} leads to ${opts.url}\n`);
  const results = await sendAll(leads, opts);
  const summary = summarize(results);

  console.log(formatTable(results));
  const { counts } = summary;
  console.log(
    `\naccepted ${counts.accepted} · duplicates ${counts.duplicate} · rejected ${counts.rejected}` +
      ` · errors ${counts.error + counts.unauthorized} · high-value ${summary.highValue} · retried ${summary.retried}`,
  );
  if (opts.jsonOut) writeFileSync(opts.jsonOut, JSON.stringify({ summary, results }, null, 2));
  if (summary.failures.length) {
    console.log(
      `\n${summary.failures.length} unexpected result(s):\n  ${summary.failures.join('\n  ')}`,
    );
    process.exit(1);
  }
  console.log('\nEvery lead got the expected outcome.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
