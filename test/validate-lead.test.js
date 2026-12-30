import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatError } from '../workflows/code/format-error.js';
import { validateLead } from '../workflows/code/validate-lead.js';

const fields = (result) => result.errors.map((e) => e.field);

describe('validateLead (the "Validate & normalize" Code node)', () => {
  it('accepts and normalises a complete lead', () => {
    const r = validateLead({
      name: '  Ava   Thompson ',
      email: ' Ava@BrightPath.example ',
      company: 'Brightpath',
      phone: '+1 (212) 555-0199',
      budget: '$25,000',
      source: 'LinkedIn',
      message: 'Hello\nthere',
    });
    assert.equal(r.valid, true);
    assert.deepEqual(r.lead, {
      email: 'ava@brightpath.example',
      name: 'Ava Thompson',
      company: 'Brightpath',
      phone: '+12125550199',
      budget: 25000,
      source: 'linkedin',
      message: 'Hello\nthere',
    });
  });

  it('builds the name from firstName/lastName and defaults the source', () => {
    const r = validateLead({ firstName: 'Emma', lastName: 'Wilson', email: 'e@w.example' });
    assert.equal(r.lead.name, 'Emma Wilson');
    assert.equal(r.lead.source, 'website');
  });

  for (const [input, expected] of [
    [12000, 12000],
    ['12000', 12000],
    ['12k', 12000],
    ['1.5m', 1500000],
    ['$8,500', 8500],
    [0, 0],
    ['', null],
    [null, null],
  ]) {
    it(`parses budget ${JSON.stringify(input)} as ${expected}`, () => {
      assert.equal(
        validateLead({ name: 'A', email: 'a@b.example', budget: input }).lead.budget,
        expected,
      );
    });
  }

  it('rejects missing and malformed fields with one error per field', () => {
    assert.deepEqual(fields(validateLead({})), ['email', 'name']);
    assert.deepEqual(fields(validateLead({ name: 'A', email: 'not-an-email' })), ['email']);
    assert.deepEqual(fields(validateLead({ name: 'A', email: 'a@b..example' })), ['email']);
    assert.deepEqual(fields(validateLead({ name: 'A', email: 'a@b.example', budget: 'lots' })), [
      'budget',
    ]);
    assert.deepEqual(fields(validateLead({ name: 'A', email: 'a@b.example', budget: -5 })), [
      'budget',
    ]);
    assert.deepEqual(fields(validateLead({ name: 'A', email: 'a@b.example', budget: '999m' })), [
      'budget',
    ]);
    assert.deepEqual(fields(validateLead({ name: 'A', email: 'a@b.example', phone: '123' })), [
      'phone',
    ]);
  });

  it('rejects bots that fill the honeypot field', () => {
    assert.deepEqual(
      fields(validateLead({ name: 'A', email: 'a@b.example', website: 'http://x' })),
      ['website'],
    );
  });

  it('rejects bodies that are not objects', () => {
    for (const body of [null, 'text', 42, ['a']]) {
      assert.equal(validateLead(body).valid, false);
      assert.equal(validateLead(body).errors[0].field, 'body');
    }
  });

  it('strips control characters and truncates long text', () => {
    const r = validateLead({
      name: 'A\u0000na\u0007',
      email: 'a@b.example',
      message: 'x'.repeat(3000),
      company: 42,
    });
    assert.equal(r.lead.name, 'Ana');
    assert.equal(r.lead.message.length, 2000);
    assert.equal(r.lead.company, '42');
  });

  it('ignores non-text values instead of crashing', () => {
    const r = validateLead({ name: { first: 'x' }, email: ['a@b.example'] });
    assert.deepEqual(fields(r), ['email', 'name']);
  });
});

describe('formatError (the error workflow Code node)', () => {
  it('summarises an Error Trigger payload for the log and Slack', () => {
    const out = formatError({
      execution: {
        id: 231,
        url: 'http://localhost:5678/workflow/x/executions/231',
        lastNodeExecuted: 'Validate & normalize',
        error: { message: 'Cannot read properties of undefined' },
      },
      workflow: { id: 'x', name: 'Lead intake' },
    });
    assert.equal(out.stage, 'Validate & normalize');
    assert.equal(out.executionId, '231');
    assert.match(out.slack.text, /failed at "Validate & normalize": Cannot read/);
    assert.equal(out.slack.blocks.length, 2);
  });

  it('copes with a minimal payload', () => {
    const out = formatError({});
    assert.equal(out.message, 'Unknown error');
    assert.equal(out.stage, 'unknown');
    assert.equal(out.executionId, null);
    assert.equal(out.slack.blocks.length, 1);
  });
});
