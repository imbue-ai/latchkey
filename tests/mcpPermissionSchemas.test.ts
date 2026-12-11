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
  parseMcpToolsPage,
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

describe('parseMcpToolsPage', () => {
  it('reads the names and the read-only marks', () => {
    const page = parseMcpToolsPage(
      toolsListResponse([
        { name: 'list_items', annotations: { readOnlyHint: true } },
        { name: 'delete_item', annotations: { readOnlyHint: false, destructiveHint: true } },
        { name: 'unmarked_with_annotations', annotations: { title: 'Unmarked' } },
        { name: 'unmarked' },
      ])
    );

    expect(page).toEqual({
      tools: [
        { name: 'list_items', isReadOnly: true },
        { name: 'delete_item', isReadOnly: false },
        { name: 'unmarked_with_annotations', isReadOnly: undefined },
        { name: 'unmarked', isReadOnly: undefined },
      ],
    });
  });

  it('reads a response sent as an event stream, and the cursor of the next page', () => {
    const body = `event: message\ndata: ${toolsListResponse([{ name: 'list_items' }], 'page-2')}\n\n`;

    expect(parseMcpToolsPage(body).nextCursor).toBe('page-2');
  });

  it('takes an empty cursor as the end of the list', () => {
    const body = toolsListResponse([{ name: 'list_items' }], '');

    expect(parseMcpToolsPage(body).nextCursor).toBeUndefined();
  });

  it("reports the server's error message", () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'No.' } });

    expect(() => parseMcpToolsPage(body)).toThrow(new McpToolListError('No.'));
  });

  it.each(['', 'Unauthorized', '{"result": {}}'])(
    'rejects a response without tools: %j',
    (body) => {
      expect(() => parseMcpToolsPage(body)).toThrow(McpToolListError);
    }
  );
});

describe('fetchMcpTools', () => {
  afterEach(() => {
    resetAsyncSubprocessRunner();
  });

  interface ObservedRequest {
    readonly method: string;
    readonly cursor?: string;
    readonly arguments: readonly string[];
  }

  /** A server that answers `initialize` with the given headers and lists its tools over two pages. */
  function stubServer(initializeResponseHeaders: string): readonly ObservedRequest[] {
    const observedRequests: ObservedRequest[] = [];
    setAsyncSubprocessRunner((args) => {
      const payload = JSON.parse(args[args.indexOf('-d') + 1]!) as {
        method: string;
        params?: { cursor?: string };
      };
      observedRequests.push({
        method: payload.method,
        cursor: payload.params?.cursor,
        arguments: args,
      });
      const firstPage = toolsListResponse(
        [{ name: 'list_items', annotations: { readOnlyHint: true } }],
        'next'
      );
      const secondPage = toolsListResponse([
        { name: 'delete_item', annotations: { readOnlyHint: false } },
      ]);
      const answers: Record<string, string> = {
        initialize: initializeResponseHeaders,
        'notifications/initialized': '',
        'tools/list': `${payload.params?.cursor === undefined ? firstPage : secondPage}\n200`,
      };
      return Promise.resolve({
        returncode: 0,
        stdout: Buffer.from(answers[payload.method] ?? ''),
        stderr: '',
      });
    });
    return observedRequests;
  }

  it('follows the pages, sending the credentials with each request', async () => {
    const observedRequests = stubServer('HTTP/2 200\r\ncontent-type: application/json\r\n\r\n');

    const tools = await fetchMcpTools(new AuthorizationBearer('token-1'), MCP_ENDPOINT);

    expect(tools).toEqual([
      { name: 'list_items', isReadOnly: true },
      { name: 'delete_item', isReadOnly: false },
    ]);
    expect(observedRequests.map(({ method, cursor }) => [method, cursor])).toEqual([
      ['initialize', undefined],
      ['tools/list', undefined],
      ['tools/list', 'next'],
    ]);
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
      'tools/list',
    ]);
    for (const request of observedRequests.slice(1)) {
      expect(request.arguments).toContain('Mcp-Session-Id: session-1');
    }
  });

  it('gives up on a server that never ends its list', async () => {
    setAsyncSubprocessRunner(() =>
      Promise.resolve({
        returncode: 0,
        stdout: Buffer.from(`${toolsListResponse([{ name: 'list_items' }], 'again')}\n200`),
        stderr: '',
      })
    );

    await expect(fetchMcpTools(new AuthorizationBearer('token-1'), MCP_ENDPOINT)).rejects.toThrow(
      'it keeps listing more pages.'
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
  it('names four schemas after the service', () => {
    const schemas = buildMcpPermissionSchemas('my-mcp', MCP_ENDPOINT, TOOLS);

    expect(Object.keys(schemas)).toEqual([
      'my-mcp-api',
      'my-mcp-session',
      'my-mcp-read-all',
      'my-mcp-write-all',
    ]);
    expect(schemas['my-mcp-api']).toEqual({
      $comment: 'Identifies requests to the my-mcp MCP server (https://mcp.example.com/mcp).',
      properties: {
        domain: { const: 'mcp.example.com' },
        port: { const: 443 },
        path: { type: 'string', pattern: '^/mcp(/[A-Za-z0-9_-]+)*/?$' },
      },
      required: ['domain', 'port', 'path'],
    });
  });

  it('lists the tools of each group in its comment', () => {
    const schemas = buildMcpPermissionSchemas('my-mcp', MCP_ENDPOINT, TOOLS) as Record<
      string,
      { readonly $comment: string }
    >;

    expect(schemas['my-mcp-read-all']!.$comment).toContain('2 (list_items, get_item)');
    expect(schemas['my-mcp-write-all']!.$comment).toContain('1 (delete_item)');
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
});

describe('the generated schemas, as permission rules', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-mcp-schemas-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function buildPostRequest(url: string, body: object): Request {
    return parseCurlArgs([
      '-X',
      'POST',
      '-H',
      'Content-Type: application/json',
      '-d',
      JSON.stringify(body),
      url,
    ]);
  }

  function isPermitted(
    allowed: readonly string[],
    body: object,
    options: {
      readonly endpoint?: string;
      /** Where the request goes. The endpoint, unless given. */
      readonly url?: string;
      readonly tools?: readonly McpTool[];
    } = {}
  ): Promise<boolean> {
    const endpoint = options.endpoint ?? MCP_ENDPOINT;
    writeFileSync(
      join(tempDir, 'my-mcp.json'),
      JSON.stringify({
        schemas: buildMcpPermissionSchemas('my-mcp', endpoint, options.tools ?? TOOLS),
      })
    );
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({ include: ['my-mcp.json'], rules: [{ 'my-mcp-api': allowed }] })
    );
    return checkPermission(buildPostRequest(options.url ?? endpoint, body), configPath);
  }

  const toolCall = (name: string): object => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: {} },
  });
  const toolsList = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

  it('lets read-all run the read-only tools and the session messages only', async () => {
    expect(await isPermitted(['my-mcp-read-all'], toolCall('list_items'))).toBe(true);
    expect(await isPermitted(['my-mcp-read-all'], toolCall('get_item'))).toBe(true);
    expect(await isPermitted(['my-mcp-read-all'], toolsList)).toBe(true);
    expect(await isPermitted(['my-mcp-read-all'], toolCall('delete_item'))).toBe(false);
    expect(await isPermitted(['my-mcp-read-all'], toolCall('added_later'))).toBe(false);
  });

  it('lets write-all run the other tools and the session messages only', async () => {
    expect(await isPermitted(['my-mcp-write-all'], toolCall('delete_item'))).toBe(true);
    expect(await isPermitted(['my-mcp-write-all'], toolsList)).toBe(true);
    expect(await isPermitted(['my-mcp-write-all'], toolCall('list_items'))).toBe(false);
  });

  it('lets session run no tool', async () => {
    expect(await isPermitted(['my-mcp-session'], toolsList)).toBe(true);
    expect(await isPermitted(['my-mcp-session'], toolCall('list_items'))).toBe(false);
  });

  it('refuses a request that is not one well-formed message', async () => {
    const all = ['my-mcp-read-all', 'my-mcp-write-all'];

    expect(await isPermitted(all, [toolCall('list_items')])).toBe(false);
    expect(await isPermitted(all, { method: 'tools/call' })).toBe(false);
    expect(await isPermitted(all, { method: 'tools/call', params: {} })).toBe(false);
    expect(await isPermitted(all, { method: 'tools/call', params: { name: 1 } })).toBe(false);
    expect(await isPermitted(all, { method: 'sampling/createMessage' })).toBe(false);
    expect(await isPermitted(all, { params: { name: 'list_items' } })).toBe(false);
    expect(
      await checkPermission(
        parseCurlArgs([
          '-X',
          'PUT',
          '-H',
          'Content-Type: application/json',
          '-d',
          JSON.stringify(toolsList),
          MCP_ENDPOINT,
        ]),
        join(tempDir, 'permissions.json')
      )
    ).toBe(false);
  });

  it('refuses everything without a permission', async () => {
    expect(await isPermitted([], toolsList)).toBe(false);
  });

  it('matches the MCP endpoint and the plain paths beneath it', async () => {
    const readAll = ['my-mcp-read-all'];
    const call = toolCall('list_items');
    const isPermittedAt = (path: string): Promise<boolean> =>
      isPermitted(readAll, call, { url: `https://mcp.example.com${path}` });

    expect(await isPermittedAt('/mcp/')).toBe(true);
    expect(await isPermittedAt('/mcp/docs/AbC_1-2')).toBe(true);
    expect(await isPermittedAt('/other')).toBe(false);
    expect(await isPermittedAt('/mcpx')).toBe(false);
    expect(await isPermittedAt('/mcp/../other')).toBe(false);
    expect(await isPermittedAt('/mcp/a%2Fb')).toBe(false);
    expect(await isPermittedAt('/mcp/a.b')).toBe(false);
    expect(await isPermittedAt('/mcp//other')).toBe(false);
    expect(
      await isPermitted(readAll, toolCall('delete_item'), { url: `${MCP_ENDPOINT}/docs/1` })
    ).toBe(false);
  });

  it('matches nothing beneath an endpoint at the root', async () => {
    const readAll = ['my-mcp-read-all'];
    const call = toolCall('list_items');
    const endpoint = 'https://mcp.example.com/';

    expect(await isPermitted(readAll, call, { endpoint })).toBe(true);
    expect(await isPermitted(readAll, call, { endpoint, url: 'https://mcp.example.com' })).toBe(
      true
    );
    expect(
      await isPermitted(readAll, call, { endpoint, url: 'https://mcp.example.com/token' })
    ).toBe(false);
  });

  it('takes the endpoint path literally', async () => {
    const readAll = ['my-mcp-read-all'];
    const call = toolCall('list_items');
    const endpoint = 'https://mcp.example.com/api.v1/mcp';

    expect(await isPermitted(readAll, call, { endpoint })).toBe(true);
    expect(
      await isPermitted(readAll, call, { endpoint, url: 'https://mcp.example.com/apiXv1/mcp' })
    ).toBe(false);
  });

  it.each([
    ['port', 'http://localhost:3002/mcp'],
    ['path', 'http://localhost:3001/other/mcp'],
  ])(
    'tells a second server on the same host apart by its %s',
    async (_difference, secondEndpoint) => {
      const firstEndpoint = 'http://localhost:3001/mcp';
      const configPath = join(tempDir, 'permissions.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          schemas: {
            ...buildMcpPermissionSchemas('first', firstEndpoint, TOOLS),
            ...buildMcpPermissionSchemas('second', secondEndpoint, [
              { name: 'send_item', isReadOnly: false },
            ]),
          },
          rules: [{ 'first-api': ['first-read-all'] }, { 'second-api': ['second-write-all'] }],
        })
      );
      const isPermittedAt = (url: string, body: object): Promise<boolean> =>
        checkPermission(buildPostRequest(url, body), configPath);

      expect(await isPermittedAt(firstEndpoint, toolCall('list_items'))).toBe(true);
      expect(await isPermittedAt(secondEndpoint, toolCall('send_item'))).toBe(true);
      expect(await isPermittedAt(firstEndpoint, toolCall('send_item'))).toBe(false);
      expect(await isPermittedAt(secondEndpoint, toolCall('list_items'))).toBe(false);
    }
  );

  it('matches an endpoint on the default port of its protocol', async () => {
    const endpoint = 'http://mcp.example.com/mcp';

    expect(await isPermitted(['my-mcp-read-all'], toolsList, { endpoint })).toBe(true);
    expect(
      await isPermitted(['my-mcp-read-all'], toolsList, {
        endpoint,
        url: 'http://mcp.example.com:8080/mcp',
      })
    ).toBe(false);
  });

  it('leaves a group without tools with the session messages', async () => {
    const tools = [{ name: 'delete_item', isReadOnly: false }];

    expect(await isPermitted(['my-mcp-read-all'], toolsList, { tools })).toBe(true);
    expect(await isPermitted(['my-mcp-read-all'], toolCall('delete_item'), { tools })).toBe(false);
  });
});
