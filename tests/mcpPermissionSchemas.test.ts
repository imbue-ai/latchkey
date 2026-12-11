import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseCurlArgs } from '@imbue-ai/detent';
import { AuthorizationBearer } from '../src/apiCredentials/base.js';
import { resetAsyncSubprocessRunner, setAsyncSubprocessRunner } from '../src/curl.js';
import { checkPermission } from '../src/permissions.js';
import {
  buildMcpPermissionSchemas,
  fetchMcpTools,
  McpToolListError,
  McpToolMarksInsufficientError,
  parseMcpTools,
  type McpTool,
} from '../src/services/core/mcpPermissionSchemas.js';

const MCP_ENDPOINT = 'https://mcp.example.com/mcp';

const TOOLS: readonly McpTool[] = [
  { name: 'list_items', isReadOnly: true },
  { name: 'get_item', isReadOnly: true },
  { name: 'delete_item', isReadOnly: false },
];

function toolsListResponse(tools: readonly unknown[], nextCursor?: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools, nextCursor } });
}

describe('parseMcpTools', () => {
  it('reads the names and the read-only marks', () => {
    const tools = parseMcpTools(
      toolsListResponse([
        { name: 'list_items', annotations: { readOnlyHint: true } },
        { name: 'delete_item', annotations: { readOnlyHint: false, destructiveHint: true } },
        { name: 'unmarked_with_annotations', annotations: { title: 'Unmarked' } },
        { name: 'unmarked' },
      ])
    );

    expect(tools).toEqual([
      { name: 'list_items', isReadOnly: true },
      { name: 'delete_item', isReadOnly: false },
      { name: 'unmarked_with_annotations', isReadOnly: undefined },
      { name: 'unmarked', isReadOnly: undefined },
    ]);
  });

  it('reads a response sent as an event stream, taking an empty cursor as the end', () => {
    const body = `event: message\ndata: ${toolsListResponse([{ name: 'list_items' }], '')}\n\n`;

    expect(parseMcpTools(body)).toEqual([{ name: 'list_items', isReadOnly: undefined }]);
  });

  it('refuses a list that goes on over more pages', () => {
    const body = toolsListResponse([{ name: 'list_items' }], 'page-2');

    expect(() => parseMcpTools(body)).toThrow('it lists its tools over several pages.');
  });

  it("reports the server's error message", () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'No.' } });

    expect(() => parseMcpTools(body)).toThrow(new McpToolListError('No.'));
  });

  it.each(['', 'Unauthorized', '{"result": {}}'])(
    'rejects a response without tools: %j',
    (body) => {
      expect(() => parseMcpTools(body)).toThrow(McpToolListError);
    }
  );
});

describe('fetchMcpTools', () => {
  afterEach(() => {
    resetAsyncSubprocessRunner();
  });

  interface ObservedRequest {
    readonly method: string;
    readonly arguments: readonly string[];
  }

  /** A server that answers `initialize` with the given headers and lists one tool. */
  function stubServer(initializeResponseHeaders: string): readonly ObservedRequest[] {
    const observedRequests: ObservedRequest[] = [];
    setAsyncSubprocessRunner((args) => {
      const { method } = JSON.parse(args[args.indexOf('-d') + 1]!) as { method: string };
      observedRequests.push({ method, arguments: args });
      const answers: Record<string, string> = {
        initialize: initializeResponseHeaders,
        'tools/list': `${toolsListResponse([{ name: 'list_items', annotations: { readOnlyHint: true } }])}\n200`,
      };
      return Promise.resolve({
        returncode: 0,
        stdout: Buffer.from(answers[method] ?? ''),
        stderr: '',
      });
    });
    return observedRequests;
  }

  it('lists the tools, sending the credentials with each request', async () => {
    const observedRequests = stubServer('HTTP/2 200\r\ncontent-type: application/json\r\n\r\n');

    const tools = await fetchMcpTools(new AuthorizationBearer('token-1'), MCP_ENDPOINT);

    expect(tools).toEqual([{ name: 'list_items', isReadOnly: true }]);
    expect(observedRequests.map(({ method }) => method)).toEqual(['initialize', 'tools/list']);
    for (const request of observedRequests) {
      expect(request.arguments).toContain('Authorization: Bearer token-1');
      expect(request.arguments[request.arguments.length - 1]).toBe(MCP_ENDPOINT);
      expect(request.arguments.join(' ')).not.toContain('Mcp-Session-Id');
    }
  });

  it('opens a session with a server that issues a session id', async () => {
    const observedRequests = stubServer(
      'HTTP/2 200\r\ncontent-type: text/event-stream\r\nMCP-Session-ID: session-1\r\n\r\n'
    );

    await fetchMcpTools(new AuthorizationBearer('token-1'), MCP_ENDPOINT);

    expect(observedRequests.map(({ method }) => method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ]);
    for (const request of observedRequests.slice(1)) {
      expect(request.arguments).toContain('Mcp-Session-Id: session-1');
    }
  });

  it('takes nothing from a request that curl could not complete', async () => {
    setAsyncSubprocessRunner(() =>
      Promise.resolve({
        returncode: 28,
        stdout: Buffer.from(toolsListResponse([{ name: 'list_items' }])),
        stderr: '',
      })
    );

    await expect(fetchMcpTools(new AuthorizationBearer('token-1'), MCP_ENDPOINT)).rejects.toThrow(
      'it did not answer.'
    );
  });

  it('says so when the server rejects the credentials', async () => {
    setAsyncSubprocessRunner(() =>
      Promise.resolve({ returncode: 0, stdout: Buffer.from('\n401'), stderr: '' })
    );

    await expect(fetchMcpTools(new AuthorizationBearer('token-1'), MCP_ENDPOINT)).rejects.toThrow(
      'it rejected the stored credentials (HTTP 401).'
    );
  });
});

describe('buildMcpPermissionSchemas', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-mcp-schemas-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([
    ['no tools', []],
    ['a tool without the mark', [...TOOLS, { name: 'unmarked', isReadOnly: undefined }]],
    ['a tool listed twice', [...TOOLS, { name: 'get_item', isReadOnly: false }]],
  ])('generates nothing for %s', (_label, tools) => {
    expect(() => buildMcpPermissionSchemas('my-mcp', MCP_ENDPOINT, tools)).toThrow(
      McpToolMarksInsufficientError
    );
  });

  it('names the tools that carry no mark', () => {
    const tools = [...TOOLS, { name: 'unmarked', isReadOnly: undefined }];

    expect(() => buildMcpPermissionSchemas('my-mcp', MCP_ENDPOINT, tools)).toThrow(
      '1 of its 4 tools carry no `readOnlyHint` (unmarked).'
    );
  });

  /** Whether a rule that grants only the given schema permits a call of the tool. */
  function isToolPermitted(schemaName: string, toolName: string): Promise<boolean> {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        schemas: buildMcpPermissionSchemas('my-mcp', MCP_ENDPOINT, TOOLS),
        rules: [{ 'my-mcp-api': [schemaName] }],
      })
    );
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName } };
    const request = parseCurlArgs([
      '-X',
      'POST',
      '-H',
      'Content-Type: application/json',
      '-d',
      JSON.stringify(message),
      MCP_ENDPOINT,
    ]);
    return checkPermission(request, configPath);
  }

  it('puts the tools marked as read-only under read-all and the others under write-all', async () => {
    expect(await isToolPermitted('my-mcp-read-all', 'list_items')).toBe(true);
    expect(await isToolPermitted('my-mcp-read-all', 'delete_item')).toBe(false);
    expect(await isToolPermitted('my-mcp-write-all', 'delete_item')).toBe(true);
    expect(await isToolPermitted('my-mcp-write-all', 'list_items')).toBe(false);
  });
});
