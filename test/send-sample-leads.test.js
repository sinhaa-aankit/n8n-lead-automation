import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  formatTable,
  loadLeads,
  outcomeOf,
  parseArgs,
  sendAll,
  sendLead,
  summarize,
} from '../scripts/send-sample-leads.mjs';
import { validateLead } from '../workflows/code/validate-lead.js';

const TOKEN = 'sample-token-123';

/**
 * A stand-in for the n8n webhook with the same contract: token check, the workflow's own
 * validation code, dedupe by email, high-value flag. It can fail the first N requests with 502
 * to exercise the script's retries.
 */
function fakeWorkflow({ failFirst = 0, threshold = 10000 } = {}) {
  const seen = new Set();
  let failures = failFirst;
  const state = { requests: 0 };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      state.requests += 1;
      const reply = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers['x-lead-token'] !== TOKEN) return reply(401, { status: 'unauthorized' });
      if (failures > 0) {
        failures -= 1;
        return reply(502, { status: 'error', retryable: true });
      }
      const result = validateLead(JSON.parse(raw));
      if (!result.valid) return reply(422, { status: 'rejected', errors: result.errors });
      if (seen.has(result.lead.email)) return reply(200, { status: 'duplicate' });
      seen.add(result.lead.email);
      reply(200, { status: 'accepted', highValue: (result.lead.budget ?? 0) >= threshold });
    });
  });
  return { server, state };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}/webhook/lead`;
}

describe('the 20 sample leads against a workflow stand-in', () => {
  const { server, state } = fakeWorkflow();
  let url;
  before(async () => {
    url = await listen(server);
  });
  after(() => server.close());

  it('get exactly the outcomes they expect', async () => {
    const leads = loadLeads('samples/leads.json');
    assert.equal(leads.length, 20);
    const results = await sendAll(leads, { url, token: TOKEN, delayMs: 0, backoffMs: 1 });
    const summary = summarize(results);
    assert.deepEqual(summary.failures, []);
    assert.deepEqual(summary.counts, {
      accepted: 9,
      duplicate: 4,
      rejected: 7,
      unauthorized: 0,
      error: 0,
    });
    assert.equal(summary.highValue, 4);
    assert.equal(state.requests, 20);
    assert.match(formatTable(results), /#13\s+rejected\s+422\s+rejected/);
  });
});

describe('sendLead', () => {
  it('retries 502 answers with backoff, then succeeds', async () => {
    const { server, state } = fakeWorkflow({ failFirst: 2 });
    const url = await listen(server);
    try {
      const r = await sendLead(
        { body: { name: 'A', email: 'a@b.example' } },
        { url, token: TOKEN, backoffMs: 1 },
      );
      assert.equal(r.outcome, 'accepted');
      assert.equal(r.attempts, 3);
      assert.equal(state.requests, 3);
    } finally {
      server.close();
    }
  });

  it('gives up after the retries and reports an error', async () => {
    const { server } = fakeWorkflow({ failFirst: 10 });
    const url = await listen(server);
    try {
      const r = await sendLead({ body: {} }, { url, token: TOKEN, retries: 2, backoffMs: 1 });
      assert.equal(r.outcome, 'error');
      assert.equal(r.attempts, 3);
    } finally {
      server.close();
    }
  });

  it('reports network failures as errors', async () => {
    const fetchImpl = async () => {
      throw new Error('ECONNREFUSED');
    };
    const r = await sendLead(
      { body: {} },
      { url: 'http://x', token: TOKEN, fetchImpl, retries: 1, backoffMs: 1 },
    );
    assert.equal(r.outcome, 'error');
    assert.equal(r.body.error, 'ECONNREFUSED');
  });

  it('sends the token header and reports a wrong token', async () => {
    const { server } = fakeWorkflow();
    const url = await listen(server);
    try {
      const r = await sendLead(
        { body: { name: 'A', email: 'a@b.example' } },
        { url, token: 'wrong', backoffMs: 1 },
      );
      assert.equal(r.outcome, 'unauthorized');
    } finally {
      server.close();
    }
  });
});

describe('summarize', () => {
  const result = (expect, outcome, extra = {}) => ({
    index: 1,
    lead: { expect, ...extra.lead },
    outcome,
    status: 200,
    attempts: 1,
    body: extra.body ?? {},
  });

  it('flags outcomes that differ from the expectation', () => {
    const s = summarize([result('rejected', 'accepted')]);
    assert.deepEqual(s.failures, ['#1 expected rejected, got accepted (HTTP 200)']);
  });

  it('requires exactly one acceptance per same-moment batch', () => {
    const both = [
      result('accepted-or-duplicate', 'accepted', { lead: { batch: 'b' } }),
      result('accepted-or-duplicate', 'accepted', { lead: { batch: 'b' } }),
    ];
    assert.match(summarize(both).failures[0], /batch "b": expected exactly 1 accepted, got 2/);
  });

  it('checks the high-value flag when the workflow reports it', () => {
    const s = summarize([
      result('accepted', 'accepted', { lead: { highValue: true }, body: { highValue: false } }),
    ]);
    assert.match(s.failures[0], /expected 1 high-value/);
  });
});

describe('helpers', () => {
  it('maps responses to outcomes', () => {
    assert.equal(outcomeOf(200, { status: 'accepted' }), 'accepted');
    assert.equal(outcomeOf(200, { status: 'duplicate' }), 'duplicate');
    assert.equal(outcomeOf(422, {}), 'rejected');
    assert.equal(outcomeOf(401, {}), 'unauthorized');
    assert.equal(outcomeOf(502, {}), 'error');
    assert.equal(outcomeOf(200, null), 'error');
  });

  it('parses arguments and environment', () => {
    const opts = parseArgs(['--url', 'http://n8n/webhook/lead', '--delay', '0'], {
      LEAD_WEBHOOK_TOKEN: 't',
    });
    assert.deepEqual(opts, {
      url: 'http://n8n/webhook/lead',
      file: 'samples/leads.json',
      delayMs: 0,
      jsonOut: null,
      token: 't',
    });
  });

  it('refuses a malformed sample file', () => {
    assert.throws(() => loadLeads('package.json'), /expected a non-empty array/);
  });
});
