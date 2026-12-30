// Writes the CI copies of the workflows to e2e-output/workflows/. The only change: the Google
// Sheets node becomes an HTTP Request to the mock sink with the same name, column expressions,
// retries and error output, because CI has no Google account. Every other node is the exported one.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildErrorWorkflow, buildMainWorkflow } from './build-workflows.mjs';

const unwrap = (expression) => {
  const match = /^=\{\{\s*([\s\S]*?)\s*\}\}$/.exec(expression);
  if (!match) throw new Error(`unexpected column expression: ${expression}`);
  return match[1];
};

export const SHOWCASE_ID = 'LdIntakeShowcse1';

export function toCiVariant(workflow) {
  const nodes = workflow.nodes.map((node) => {
    if (node.type !== 'n8n-nodes-base.googleSheets') return node;
    const columns = Object.entries(node.parameters.columns.value)
      .map(([column, expression]) => `${column}: ${unwrap(expression)}`)
      .join(', ');
    const { parameters: _parameters, type: _type, typeVersion: _typeVersion, ...rest } = node;
    return {
      ...rest,
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      parameters: {
        method: 'POST',
        url: '={{ $env.SHEETS_STANDIN_URL }}',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: `={{ JSON.stringify({ ${columns} }) }}`,
        options: { timeout: 10000 },
      },
    };
  });
  return { ...workflow, nodes, name: `${workflow.name} (CI)` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync('e2e-output/workflows', { recursive: true });
  writeFileSync(
    'e2e-output/workflows/lead-intake.json',
    `${JSON.stringify(toCiVariant(buildMainWorkflow()), null, 2)}\n`,
  );
  writeFileSync(
    'e2e-output/workflows/error-handler.json',
    `${JSON.stringify(buildErrorWorkflow(), null, 2)}\n`,
  );
  // The exported workflow itself, unchanged apart from its id, imported inactive so the editor
  // screenshots show the real Google Sheets node.
  writeFileSync(
    'e2e-output/workflows/lead-intake-showcase.json',
    `${JSON.stringify({ ...buildMainWorkflow(), id: SHOWCASE_ID }, null, 2)}\n`,
  );
  console.log('wrote e2e-output/workflows/');
}
