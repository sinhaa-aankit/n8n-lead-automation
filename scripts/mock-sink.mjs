// CI stand-in for Slack and the Google Sheet. It records what n8n sends so the end-to-end check
// can count sheet rows and Slack alerts. POST /__control {"failSheets": true} makes the sheet
// endpoint return 500, to drive the workflow's error branch. Dependency-free on purpose.
import { createServer } from 'node:http';

const state = { rows: new Map(), slack: [], sheetCalls: 0, failSheets: false };

const read = (req) =>
  new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(raw ? JSON.parse(raw) : {}));
    req.on('error', reject);
  });

const server = createServer(async (req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method === 'GET' && req.url === '/__state') {
      return reply(200, {
        rows: [...state.rows.values()],
        slack: state.slack,
        sheetCalls: state.sheetCalls,
        failSheets: state.failSheets,
      });
    }
    if (req.method !== 'POST') return reply(404, { error: 'not found' });
    const body = await read(req);
    if (req.url === '/__control') {
      if (typeof body.failSheets === 'boolean') state.failSheets = body.failSheets;
      return reply(200, { failSheets: state.failSheets });
    }
    if (req.url === '/slack') {
      state.slack.push(body);
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    if (req.url === '/sheets/leads') {
      state.sheetCalls += 1;
      if (state.failSheets) return reply(500, { error: 'sheet unavailable (simulated)' });
      if (!body.email) return reply(400, { error: 'email column missing' });
      // Same semantics as the Sheets node's appendOrUpdate keyed on "email".
      const updated = state.rows.has(body.email);
      state.rows.set(body.email, body);
      return reply(200, { updated, rows: state.rows.size });
    }
    reply(404, { error: 'not found' });
  } catch (err) {
    reply(400, { error: err.message });
  }
});

server.listen(Number(process.env.PORT || 4100), '0.0.0.0', () =>
  console.log(`mock sink listening on ${server.address().port}`),
);
