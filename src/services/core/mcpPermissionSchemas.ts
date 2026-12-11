/**
 * Permission schemas for an MCP server, generated from its tool list.
 *
 * Every tool call is a POST to one endpoint, so only the tool name in the body
 * tells what a request does. The server's `readOnlyHint` marks sort the tools
 * into a read and a write permission. A wrong split is worse than none, so
 * nothing is generated unless the server marks every tool.
 */

import { buildMcpSchemas } from '@imbue-ai/detent';
import { z } from 'zod';
import type { ApiCredentials } from '../../apiCredentials/base.js';
import { runCapturedAsync, type CurlResult } from '../../curl.js';
import {
  buildMcpInitializeCurlArguments,
  buildMcpRequestCurlArguments,
  parseMcpResponseBody,
} from './remoteMcp.js';

export class McpToolListError extends Error {
  constructor(detail: string) {
    super(`Could not read the tool list of the MCP server: ${detail}`);
    this.name = 'McpToolListError';
  }
}

/** Thrown when the tool list does not say enough to sort the tools into reads and writes. */
export class McpToolMarksInsufficientError extends Error {
  constructor(detail: string) {
    super(`Cannot tell which tools of the MCP server only read: ${detail}`);
    this.name = 'McpToolMarksInsufficientError';
  }
}

export interface McpTool {
  readonly name: string;
  /** Undefined when the server does not say. */
  readonly isReadOnly: boolean | undefined;
}

const ToolsListResponseSchema = z.object({
  result: z.object({
    tools: z.array(
      z.object({
        name: z.string().min(1),
        annotations: z.object({ readOnlyHint: z.boolean().nullish() }).nullish(),
      })
    ),
    nextCursor: z.string().nullish(),
  }),
});

const ErrorResponseSchema = z.object({ error: z.object({ message: z.string() }) });

/** The tools in a `tools/list` response. */
export function parseMcpTools(responseBody: string): readonly McpTool[] {
  const message = parseMcpResponseBody(responseBody);
  const parsed = ToolsListResponseSchema.safeParse(message);
  if (!parsed.success) {
    const error = ErrorResponseSchema.safeParse(message);
    throw new McpToolListError(
      error.success ? error.data.error.message : 'its answer holds no tool list.'
    );
  }
  // A list that goes on over more pages is refused, not followed. Servers
  // rarely page their tools (the SDKs return them all at once by default), so
  // following pages is left out until a server needs it.
  if (parsed.data.result.nextCursor) {
    throw new McpToolListError('it lists its tools over several pages.');
  }
  return parsed.data.result.tools.map((tool) => ({
    name: tool.name,
    isReadOnly: tool.annotations?.readOnlyHint ?? undefined,
  }));
}

async function sendMcpRequest(
  apiCredentials: ApiCredentials,
  curlArguments: readonly string[]
): Promise<CurlResult> {
  return runCapturedAsync(await apiCredentials.injectIntoCurlCall(['-s', ...curlArguments]), 30);
}

/**
 * Open an MCP session, which some servers insist on before they list their
 * tools. Returns the curl arguments that later requests of the session carry:
 * the session id header when the server issued one, nothing otherwise.
 */
async function openMcpSession(
  apiCredentials: ApiCredentials,
  mcpEndpoint: string
): Promise<readonly string[]> {
  // Only the response headers are of interest, hence `-D - -o /dev/null`.
  const { stdout: responseHeaders } = await sendMcpRequest(apiCredentials, [
    '-D',
    '-',
    '-o',
    '/dev/null',
    ...buildMcpInitializeCurlArguments(mcpEndpoint),
  ]);
  const sessionId = /^mcp-session-id:[ \t]*([\x21-\x7e]+)[ \t]*\r?$/im.exec(responseHeaders)?.[1];
  if (sessionId === undefined) {
    return [];
  }
  const sessionCurlArguments = ['-H', `Mcp-Session-Id: ${sessionId}`];
  await sendMcpRequest(apiCredentials, [
    ...sessionCurlArguments,
    ...buildMcpRequestCurlArguments(mcpEndpoint, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  ]);
  return sessionCurlArguments;
}

/** The tools the server lists. */
export async function fetchMcpTools(
  apiCredentials: ApiCredentials,
  mcpEndpoint: string
): Promise<readonly McpTool[]> {
  const sessionCurlArguments = await openMcpSession(apiCredentials, mcpEndpoint);
  // `-w` appends the HTTP status as the last line of the output.
  const { returncode, stdout } = await sendMcpRequest(apiCredentials, [
    '-w',
    '\n%{http_code}',
    ...sessionCurlArguments,
    ...buildMcpRequestCurlArguments(mcpEndpoint, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    }),
  ]);
  if (returncode !== 0) {
    throw new McpToolListError('it did not answer.');
  }
  const separatorIndex = stdout.lastIndexOf('\n');
  if (stdout.slice(separatorIndex + 1) === '401') {
    throw new McpToolListError('it rejected the stored credentials (HTTP 401).');
  }
  return parseMcpTools(stdout.slice(0, separatorIndex));
}

function ensureToolMarksAreSufficient(tools: readonly McpTool[]): void {
  if (tools.length === 0) {
    throw new McpToolMarksInsufficientError('it lists no tools.');
  }
  if (new Set(tools.map(({ name }) => name)).size !== tools.length) {
    throw new McpToolMarksInsufficientError('it lists a tool more than once.');
  }
  const unmarkedNames = tools
    .filter((tool) => tool.isReadOnly === undefined)
    .map(({ name }) => name);
  if (unmarkedNames.length > 0) {
    throw new McpToolMarksInsufficientError(
      `${String(unmarkedNames.length)} of its ${String(tools.length)} tools carry no \`readOnlyHint\` ` +
        `(${unmarkedNames.join(', ')}).`
    );
  }
}

/**
 * The schemas Detent builds for an MCP server: `-api`, `-session`, `-read-all`
 * (the tools marked as read-only) and `-write-all` (the other tools). Throws
 * `McpToolMarksInsufficientError` unless every tool is marked.
 */
export function buildMcpPermissionSchemas(
  serviceName: string,
  mcpEndpoint: string,
  tools: readonly McpTool[]
): Record<string, object> {
  ensureToolMarksAreSufficient(tools);
  return buildMcpSchemas({
    serviceName,
    endpoint: mcpEndpoint,
    readOnlyTools: tools.filter((tool) => tool.isReadOnly === true).map(({ name }) => name),
    otherTools: tools.filter((tool) => tool.isReadOnly === false).map(({ name }) => name),
  });
}
