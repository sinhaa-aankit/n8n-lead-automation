// Takes README screenshots from the running CI stack (after scripts/e2e-check.mjs) with
// Playwright. CI installs Playwright just for this step; it is not a project dependency.
// Creates a throwaway n8n owner account, so run it only against a disposable instance.
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';

const N8N = process.env.N8N_URL ?? 'http://localhost:5678';
const CRM = process.env.CRM_URL ?? 'http://localhost:4000';
const OUT = 'e2e-output/screenshots';
const owner = {
  email: 'owner@example.com',
  firstName: 'Demo',
  lastName: 'Owner',
  password: `Demo-${randomBytes(9).toString('hex')}9A`,
};

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1600, height: 900 },
  deviceScaleFactor: 1,
});

const setup = await context.request.post(`${N8N}/rest/owner/setup`, { data: owner });
console.log('owner setup:', setup.status());
const login = await context.request.post(`${N8N}/rest/login`, {
  data: { emailOrLdapLoginId: owner.email, password: owner.password },
});
console.log('login:', login.status());

const page = await context.newPage();
const settle = async () => {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(2500);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
};
const shot = async (name, url, prepare) => {
  try {
    await page.goto(url);
    await settle();
    if (prepare) await prepare();
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log(`saved ${name}.png`);
  } catch (err) {
    console.error(`${name}: ${err.message}`);
  }
};
const fitCanvas = async () => {
  await page.mouse.click(800, 850);
  await page.keyboard.press('1'); // n8n shortcut: zoom to fit
  await page.waitForTimeout(800);
};

await shot('workflow-canvas', `${N8N}/workflow/LdIntakeShowcse1`, fitCanvas);
await shot('error-workflow', `${N8N}/workflow/LdErrorHandler01`, fitCanvas);
await shot('executions', `${N8N}/workflow/LdIntakeWorkflw1/executions`);
await shot('workflow-list', `${N8N}/home/workflows`);
await context.close();

const crmContext = await browser.newContext({
  viewport: { width: 1400, height: 1000 },
  httpCredentials: { username: 'demo', password: process.env.CRM_API_KEY ?? '' },
});
const crmPage = await crmContext.newPage();
await crmPage.goto(`${CRM}/dashboard`);
await crmPage.screenshot({ path: `${OUT}/crm-dashboard.png`, fullPage: true });
console.log('saved crm-dashboard.png');
await browser.close();
