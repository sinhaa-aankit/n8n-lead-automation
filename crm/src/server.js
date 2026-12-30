import pino from 'pino';
import { createApp } from './app.js';
import { ContactStore, openDatabase } from './db.js';

const logger = pino({
  base: { service: 'mock-crm' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ['req.headers["x-api-key"]', 'req.headers.authorization'],
    censor: '[redacted]',
  },
});

const apiKey = process.env.CRM_API_KEY ?? '';
if (apiKey.length < 16) {
  logger.fatal('CRM_API_KEY must be set (16+ characters)');
  process.exit(1);
}

const db = openDatabase(process.env.CRM_DB_PATH ?? './data/crm.sqlite');
const store = new ContactStore(db, {
  claimTtlMs: Number(process.env.SYNC_CLAIM_TTL_MS ?? 120_000),
});
const port = Number(process.env.PORT ?? 4000);

const server = createApp({ store, apiKey, logger }).listen(port, () => {
  logger.info({ port }, 'mock CRM listening');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
