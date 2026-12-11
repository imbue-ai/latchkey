/**
 * Permission schemas for an MCP server, generated from its tool list and shaped
 * like the ones Detent ships for the built-in MCP services.
 *
 * Every tool call is a POST to one endpoint, so only the tool name in the body
 * tells what a request does. The server's `readOnlyHint` marks sort the tools
 * into a read and a write permission. A wrong split is worse than none, so
 * nothing is generated unless the server marks every tool.
 */

import { z } from 'zod';
import type { ApiCredentials } from '../../apiCredentials/base.js';
import { runCapturedAsync } from '../../curl.js';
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

export interface McpToolsPage {
  readonly tools: readonly McpTool[];
  /** Present when the server has more tools to list. */
  readonly nextCursor?: string;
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

/** Read one page of a `tools/list` response. */
export function parseMcpToolsPage(responseBody: string): McpToolsPage {
  const message = parseMcpResponseBody(responseBody);
  const parsed = ToolsListResponseSchema.safeParse(message);
  if (!parsed.success) {
    const error = ErrorResponseSchema.safeParse(message);
    if (error.success) {
      throw new McpToolListError(error.data.error.message);
    }
    throw new McpToolListError(
      responseBody.trim() === '' ? 'it did not answer.' : 'its answer holds no tool list.'
    );
  }
  const { tools, nextCursor } = parsed.data.result;
  return {
    tools: tools.map((tool) => ({
      name: tool.name,
      isReadOnly: tool.annotations?.readOnlyHint ?? undefined,
    })),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

async function sendMcpRequest(
  apiCredentials: ApiCredentials,
  curlArguments: readonly string[]
): Promise<string> {
  const allCurlArguments = await apiCredentials.injectIntoCurlCall(['-s', ...curlArguments]);
  return (await runCapturedAsync(allCurlArguments, 30)).stdout;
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
  const responseHeaders = await sendMcpRequest(apiCredentials, [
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

// Far more pages than a server has; stops one that never ends its list.
const MAXIMUM_TOOL_LIST_PAGES = 50;

async function fetchMcpToolPages(
  apiCredentials: ApiCredentials,
  mcpEndpoint: string,
  sessionCurlArguments: readonly string[],
  cursor?: string,
  pagesLeft = MAXIMUM_TOOL_LIST_PAGES
): Promise<readonly McpTool[]> {
  if (pagesLeft === 0) {
    throw new McpToolListError('it keeps listing more pages.');
  }
  // `-w` appends the HTTP status as the last line of the output.
  const response = await sendMcpRequest(apiCredentials, [
    '-w',
    '\n%{http_code}',
    ...sessionCurlArguments,
    ...buildMcpRequestCurlArguments(mcpEndpoint, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: cursor === undefined ? {} : { cursor },
    }),
  ]);
  const separatorIndex = response.lastIndexOf('\n');
  if (response.slice(separatorIndex + 1) === '401') {
    throw new McpToolListError('it rejected the stored credentials (HTTP 401).');
  }
  const page = parseMcpToolsPage(response.slice(0, Math.max(separatorIndex, 0)));
  if (page.nextCursor === undefined) {
    return page.tools;
  }
  return [
    ...page.tools,
    ...(await fetchMcpToolPages(
      apiCredentials,
      mcpEndpoint,
      sessionCurlArguments,
      page.nextCursor,
      pagesLeft - 1
    )),
  ];
}

/** All the tools the server lists, following its pages. */
export async function fetchMcpTools(
  apiCredentials: ApiCredentials,
  mcpEndpoint: string
): Promise<readonly McpTool[]> {
  const sessionCurlArguments = await openMcpSession(apiCredentials, mcpEndpoint);
  return fetchMcpToolPages(apiCredentials, mcpEndpoint, sessionCurlArguments);
}

// The messages every MCP client needs, whatever tools it may call. The same
// list as in Detent's built-in `-session` schemas.
const SESSION_METHODS = [
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'ping',
  'tools/list',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'resources/subscribe',
  'resources/unsubscribe',
  'completion/complete',
  'logging/setLevel',
] as const;

const SESSION_BODY = {
  type: 'object',
  properties: { method: { enum: SESSION_METHODS } },
  required: ['method'],
};

function buildToolCallBody(toolNames: readonly string[]): object {
  return {
    type: 'object',
    properties: {
      method: { const: 'tools/call' },
      params: {
        type: 'object',
        properties: { name: { enum: toolNames } },
        required: ['name'],
      },
    },
    required: ['method', 'params'],
  };
}

// Some servers redirect a call to a path beneath their endpoint (Superhuman
// Docs: `<endpoint>/docs/<id>`), so those paths match too. Their segments are
// plain names, which a server cannot resolve to another path (`..`, an encoded
// slash). An endpoint at the root has the whole host beneath it, so it only
// matches itself.
function buildEndpointPathPattern(endpointPath: string): string {
  const path = endpointPath.replace(/\/+$/, '');
  if (path === '') {
    return '^/?$';
  }
  return `^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/[A-Za-z0-9_-]+)*/?$`;
}

function describeTools(toolNames: readonly string[]): string {
  return toolNames.length === 0 ? 'none' : `${String(toolNames.length)} (${toolNames.join(', ')})`;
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
 * Four schemas, named after the service: `-api`, `-session`, `-read-all` and
 * `-write-all`. Throws `McpToolMarksInsufficientError` unless every tool is marked.
 */
export function buildMcpPermissionSchemas(
  serviceName: string,
  mcpEndpoint: string,
  tools: readonly McpTool[]
): Record<string, object> {
  ensureToolMarksAreSufficient(tools);
  const readToolNames = tools.filter((tool) => tool.isReadOnly === true).map(({ name }) => name);
  const writeToolNames = tools.filter((tool) => tool.isReadOnly === false).map(({ name }) => name);

  const { hostname, port, protocol, pathname } = new URL(mcpEndpoint);
  const path = { type: 'string', pattern: buildEndpointPathPattern(pathname) };
  const buildSchema = (comment: string, parsedBody: object): object => ({
    $comment: comment,
    properties: { method: { const: 'POST' }, path, parsedBody },
    required: ['method', 'path', 'parsedBody'],
  });
  // An empty `enum` is not a valid schema, so a group without tools is left
  // with the session messages only.
  const buildToolsSchema = (comment: string, toolNames: readonly string[]): object =>
    buildSchema(comment, {
      type: 'object',
      anyOf: [SESSION_BODY, ...(toolNames.length > 0 ? [buildToolCallBody(toolNames)] : [])],
    });

  return {
    // A host can hold several MCP servers, on other ports or paths, so the
    // port and the path are part of what identifies this one.
    [`${serviceName}-api`]: {
      $comment: `Identifies requests to the ${serviceName} MCP server (${mcpEndpoint}).`,
      properties: {
        domain: { const: hostname },
        port: { const: port === '' ? (protocol === 'https:' ? 443 : 80) : Number(port) },
        path,
      },
      required: ['domain', 'port', 'path'],
    },
    [`${serviceName}-session`]: buildSchema(
      'Open and maintain an MCP session: initialize, list tools/prompts/resources, ping, and ' +
        'send notifications. Required for any MCP client to function.',
      SESSION_BODY
    ),
    [`${serviceName}-read-all`]: buildToolsSchema(
      `Run the tools the server marks as read-only: ${describeTools(readToolNames)}. The marks ` +
        "are the server's own and are not verified. Plus the MCP session handshake.",
      readToolNames
    ),
    [`${serviceName}-write-all`]: buildToolsSchema(
      `Run the tools the server marks as not read-only: ${describeTools(writeToolNames)}. ` +
        'Plus the MCP session handshake.',
      writeToolNames
    ),
  };
}
