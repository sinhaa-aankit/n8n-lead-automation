import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const SOURCE = readFileSync('apps-script/Code.gs', 'utf8');
const WEBHOOK = 'https://hooks.slack.com/services/TEST/TEST/TEST';

/** Loads Code.gs in a sandbox with fake Google services, like the Apps Script runtime does. */
function loadScript({ rows, props = {}, slackStatus = () => 200, lockFree = true } = {}) {
  const sheetValues = rows.map((r) => [...r]);
  const sent = [];
  const triggers = [];
  const sheet = {
    getLastRow: () => sheetValues.length,
    getLastColumn: () => sheetValues[0].length,
    getRange: (row, col, numRows = 1, numCols = 1) => ({
      getValues: () =>
        sheetValues
          .slice(row - 1, row - 1 + numRows)
          .map((r) => r.slice(col - 1, col - 1 + numCols)),
      setValue: (v) => {
        while (sheetValues[row - 1].length < col) sheetValues[row - 1].push('');
        if (row === 1) sheetValues.forEach((r, i) => i > 0 && r.length < col && r.push(''));
        sheetValues[row - 1][col - 1] = v;
      },
    }),
  };
  const context = {
    console: { error: () => {} },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => ({ SLACK_WEBHOOK_URL: WEBHOOK, ...props })[k] ?? null,
      }),
    },
    SpreadsheetApp: {
      getActive: () => ({
        getSheetByName: (n) => (n === (props.SHEET_NAME ?? 'Leads') ? sheet : null),
      }),
      flush: () => {},
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        const payload = JSON.parse(opts.payload);
        sent.push({ url, payload });
        return { getResponseCode: () => slackStatus(payload, sent.length) };
      },
    },
    LockService: { getScriptLock: () => ({ tryLock: () => lockFree, releaseLock: () => {} }) },
    ScriptApp: {
      getProjectTriggers: () => triggers,
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({
        timeBased: () => ({
          everyMinutes: (m) => ({
            create: () => triggers.push({ fn, m, getHandlerFunction: () => fn }),
          }),
        }),
      }),
    },
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { gs: context, sheetValues, sent, triggers };
}

const HEADER = ['submitted_at', 'name', 'email', 'company', 'budget', 'source', 'slack_alerted_at'];
const row = (name, email, budget, alerted = '') => [
  '2026-12-01',
  name,
  email,
  'Co',
  budget,
  'website',
  alerted,
];

describe('Apps Script: pure helpers', () => {
  const { gs } = loadScript({ rows: [HEADER] });

  it('parses budgets like the n8n workflow', () => {
    assert.equal(gs.parseBudget(12000), 12000);
    assert.equal(gs.parseBudget('$12,000'), 12000);
    assert.equal(gs.parseBudget('12k'), 12000);
    assert.equal(gs.parseBudget('lots'), null);
    assert.equal(gs.parseBudget(''), null);
  });

  it('selects unalerted rows at or above the threshold', () => {
    const leads = gs.findLeadsToAlert(
      HEADER,
      [
        row('Ava', 'ava@x.example', 25000),
        row('Liam', 'liam@x.example', 4000),
        row('Old', 'old@x.example', 50000, '2026-11-30'),
        row('', 'noname@x.example', '10k'),
        row('No email', '', 99999),
      ],
      10000,
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(leads.map((l) => [l.rowNumber, l.name, l.budget]))),
      [
        [2, 'Ava', 25000],
        [5, 'noname@x.example', 10000],
      ],
    );
  });

  it('needs email and budget columns', () => {
    assert.throws(() => gs.findLeadsToAlert(['name'], [], 1), /"email" and "budget"/);
  });

  it('escapes user text in the Slack message', () => {
    const msg = gs.buildSlackMessage(
      {
        name: '<@channel>',
        email: 'a@b.example',
        company: 'A&B',
        source: '',
        budget: 12000,
        rowNumber: 3,
      },
      10000,
    );
    assert.match(msg.text, /&lt;@channel&gt; \(A&amp;B\), budget \$12,000/);
    assert.equal(msg.blocks[1].fields.length, 4);
  });
});

describe('Apps Script: alertHighValueLeads', () => {
  it('alerts each high-value row once and stamps it', () => {
    const ctx = loadScript({
      rows: [HEADER, row('Ava', 'ava@x.example', 25000), row('Liam', 'liam@x.example', 4000)],
    });
    ctx.gs.alertHighValueLeads();
    assert.equal(ctx.sent.length, 1);
    assert.equal(ctx.sent[0].url, WEBHOOK);
    assert.ok(ctx.sheetValues[1][6], 'row stamped');
    ctx.gs.alertHighValueLeads();
    assert.equal(ctx.sent.length, 1, 'second run sends nothing');
  });

  it('leaves the row unmarked when Slack fails, so the next run retries it', () => {
    let fail = true;
    const ctx = loadScript({
      rows: [HEADER, row('Ava', 'ava@x.example', 25000)],
      slackStatus: () => (fail ? 500 : 200),
    });
    ctx.gs.alertHighValueLeads();
    assert.equal(ctx.sheetValues[1][6], '');
    fail = false;
    ctx.gs.alertHighValueLeads();
    assert.ok(ctx.sheetValues[1][6]);
    assert.equal(ctx.sent.length, 2);
  });

  it('uses the configured threshold', () => {
    const ctx = loadScript({
      rows: [HEADER, row('Liam', 'liam@x.example', 4000)],
      props: { HIGH_VALUE_THRESHOLD: '3000' },
    });
    ctx.gs.alertHighValueLeads();
    assert.equal(ctx.sent.length, 1);
  });

  it('does nothing when another run holds the lock', () => {
    const ctx = loadScript({ rows: [HEADER, row('Ava', 'ava@x.example', 25000)], lockFree: false });
    ctx.gs.alertHighValueLeads();
    assert.equal(ctx.sent.length, 0);
  });

  it('refuses to run without a Slack webhook URL', () => {
    const ctx = loadScript({ rows: [HEADER], props: { SLACK_WEBHOOK_URL: 'http://example.test' } });
    assert.throws(() => ctx.gs.alertHighValueLeads(), /SLACK_WEBHOOK_URL/);
  });

  it('setup adds the alert column and installs a single 5-minute trigger', () => {
    const ctx = loadScript({
      rows: [HEADER.slice(0, 6), ['2026-12-01', 'Ava', 'ava@x.example', 'Co', 25000, 'web']],
    });
    ctx.gs.setup();
    ctx.gs.setup();
    assert.equal(ctx.sheetValues[0][6], 'slack_alerted_at');
    assert.equal(ctx.triggers.length, 1);
    assert.equal(ctx.triggers[0].m, 5);
  });
});
