// Builds the importable n8n workflow files from this definition and the Code-node sources in
// workflows/code/. Run `npm run build:workflows` after editing; CI fails if the committed JSON
// is out of date (`npm run check:workflows`).
//
// Nothing secret goes into the JSON: URLs, keys and the sheet id are read from n8n's
// environment ($env.*), and the Google Sheets node has no credential attached until you pick
// one in the editor.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const codeSource = (file) =>
  readFileSync(path.join(root, 'workflows/code', file), 'utf8')
    .replace(/^\/\/.*\n/gm, '')
    .replace(/^export /gm, '')
    .trim();

export const MAIN_ID = 'LdIntakeWorkflw1';
export const ERROR_ID = 'LdErrorHandler01';

const RETRY = { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 };
const CRM = '={{ $env.CRM_BASE_URL }}';
const crmHeaders = {
  sendHeaders: true,
  headerParameters: { parameters: [{ name: 'x-api-key', value: '={{ $env.CRM_API_KEY }}' }] },
};
const LEAD = "$('Validate & normalize').first().json.lead";
const UPSERT = "$('CRM: upsert contact').first().json";
const HIGH_VALUE = `(${UPSERT}.contact.budget ?? 0) >= Number($env.HIGH_VALUE_THRESHOLD || 10000)`;

const ifNode = (id, name, position, expression) => ({
  id,
  name,
  type: 'n8n-nodes-base.if',
  typeVersion: 2,
  position,
  parameters: {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [
        {
          id: `${id}-c1`,
          leftValue: `={{ ${expression} }}`,
          rightValue: '',
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        },
      ],
      combinator: 'and',
    },
    options: {},
  },
});

const respond = (id, name, position, code, bodyExpression) => ({
  id,
  name,
  type: 'n8n-nodes-base.respondToWebhook',
  typeVersion: 1.1,
  position,
  parameters: {
    respondWith: 'json',
    responseBody: `={{ JSON.stringify(${bodyExpression}) }}`,
    options: { responseCode: code },
  },
});

const http = (id, name, position, { method, url, body, headers = crmHeaders, extra = {} }) => ({
  id,
  name,
  type: 'n8n-nodes-base.httpRequest',
  typeVersion: 4.2,
  position,
  parameters: {
    method,
    url,
    ...headers,
    ...(body
      ? { sendBody: true, specifyBody: 'json', jsonBody: `={{ JSON.stringify(${body}) }}` }
      : {}),
    options: { timeout: 10000 },
  },
  ...extra,
});

const SHEET_COLUMNS = [
  'submitted_at',
  'name',
  'email',
  'company',
  'phone',
  'budget',
  'source',
  'message',
  'crm_id',
];

const slackLeadMessage = `(() => {
  const c = ${UPSERT}.contact;
  const money = '$' + Number(c.budget).toLocaleString('en-US');
  return {
    text: 'High-value lead: ' + c.name + (c.company ? ' (' + c.company + ')' : '') + ', budget ' + money,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: ':moneybag: New high-value lead' } },
      { type: 'section', fields: [
        { type: 'mrkdwn', text: '*Name*\\n' + c.name },
        { type: 'mrkdwn', text: '*Company*\\n' + (c.company || '-') },
        { type: 'mrkdwn', text: '*Budget*\\n' + money },
        { type: 'mrkdwn', text: '*Email*\\n' + c.email },
      ] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Source: ' + (c.source || '-') + ' · CRM #' + c.id }] },
    ],
  };
})()`;

export function buildMainWorkflow() {
  const nodes = [
    {
      id: 'a1000000-0000-4000-8000-000000000001',
      name: 'Lead webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      position: [0, 300],
      webhookId: '6f1d3c2a-4b5e-4f60-9a7b-8c9d0e1f2a3b',
      parameters: { httpMethod: 'POST', path: 'lead', responseMode: 'responseNode', options: {} },
    },
    ifNode(
      'a1000000-0000-4000-8000-000000000002',
      'Token valid?',
      [220, 300],
      "!!$env.LEAD_WEBHOOK_TOKEN && $json.headers['x-lead-token'] === $env.LEAD_WEBHOOK_TOKEN",
    ),
    respond(
      'a1000000-0000-4000-8000-000000000003',
      'Respond 401',
      [440, 500],
      401,
      "{ status: 'unauthorized' }",
    ),
    {
      id: 'a1000000-0000-4000-8000-000000000004',
      name: 'Validate & normalize',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [440, 300],
      parameters: {
        mode: 'runOnceForEachItem',
        jsCode: `${codeSource('validate-lead.js')}\n\nreturn { json: { ...validateLead($json.body), receivedAt: new Date().toISOString() } };\n`,
      },
    },
    ifNode('a1000000-0000-4000-8000-000000000005', 'Valid lead?', [660, 300], '$json.valid'),
    respond(
      'a1000000-0000-4000-8000-000000000006',
      'Respond 422',
      [880, 500],
      422,
      "{ status: 'rejected', errors: $json.errors }",
    ),
    http('a1000000-0000-4000-8000-000000000007', 'CRM: upsert contact', [880, 300], {
      method: 'PUT',
      url: `${CRM}/api/contacts`,
      body: '$json.lead',
      extra: { ...RETRY, onError: 'continueErrorOutput' },
    }),
    ifNode(
      'a1000000-0000-4000-8000-000000000008',
      'New or unfinished?',
      [1100, 300],
      '$json.claimed',
    ),
    respond(
      'a1000000-0000-4000-8000-000000000009',
      'Respond duplicate',
      [1320, 480],
      200,
      "{ status: 'duplicate', contactId: $json.contact.id }",
    ),
    {
      id: 'a1000000-0000-4000-8000-000000000010',
      name: 'Google Sheets: append or update',
      type: 'n8n-nodes-base.googleSheets',
      typeVersion: 4.5,
      position: [1320, 300],
      parameters: {
        authentication: 'oAuth2',
        resource: 'sheet',
        operation: 'appendOrUpdate',
        documentId: { __rl: true, mode: 'id', value: '={{ $env.GOOGLE_SHEET_ID }}' },
        sheetName: { __rl: true, mode: 'name', value: 'Leads' },
        columns: {
          mappingMode: 'defineBelow',
          value: {
            submitted_at: "={{ $('Validate & normalize').first().json.receivedAt }}",
            name: '={{ $json.contact.name }}',
            email: '={{ $json.contact.email }}',
            company: "={{ $json.contact.company ?? '' }}",
            phone: "={{ $json.contact.phone ?? '' }}",
            budget: "={{ $json.contact.budget ?? '' }}",
            source: "={{ $json.contact.source ?? '' }}",
            message: "={{ $json.contact.message ?? '' }}",
            crm_id: '={{ $json.contact.id }}',
          },
          matchingColumns: ['email'],
          schema: SHEET_COLUMNS.map((column) => ({
            id: column,
            displayName: column,
            required: false,
            defaultMatch: false,
            display: true,
            type: 'string',
            canBeUsedToMatch: true,
          })),
        },
        options: {},
      },
      ...RETRY,
      onError: 'continueErrorOutput',
    },
    ifNode('a1000000-0000-4000-8000-000000000011', 'High value?', [1540, 300], HIGH_VALUE),
    http('a1000000-0000-4000-8000-000000000012', 'Slack: high-value alert', [1760, 160], {
      method: 'POST',
      url: '={{ $env.SLACK_WEBHOOK_URL }}',
      headers: {},
      body: slackLeadMessage,
      extra: { ...RETRY, onError: 'continueErrorOutput' },
    }),
    http('a1000000-0000-4000-8000-000000000013', 'CRM: mark synced', [1980, 300], {
      method: 'POST',
      url: `=${CRM.slice(1)}/api/contacts/{{ ${UPSERT}.contact.id }}/synced`,
      extra: { ...RETRY, onError: 'continueErrorOutput' },
    }),
    respond(
      'a1000000-0000-4000-8000-000000000014',
      'Respond accepted',
      [2200, 300],
      200,
      `{ status: 'accepted', contactId: ${UPSERT}.contact.id, created: ${UPSERT}.created, highValue: ${HIGH_VALUE} }`,
    ),
    // ---- error branch: every external call above routes its final failure here ----
    http('a1000000-0000-4000-8000-000000000015', 'Log failure to CRM', [1320, 760], {
      method: 'POST',
      url: `${CRM}/api/errors`,
      body: `{ workflow: $workflow.name, stage: $prevNode.name, message: String(($json.error && $json.error.message) || $json.error || 'unknown error').slice(0, 1000), executionId: $execution.id, leadEmail: (${LEAD} || {}).email || null }`,
      extra: {
        retryOnFail: true,
        maxTries: 2,
        waitBetweenTries: 1000,
        onError: 'continueRegularOutput',
      },
    }),
    http('a1000000-0000-4000-8000-000000000016', 'Slack: failure alert', [1540, 760], {
      method: 'POST',
      url: '={{ $env.SLACK_WEBHOOK_URL }}',
      headers: {},
      body: `{ text: ':rotating_light: Lead automation failed at "' + ($json.stage || 'an external call') + '" for ' + ((${LEAD} || {}).email || 'unknown lead') + '. The sender was asked to retry; details are in the CRM error log.' }`,
      extra: {
        retryOnFail: true,
        maxTries: 2,
        waitBetweenTries: 1000,
        onError: 'continueRegularOutput',
      },
    }),
    respond(
      'a1000000-0000-4000-8000-000000000017',
      'Respond 502',
      [1760, 760],
      502,
      "{ status: 'error', retryable: true, message: 'The lead could not be processed. Please retry.' }",
    ),
  ];

  const to = (node, index = 0) => ({ node, type: 'main', index });
  const connections = {
    'Lead webhook': { main: [[to('Token valid?')]] },
    'Token valid?': { main: [[to('Validate & normalize')], [to('Respond 401')]] },
    'Validate & normalize': { main: [[to('Valid lead?')]] },
    'Valid lead?': { main: [[to('CRM: upsert contact')], [to('Respond 422')]] },
    'CRM: upsert contact': { main: [[to('New or unfinished?')], [to('Log failure to CRM')]] },
    'New or unfinished?': {
      main: [[to('Google Sheets: append or update')], [to('Respond duplicate')]],
    },
    'Google Sheets: append or update': { main: [[to('High value?')], [to('Log failure to CRM')]] },
    'High value?': { main: [[to('Slack: high-value alert')], [to('CRM: mark synced')]] },
    'Slack: high-value alert': { main: [[to('CRM: mark synced')], [to('Log failure to CRM')]] },
    'CRM: mark synced': { main: [[to('Respond accepted')], [to('Log failure to CRM')]] },
    'Log failure to CRM': { main: [[to('Slack: failure alert')]] },
    'Slack: failure alert': { main: [[to('Respond 502')]] },
  };

  return {
    id: MAIN_ID,
    name: 'Lead intake: validate, dedupe, sheet, CRM, Slack',
    active: false,
    nodes,
    connections,
    settings: {
      executionOrder: 'v1',
      errorWorkflow: ERROR_ID,
      saveDataErrorExecution: 'all',
      saveDataSuccessExecution: 'all',
      saveManualExecutions: true,
      callerPolicy: 'workflowsFromSameOwner',
    },
    pinData: {},
    tags: [],
  };
}

export function buildErrorWorkflow() {
  return {
    id: ERROR_ID,
    name: 'Lead intake: error handler',
    active: false,
    nodes: [
      {
        id: 'b2000000-0000-4000-8000-000000000001',
        name: 'Error Trigger',
        type: 'n8n-nodes-base.errorTrigger',
        typeVersion: 1,
        position: [0, 300],
        parameters: {},
      },
      {
        id: 'b2000000-0000-4000-8000-000000000002',
        name: 'Format error',
        type: 'n8n-nodes-base.code',
        typeVersion: 2,
        position: [220, 300],
        parameters: {
          mode: 'runOnceForEachItem',
          jsCode: `${codeSource('format-error.js')}\n\nreturn { json: formatError($json) };\n`,
        },
      },
      http('b2000000-0000-4000-8000-000000000003', 'Log to CRM', [440, 300], {
        method: 'POST',
        url: `${CRM}/api/errors`,
        body: '{ workflow: $json.workflow, stage: $json.stage, message: $json.message, executionId: $json.executionId }',
        extra: { ...RETRY, onError: 'continueRegularOutput' },
      }),
      http('b2000000-0000-4000-8000-000000000004', 'Slack: alert', [660, 300], {
        method: 'POST',
        url: '={{ $env.SLACK_WEBHOOK_URL }}',
        headers: {},
        body: "$('Format error').first().json.slack",
        extra: { ...RETRY, onError: 'continueRegularOutput' },
      }),
    ],
    connections: {
      'Error Trigger': { main: [[{ node: 'Format error', type: 'main', index: 0 }]] },
      'Format error': { main: [[{ node: 'Log to CRM', type: 'main', index: 0 }]] },
      'Log to CRM': { main: [[{ node: 'Slack: alert', type: 'main', index: 0 }]] },
    },
    settings: { executionOrder: 'v1' },
    pinData: {},
    tags: [],
  };
}

export const OUTPUTS = {
  'workflows/lead-intake.json': buildMainWorkflow,
  'workflows/error-handler.json': buildErrorWorkflow,
};

export const render = (build) => `${JSON.stringify(build(), null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = false;
  for (const [file, build] of Object.entries(OUTPUTS)) {
    const target = path.join(root, file);
    const next = render(build);
    if (check) {
      let current = '';
      try {
        current = readFileSync(target, 'utf8');
      } catch {
        /* missing */
      }
      if (current !== next) {
        console.error(`${file} is out of date: run npm run build:workflows`);
        stale = true;
      }
    } else {
      writeFileSync(target, next);
      console.log(`wrote ${file}`);
    }
  }
  if (stale) process.exit(1);
}
