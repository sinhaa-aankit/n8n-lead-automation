import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';

const trimmed = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === '' ? null : v));

/** The CRM validates on its own; it does not trust that the workflow already did. */
export const leadSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(1).max(120),
  company: trimmed(160).nullish(),
  phone: trimmed(40).nullish(),
  budget: z.number().int().min(0).max(100_000_000).nullish(),
  source: trimmed(60).nullish(),
  message: trimmed(2000).nullish(),
});

const errorSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  workflow: z.string().trim().max(200).nullish(),
  stage: z.string().trim().max(200).nullish(),
  executionId: z.union([z.string(), z.number()]).transform(String).nullish(),
  leadEmail: z.string().trim().max(254).nullish(),
});

export function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/**
 * @param {{ store: import('./db.js').ContactStore, apiKey: string, logger: import('pino').Logger }} deps
 */
export function createApp({ store, apiKey, logger }) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // API key in a header for machines (n8n); the same key as the Basic-auth password for the
  // read-only dashboard in a browser.
  const authenticate = (req, res, next) => {
    let supplied = req.get('x-api-key');
    const basic = req.get('authorization');
    if (!supplied && basic?.startsWith('Basic ')) {
      const decoded = Buffer.from(basic.slice(6), 'base64').toString('utf8');
      supplied = decoded.slice(decoded.indexOf(':') + 1);
    }
    if (!supplied || !safeEqual(supplied, apiKey)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="mock-crm"');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  app.use(['/api', '/dashboard'], authenticate);
  app.use('/api', express.json({ limit: '32kb' }));

  /** Create or update by email. 201 = new contact, 200 = existing one updated. */
  app.put('/api/contacts', (req, res) => {
    const parsed = leadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_lead', issues: parsed.error.issues.map(formatIssue) });
      return;
    }
    const result = store.upsert(parsed.data);
    logger.info(
      { contactId: result.contact.id, created: result.created, claimed: result.claimed },
      result.created ? 'contact created' : 'contact updated',
    );
    res.status(result.created ? 201 : 200).json(result);
  });

  app.get('/api/contacts', (req, res) => {
    if (typeof req.query.email === 'string') {
      const contact = store.findByEmail(req.query.email.trim());
      res.json({ contacts: contact ? [contact] : [] });
      return;
    }
    res.json({ contacts: store.list({ limit: clampLimit(req.query.limit) }) });
  });

  app.get('/api/contacts/:id', (req, res) => {
    const contact = store.get(Number(req.params.id));
    if (!contact) return res.status(404).json({ error: 'not_found' });
    res.json(contact);
  });

  /** Called by the workflow after the sheet row and the Slack alert are done. */
  app.post('/api/contacts/:id/synced', (req, res) => {
    const contact = store.markSynced(Number(req.params.id));
    if (!contact) return res.status(404).json({ error: 'not_found' });
    res.json(contact);
  });

  app.post('/api/errors', (req, res) => {
    const parsed = errorSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(422)
        .json({ error: 'invalid_error_entry', issues: parsed.error.issues.map(formatIssue) });
      return;
    }
    const id = store.logError(parsed.data);
    logger.warn({ errorId: id, stage: parsed.data.stage }, 'workflow failure logged');
    res.status(201).json({ id, stage: parsed.data.stage ?? null, message: parsed.data.message });
  });

  app.get('/api/errors', (req, res) => {
    res.json({ errors: store.listErrors({ limit: clampLimit(req.query.limit) }) });
  });

  app.get('/api/stats', (_req, res) => {
    res.json(store.stats());
  });

  app.get('/dashboard', (_req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res
      .type('html')
      .send(
        renderDashboard(store.list({ limit: 200 }), store.listErrors({ limit: 20 }), store.stats()),
      );
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err, _req, res, _next) => {
    const status =
      typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logger.error({ err }, 'unhandled error');
    res
      .status(status)
      .json({ error: status === 500 ? 'internal_error' : (err.type ?? 'bad_request') });
  });

  return app;
}

function formatIssue(issue) {
  return { field: issue.path.join('.'), message: issue.message };
}

function clampLimit(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 100;
}

function renderDashboard(contacts, errors, stats) {
  const money = (v) => (v == null ? '—' : `$${Number(v).toLocaleString('en-US')}`);
  const rows = contacts
    .map(
      (c) => `<tr><td>${c.id}</td><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.email)}</td>
<td>${escapeHtml(c.company ?? '—')}</td><td class="num">${money(c.budget)}</td><td>${escapeHtml(c.source ?? '—')}</td>
<td class="num">${c.submissions}</td><td>${c.syncedAt ? '<span class="ok">synced</span>' : '<span class="wait">pending</span>'}</td>
<td>${escapeHtml(c.createdAt.replace('T', ' ').slice(0, 19))}</td></tr>`,
    )
    .join('');
  const errorRows = errors
    .map(
      (
        e,
      ) => `<tr><td>${escapeHtml(e.createdAt.replace('T', ' ').slice(0, 19))}</td><td>${escapeHtml(e.stage ?? '—')}</td>
<td>${escapeHtml(e.leadEmail ?? '—')}</td><td>${escapeHtml(e.message)}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mock CRM</title>
<style>
body{font:14px system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1a1f36}
header{background:#fff;border-bottom:1px solid #e3e6ec;padding:14px 24px;font-weight:700}
main{max-width:1200px;margin:24px auto;padding:0 20px}
.stats{display:flex;gap:12px;margin-bottom:20px}.stat{background:#fff;border:1px solid #e3e6ec;border-radius:10px;padding:10px 16px}
.stat b{display:block;font-size:22px}table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e6ec;border-radius:10px;overflow:hidden;margin-bottom:24px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eef0f4}th{background:#fafbfc;color:#5b6478;font-size:12px;text-transform:uppercase}
.num{text-align:right}.ok{color:#0f7b4a;font-weight:600}.wait{color:#9a6700;font-weight:600}h2{font-size:16px}
</style></head><body><header>Mock CRM · contacts</header><main>
<div class="stats"><div class="stat"><b>${stats.contacts}</b>contacts</div><div class="stat"><b>${stats.submissions}</b>submissions</div>
<div class="stat"><b>${stats.duplicateSubmissions}</b>duplicates merged</div><div class="stat"><b>${stats.synced}</b>synced</div>
<div class="stat"><b>${stats.errors}</b>logged failures</div></div>
<table><thead><tr><th>#</th><th>Name</th><th>Email</th><th>Company</th><th class="num">Budget</th><th>Source</th><th class="num">Submissions</th><th>Pipeline</th><th>Created (UTC)</th></tr></thead>
<tbody>${rows || '<tr><td colspan="9">No contacts yet</td></tr>'}</tbody></table>
<h2>Workflow failures</h2><table><thead><tr><th>When (UTC)</th><th>Stage</th><th>Lead</th><th>Message</th></tr></thead>
<tbody>${errorRows || '<tr><td colspan="4">None</td></tr>'}</tbody></table></main></body></html>`;
}
