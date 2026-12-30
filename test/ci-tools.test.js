import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildMainWorkflow } from '../scripts/build-workflows.mjs';
import { toCiVariant } from '../scripts/make-ci-workflows.mjs';

describe('CI workflow variant', () => {
  const original = buildMainWorkflow();
  const ci = toCiVariant(original);

  it('swaps only the Google Sheets node', () => {
    assert.equal(ci.nodes.length, original.nodes.length);
    const changed = ci.nodes.filter(
      (n, i) => JSON.stringify(n) !== JSON.stringify(original.nodes[i]),
    );
    assert.deepEqual(
      changed.map((n) => n.name),
      ['Google Sheets: append or update'],
    );
    assert.deepEqual(ci.connections, original.connections);
  });

  it('keeps the name, retries and error output, and posts the same columns', () => {
    const before = original.nodes.find((n) => n.type === 'n8n-nodes-base.googleSheets');
    const after = ci.nodes.find((n) => n.name === before.name);
    assert.equal(after.type, 'n8n-nodes-base.httpRequest');
    for (const key of ['retryOnFail', 'maxTries', 'waitBetweenTries', 'onError', 'id', 'position'])
      assert.deepEqual(after[key], before[key]);
    assert.equal(after.parameters.url, '={{ $env.SHEETS_STANDIN_URL }}');
    for (const column of Object.keys(before.parameters.columns.value))
      assert.match(after.parameters.jsonBody, new RegExp(`[{,] ${column}: `));
    assert.match(
      after.parameters.jsonBody,
      /^=\{\{ JSON\.stringify\(\{ submitted_at: \$\('Validate/,
    );
  });
});
