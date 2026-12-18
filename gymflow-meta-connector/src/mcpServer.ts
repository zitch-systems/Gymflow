import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ZodError } from 'zod';

import type { Config } from './config.js';
import { withAudit } from './audit.js';
import { MetaApiError } from './metaClient.js';
import { redactDeep } from './redact.js';
import { targetOf, toolsFor } from './tools/registry.js';
import { ConfirmationError, NotGymflowFlowError, ToolInputError } from './tools/writes.js';

export interface RequestMeta {
  keyFingerprint: string;
  authMethod?: string;
  ip: string | undefined;
  /** Whether this caller may use write tools (see AuthResult.canWrite). */
  canWrite: boolean;
}

export function buildMcpServer(config: Config, requestMeta: RequestMeta): McpServer {
  const server = new McpServer(
    { name: 'gymflow-meta-connector', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      // Bound validation work independently of the 256 KB HTTP body cap.
      maxToolInputElements: 10_000,
      instructions:
        'Configuration, messaging, and analytics tools for the GymFlow WhatsApp Cloud API and ' +
        'Meta Business API. No customer data (PINs, biometrics, balances, transactions, ' +
        "personal data) is ever reachable through this server — it only talks to Meta's Graph " +
        'API. Webhook subscriptions can never be changed, and no token-rotation or payment ' +
        'tools exist. ' +
        (config.readOnly || !requestMeta.canWrite
          ? 'This instance is READ-ONLY: every tool below only reads.'
          : 'This instance has WRITES enabled: tools named create_/update_/delete_/publish_/' +
            'deprecate_/send_/upload_ change or send via live Meta configuration for a ' +
            'production WhatsApp channel. Each requires a `confirm` argument restating the ' +
            'exact resource or recipient being changed. Never guess that value — if the user ' +
            'has not named the resource unambiguously, ask before calling.'),
    },
  );

  for (const tool of toolsFor(config, requestMeta.canWrite)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema.shape,
      },
      async (rawArgs: unknown) => {
        const rawInput = (rawArgs ?? {}) as Record<string, unknown>;
        // The handler throws INSIDE withAudit so a refused or failed call is
        // audited as an error, and is turned into an MCP error result outside it.
        try {
          return await withAudit(
            {
              tool: tool.name,
              ...requestMeta,
              ...(tool.write ? { write: true, target: targetOf(rawInput) } : {}),
            },
            async () => {
              const input = tool.schema.parse(rawArgs ?? {});
              const result = await tool.handler(config, input);
              return {
                content: [{ type: 'text' as const, text: JSON.stringify(redactDeep(result), null, 2) }],
              };
            },
          );
        } catch (err) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: redactDeep(safeErrorMessage(err)) }],
          };
        }
      },
    );
  }

  return server;
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof MetaApiError) {
    return `Meta API error: ${err.message}`;
  }
  if (err instanceof ZodError) {
    return `Invalid input: ${err.message}`;
  }
  if (
    err instanceof ConfirmationError ||
    err instanceof NotGymflowFlowError ||
    err instanceof ToolInputError
  ) {
    return err.message;
  }
  return 'Internal error handling this tool call.';
}
