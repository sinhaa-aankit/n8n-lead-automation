import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import pino from 'pino';
import request from 'supertest';
import { createApp, leadSchema, safeEqual } from '../crm/src/app.js';
import { ContactStore, openDatabase } from '../crm/src/db.js';

const API_KEY = 'test-api-key-0123456789';
const logger = pino({ level: 'silent' });

function setup({ claimTtlMs = 60_000 } = {}) {
  let now = new Date('2026-12-01T10:00:00Z');
  const store = new ContactStore(openDatabase(':memory:'), { claimTtlMs, now: () => now });
  const app = createApp({ store, apiKey: API_KEY, logger });
  const api = {
    put: (body) => request(app).put('/api/contacts').set('x-api-key', API_KEY).send(body),
    get: (path) => request(app).get(path).set('x-api-key', API_KEY),
    post: (path, body) =>
      request(app)
        .post(path)
        .set('x-api-key', API_KEY)
        .send(body ?? {}),
  };
  return { app, store, api, advance: (ms) => (now = new Date(now.getTime() + ms)) };
}

const ava = {
  email: 'ava@brightpath.example',
  name: 'Ava Thompson',
  company: 'Brightpath',
  budget: 25000,
};

describe('auth', () => {
  it('answers /health without a key', async () => {
    const { app } = setup();
    await request(app).get('/health').expect(200, { status: 'ok' });
  });

  it('requires the API key for every API route and the dashboard', async () => {
    const { app } = setup();
    await request(app).get('/api/contacts').expect(401);
    await request(app).put('/api/contacts').send(ava).expect(401);
    await request(app).get('/api/contacts').set('x-api-key', 'wrong').expect(401);
    const page = await request(app).get('/dashboard');
    assert.equal(page.status, 401);
    assert.match(page.headers['www-authenticate'], /Basic/);
  });

  it('accepts the key as the Basic-auth password for the dashboard', async () => {
    const { app } = setup();
    await request(app).get('/dashboard').auth('any', API_KEY).expect(200);
    await request(app).get('/dashboard').auth('any', 'nope').expect(401);
  });

  it('compares keys in constant time without length leaks', () => {
    assert.equal(safeEqual('abc', 'abc'), true);
    assert.equal(safeEqual('abc', 'abcd'), false);
  });
});

describe('PUT /api/contacts (upsert by email)', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
  });

  it('creates a contact and claims the downstream steps', async () => {
    const res = await ctx.api.put(ava).expect(201);
    assert.equal(res.body.created, true);
    assert.equal(res.body.claimed, true);
    assert.equal(res.body.contact.email, 'ava@brightpath.example');
    assert.equal(res.body.contact.submissions, 1);
  });

  it('treats a different-case email as the same contact and merges new fields', async () => {
    await ctx.api.put(ava).expect(201);
    const res = await ctx.api
      .put({ email: ' AVA@Brightpath.example ', name: 'Ava T.', phone: '+12125550199' })
      .expect(200);
    assert.equal(res.body.created, false);
    assert.equal(res.body.contact.phone, '+12125550199');
    assert.equal(res.body.contact.company, 'Brightpath', 'missing fields keep their value');
    assert.equal(res.body.contact.name, 'Ava T.');
    assert.equal(res.body.contact.submissions, 2);
    const list = await ctx.api.get('/api/contacts').expect(200);
    assert.equal(list.body.contacts.length, 1);
  });

  it('does not let an empty value erase a stored one', async () => {
    await ctx.api.put(ava);
    const res = await ctx.api.put({ ...ava, company: '   ' }).expect(200);
    assert.equal(res.body.contact.company, 'Brightpath');
  });

  it('does not claim a duplicate while the first run is in progress or done', async () => {
    const first = await ctx.api.put(ava);
    let again = await ctx.api.put(ava);
    assert.equal(again.body.claimed, false, 'first run still holds the claim');

    await ctx.api.post(`/api/contacts/${first.body.contact.id}/synced`).expect(200);
    ctx.advance(10 * 60_000);
    again = await ctx.api.put(ava);
    assert.equal(again.body.claimed, false, 'already synced: never again');
  });

  it('lets a failed run be retried once its claim expires', async () => {
    await ctx.api.put(ava); // claim taken, run then fails: never marked synced
    ctx.advance(30_000);
    assert.equal((await ctx.api.put(ava)).body.claimed, false);
    ctx.advance(31_000); // past the 60 s TTL
    assert.equal((await ctx.api.put(ava)).body.claimed, true);
    assert.equal((await ctx.api.put(ava)).body.claimed, false, 'and only one retry gets it');
  });

  it('gives exactly one claim to 20 identical leads sent at once', async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => ctx.api.put(ava)));
    assert.equal(responses.filter((r) => r.body.created).length, 1);
    assert.equal(responses.filter((r) => r.body.claimed).length, 1);
    assert.equal(ctx.store.stats().contacts, 1);
    assert.equal(ctx.store.stats().submissions, 20);
  });

  it('rejects invalid input with field-level issues', async () => {
    const res = await ctx.api.put({ email: 'nope', name: '', budget: -5 }).expect(422);
    const fields = res.body.issues.map((i) => i.field).sort();
    assert.deepEqual(fields, ['budget', 'email', 'name']);
    await ctx.api.put({ ...ava, budget: 12.5 }).expect(422);
    await ctx.api.put({ ...ava, message: 'x'.repeat(2001) }).expect(422);
  });

  it('answers 400 for malformed JSON and 413 for large bodies', async () => {
    await request(ctx.app)
      .put('/api/contacts')
      .set('x-api-key', API_KEY)
      .set('content-type', 'application/json')
      .send('{"email":')
      .expect(400);
    await ctx.api.put({ ...ava, message: 'x'.repeat(40_000) }).expect(413);
  });
});

describe('other routes', () => {
  it('finds contacts by email and by id', async () => {
    const { api } = setup();
    const { body } = await api.put(ava);
    const found = await api.get('/api/contacts?email=AVA@brightpath.example').expect(200);
    assert.equal(found.body.contacts[0].id, body.contact.id);
    assert.deepEqual((await api.get('/api/contacts?email=x@y.example')).body.contacts, []);
    await api.get(`/api/contacts/${body.contact.id}`).expect(200);
    await api.get('/api/contacts/999').expect(404);
  });

  it('marks synced idempotently, keeping the first timestamp', async () => {
    const { api, advance } = setup();
    const { body } = await api.put(ava);
    const first = await api.post(`/api/contacts/${body.contact.id}/synced`).expect(200);
    advance(5000);
    const second = await api.post(`/api/contacts/${body.contact.id}/synced`).expect(200);
    assert.equal(second.body.syncedAt, first.body.syncedAt);
    await api.post('/api/contacts/999/synced').expect(404);
  });

  it('logs workflow failures and lists them', async () => {
    const { api } = setup();
    const res = await api
      .post('/api/errors', {
        workflow: 'Lead intake',
        stage: 'Google Sheets: append or update',
        message: 'quota exceeded',
        executionId: 42,
        leadEmail: 'a@b.example',
      })
      .expect(201);
    assert.equal(res.body.stage, 'Google Sheets: append or update');
    const list = await api.get('/api/errors').expect(200);
    assert.equal(list.body.errors[0].executionId, '42');
    await api.post('/api/errors', { stage: 'x' }).expect(422);
  });

  it('reports stats', async () => {
    const { api } = setup();
    await api.put(ava);
    await api.put(ava);
    await api.put({ email: 'liam@northwind.example', name: 'Liam' });
    await api.post('/api/errors', { message: 'boom' });
    const { body } = await api.get('/api/stats').expect(200);
    assert.deepEqual(body, {
      contacts: 2,
      submissions: 3,
      duplicateSubmissions: 1,
      synced: 0,
      errors: 1,
    });
  });

  it('renders the dashboard with escaped content and a strict CSP', async () => {
    const { app, api } = setup();
    await api.put({ email: 'x@evil.example', name: '<script>alert(1)</script>' });
    const page = await request(app).get('/dashboard').auth('admin', API_KEY).expect(200);
    assert.ok(!page.text.includes('<script>alert(1)</script>'));
    assert.ok(page.text.includes('&lt;script&gt;'));
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  });

  it('404s unknown routes', async () => {
    const { api } = setup();
    await api.get('/api/nothing').expect(404);
  });
});

describe('leadSchema', () => {
  it('normalises email and blank optional fields', () => {
    const lead = leadSchema.parse({
      email: ' A@B.example ',
      name: ' Ann ',
      company: '',
      phone: null,
    });
    assert.equal(lead.email, 'a@b.example');
    assert.equal(lead.name, 'Ann');
    assert.equal(lead.company, null);
  });
});
