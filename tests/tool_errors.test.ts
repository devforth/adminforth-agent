import { ToolInvocationError } from 'langchain';
import { createMcpToolsMiddleware } from '../llm/middleware/mcpToolsMiddleware.js';

async function failToolCall(error: unknown) {
  const events: any[] = [];
  const middleware = createMcpToolsMiddleware({}, { config: { resources: [] } } as any);
  const message = await (middleware as any).wrapToolCall(
    {
      toolCall: { id: 'c1', name: 'get_resource', args: { resourceId: 5 } },
      state: { messages: [] },
      runtime: { context: { emit: (event: unknown) => events.push(event), sequenceDebugSink: { handleToolCallEvent() {} } } },
    },
    async () => { throw error; },
  );

  return { content: message.content as string, event: events.at(-1).data };
}

describe('errors of tool calls', () => {
  it('gives the model and the browser the reason of wrong arguments without a stack', async () => {
    const cause = new Error('Received tool input did not match expected schema');
    const { content, event } = await failToolCall(new ToolInvocationError(cause, { id: 'c1', name: 'get_resource', args: { resourceId: 5 } }));

    expect(content).toBe('Error: Received tool input did not match expected schema');
    expect(event.error).toContain('did not match expected schema');
    expect(event.error).not.toContain('tool_errors.test');
  });

  it('keeps the message of other errors', async () => {
    expect((await failToolCall(new Error('Too slow'))).content).toBe('Error: Too slow');
    expect((await failToolCall('plain text')).content).toBe('Error: plain text');
  });
});
