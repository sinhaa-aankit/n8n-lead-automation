import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ERROR_ID, MAIN_ID, OUTPUTS, render } from '../scripts/build-workflows.mjs';

const load = (file) => JSON.parse(readFileSync(file, 'utf8'));
const main = load('workflows/lead-intake.json');
const errorFlow = load('workflows/error-handler.json');

describe('exported workflow files', () => {
  it('are in sync with the build script and the Code-node sources', () => {
    for (const [file, build] of Object.entries(OUTPUTS)) {
      assert.equal(
        readFileSync(file, 'utf8'),
        render(build),
        `${file} is stale: npm run build:workflows`,
      );
    }
  });

  it('contain no credentials, secrets or real endpoints', () => {
    for (const wf of [main, errorFlow]) {
      const text = JSON.stringify(wf);
      for (const node of wf.nodes)
        assert.equal(node.credentials, undefined, `${node.name} has credentials attached`);
      assert.doesNotMatch(
        text,
        /hooks\.slack\.com|xox[abp]-|sk_(live|test)_|AIza[0-9A-Za-z_-]{20,}/,
      );
      assert.doesNotMatch(
        text,
        /https?:\/\/(?!localhost)[a-z0-9.-]+\.[a-z]{2,}/i,
        'no hard-coded hosts',
      );
      assert.doesNotMatch(text, /"(password|apiKey|token)"\s*:\s*"[^={]/i);
    }
  });

  it('read every URL, key and id from the n8n environment', () => {
    const text = JSON.stringify(main);
    for (const name of [
      'CRM_BASE_URL',
      'CRM_API_KEY',
      'SLACK_WEBHOOK_URL',
      'GOOGLE_SHEET_ID',
      'LEAD_WEBHOOK_TOKEN',
      'HIGH_VALUE_THRESHOLD',
    ]) {
      assert.ok(text.includes(`$env.${name}`), `${name} not used`);
    }
  });

  it('connect only to nodes that exist, and every node is reachable', () => {
    for (const wf of [main, errorFlow]) {
      const names = new Set(wf.nodes.map((n) => n.name));
      const reached = new Set();
      for (const [from, { main: outputs }] of Object.entries(wf.connections)) {
        assert.ok(names.has(from), `unknown source ${from}`);
        for (const output of outputs)
          for (const c of output) {
            assert.ok(names.has(c.node), `unknown target ${c.node}`);
            reached.add(c.node);
          }
      }
      const triggers = wf.nodes
        .filter((n) => /webhook$|errorTrigger$/.test(n.type))
        .map((n) => n.name);
      for (const name of names)
        assert.ok(reached.has(name) || triggers.includes(name), `${name} is not connected`);
      assert.equal(new Set(wf.nodes.map((n) => n.id)).size, wf.nodes.length, 'node ids are unique');
    }
  });

  it('retry every external call and route its final failure to the error branch', () => {
    const external = main.nodes.filter((n) => /httpRequest|googleSheets/.test(n.type));
    assert.equal(external.length, 6);
    for (const node of external) {
      assert.equal(node.retryOnFail, true, `${node.name} does not retry`);
      assert.ok(node.maxTries >= 2);
      assert.ok(
        ['continueErrorOutput', 'continueRegularOutput'].includes(node.onError),
        `${node.name} has no error handling`,
      );
      if (node.onError === 'continueErrorOutput') {
        assert.equal(main.connections[node.name].main[1][0].node, 'Log failure to CRM');
      }
    }
  });

  it('answer the caller on every path', () => {
    const responders = main.nodes.filter((n) => n.type === 'n8n-nodes-base.respondToWebhook');
    const codes = responders.map((n) => n.parameters.options.responseCode).sort();
    assert.deepEqual(codes, [200, 200, 401, 422, 502]);
    assert.equal(
      main.nodes.find((n) => n.name === 'Lead webhook').parameters.responseMode,
      'responseNode',
    );
  });

  it('dedupe on email in the sheet too, and hand failures to the error workflow', () => {
    const sheet = main.nodes.find((n) => n.type === 'n8n-nodes-base.googleSheets');
    assert.equal(sheet.parameters.operation, 'appendOrUpdate');
    assert.deepEqual(sheet.parameters.columns.matchingColumns, ['email']);
    assert.equal(main.id, MAIN_ID);
    assert.equal(main.settings.errorWorkflow, ERROR_ID);
    assert.equal(errorFlow.id, ERROR_ID);
    assert.equal(main.active, false, 'imported inactive: credentials must be set first');
  });

  it('embed the tested validation code', () => {
    const code = main.nodes.find((n) => n.name === 'Validate & normalize').parameters.jsCode;
    assert.match(code, /^function validateLead\(body\)/);
    assert.doesNotMatch(code, /^export /m);
    // The embedded code runs: evaluate it the way the Code node does.
    const run = new Function('$json', code.replace(/return \{ json:/, 'return { json:'));
    const out = run({ body: { name: 'A', email: 'A@B.example' } });
    assert.equal(out.json.valid, true);
    assert.equal(out.json.lead.email, 'a@b.example');
  });
});
