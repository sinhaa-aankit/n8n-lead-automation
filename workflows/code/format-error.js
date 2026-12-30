// Source of the "Format error" Code node in workflows/error-handler.json.
// Input is what n8n's Error Trigger emits for a failed production execution.

export function formatError(data) {
  const execution = (data && data.execution) || {};
  const workflow = (data && data.workflow) || {};
  const error = execution.error || {};
  const message = String(error.message || 'Unknown error').slice(0, 1000);
  const stage = execution.lastNodeExecuted || (error.node && error.node.name) || 'unknown';

  return {
    workflow: workflow.name || 'unknown workflow',
    stage,
    message,
    executionId: execution.id != null ? String(execution.id) : null,
    slack: {
      text: `Lead automation failed at "${stage}": ${message}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `:rotating_light: *Lead automation failed*\n*Workflow:* ${workflow.name || 'unknown'}\n*Step:* ${stage}\n*Error:* ${message}`,
          },
        },
        ...(execution.url
          ? [
              {
                type: 'context',
                elements: [
                  { type: 'mrkdwn', text: `<${execution.url}|Open the execution in n8n>` },
                ],
              },
            ]
          : []),
      ],
    },
  };
}
