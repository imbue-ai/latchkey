import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseCurlArgs } from '@imbue-ai/detent';
import {
  buildMcpPermissionSchemas,
  checkPermission,
  McpPermissionSchemasError,
  PermissionCheckError,
  withCustomPermissionCheck,
} from '../src/permissions.js';
import type { McpTool } from '../src/services/core/mcpTools.js';

function requestFromCurl(args: readonly string[]): Request {
  return parseCurlArgs(args);
}

describe('checkPermission', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-permissions-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should allow requests when no config file exists', async () => {
    const configPath = join(tempDir, 'nonexistent', 'permissions.json');

    const result = await checkPermission(
      requestFromCurl(['-X', 'GET', 'https://api.example.com/anything']),
      configPath
    );

    expect(result).toBe(true);
  });

  it('should allow requests matching a permission rule', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        schemas: {
          'example-api': {
            properties: {
              domain: { const: 'api.example.com' },
            },
            required: ['domain'],
          },
          'example-read': {
            properties: {
              method: { const: 'GET' },
            },
            required: ['method'],
          },
        },
        rules: [{ 'example-api': ['example-read'] }],
      })
    );

    const result = await checkPermission(
      requestFromCurl(['https://api.example.com/users']),
      configPath
    );

    expect(result).toBe(true);
  });

  it('should deny requests not matching any permission rule', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        schemas: {
          'example-api': {
            properties: {
              domain: { const: 'api.example.com' },
            },
            required: ['domain'],
          },
          'example-read': {
            properties: {
              method: { const: 'GET' },
            },
            required: ['method'],
          },
        },
        rules: [{ 'example-api': ['example-read'] }],
      })
    );

    const result = await checkPermission(
      requestFromCurl(['-X', 'POST', 'https://api.example.com/users']),
      configPath
    );

    expect(result).toBe(false);
  });

  it('should deny requests to unrecognized domains when rules exist', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        schemas: {
          'example-api': {
            properties: {
              domain: { const: 'api.example.com' },
            },
            required: ['domain'],
          },
          'example-read': {
            properties: {
              method: { const: 'GET' },
            },
            required: ['method'],
          },
        },
        rules: [{ 'example-api': ['example-read'] }],
      })
    );

    const result = await checkPermission(
      requestFromCurl(['https://api.other.com/something']),
      configPath
    );

    expect(result).toBe(false);
  });

  it('should throw PermissionCheckError for invalid config files', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(configPath, 'not valid json');

    await expect(
      checkPermission(requestFromCurl(['https://api.example.com/anything']), configPath)
    ).rejects.toThrow(PermissionCheckError);
  });

  it('should accept URLs without a scheme (defaulting to http://) when rules allow them', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        rules: [{ any: ['any'] }],
      })
    );

    const result = await checkPermission(requestFromCurl(['www.seznam.cz']), configPath);
    expect(result).toBe(true);
  });

  it('should throw PermissionCheckError when a rule references an unknown schema', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        rules: [{ 'non-existent-schema': ['any'] }],
      })
    );

    await expect(
      checkPermission(requestFromCurl(['https://api.example.com/anything']), configPath, true)
    ).rejects.toThrow(PermissionCheckError);
  });

  it('should allow all requests with the any/any rule', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        rules: [{ any: ['any'] }],
      })
    );

    const resultGet = await checkPermission(
      requestFromCurl(['https://api.example.com/anything']),
      configPath
    );
    const resultPost = await checkPermission(
      requestFromCurl(['-X', 'POST', '-d', '{"key":"value"}', 'https://api.other.com/resource']),
      configPath
    );

    expect(resultGet).toBe(true);
    expect(resultPost).toBe(true);
  });

  it('should expose the account metadata to schemas', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        schemas: {
          'work-account': {
            properties: {
              customMetadata: {
                properties: { account: { const: 'work@example.com' } },
                required: ['account'],
              },
            },
            required: ['customMetadata'],
          },
        },
        rules: [{ 'work-account': ['any'] }],
      })
    );
    const request = requestFromCurl(['https://api.example.com/users']);

    expect(await checkPermission(request, configPath, false, { account: 'work@example.com' })).toBe(
      true
    );
    expect(await checkPermission(request, configPath, false, { account: 'home@example.com' })).toBe(
      false
    );
    expect(await checkPermission(request, configPath)).toBe(false);
  });

  it('should deny all requests when config has empty rules', async () => {
    const configPath = join(tempDir, 'permissions.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        rules: [],
      })
    );

    const result = await checkPermission(
      requestFromCurl(['https://api.example.com/anything']),
      configPath
    );

    expect(result).toBe(false);
  });
});

describe('withCustomPermissionCheck', () => {
  const postRequest = (): Request =>
    new Request('https://api.example.com/items', { method: 'POST', body: 'payload' });

  it('returns the default check when there is no custom one', () => {
    const defaultCheck = (): Promise<boolean> => Promise.resolve(true);

    expect(withCustomPermissionCheck(defaultCheck, undefined)).toBe(defaultCheck);
  });

  it('lets the custom check and the default one both read the body', async () => {
    const seen: string[] = [];
    const check = withCustomPermissionCheck(
      async (request, configPath) => {
        seen.push(`${await request.text()} against ${configPath}`);
        return true;
      },
      async (request, metadata, defaultCheck) => {
        seen.push(`${await request.text()} for ${metadata.account ?? 'nobody'}`);
        return (await defaultCheck()) && (await defaultCheck());
      }
    );

    expect(await check(postRequest(), 'permissions.json', false, { account: 'work' })).toBe(true);
    expect(seen).toEqual([
      'payload for work',
      'payload against permissions.json',
      'payload against permissions.json',
    ]);
  });

  it('lets the custom check overrule the default one in both directions', async () => {
    const denying = withCustomPermissionCheck(
      () => Promise.resolve(true),
      async (_request, _metadata, defaultCheck) => !(await defaultCheck())
    );
    const allowing = withCustomPermissionCheck(
      () => Promise.resolve(false),
      async (_request, _metadata, defaultCheck) => !(await defaultCheck())
    );

    expect(await denying(postRequest(), 'unused', false)).toBe(false);
    expect(await allowing(postRequest(), 'unused', false)).toBe(true);
  });

  it('does not run the default check unless asked to', async () => {
    let consulted = false;
    const check = withCustomPermissionCheck(
      () => {
        consulted = true;
        return Promise.resolve(false);
      },
      () => true
    );

    expect(await check(postRequest(), 'unused', false)).toBe(true);
    expect(consulted).toBe(false);
  });

  it('passes a failure of the default check on to the custom one', async () => {
    const check = withCustomPermissionCheck(
      () => Promise.reject(new PermissionCheckError('broken config')),
      async (_request, _metadata, defaultCheck) => {
        try {
          return await defaultCheck();
        } catch (error) {
          return error instanceof PermissionCheckError;
        }
      }
    );

    expect(await check(postRequest(), 'unused', false)).toBe(true);
  });
});

describe('buildMcpPermissionSchemas', () => {
  const MCP_ENDPOINT = 'https://mcp.example.com/mcp';
  const TOOLS: readonly McpTool[] = [
    { name: 'list_items', isReadOnly: true },
    { name: 'get_item', isReadOnly: true },
    { name: 'delete_item', isReadOnly: false },
  ];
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
      McpPermissionSchemasError
    );
  });

  it('names the tools that carry no mark', () => {
    const tools = [...TOOLS, { name: 'unmarked', isReadOnly: undefined }];

    expect(() => buildMcpPermissionSchemas('my-mcp', MCP_ENDPOINT, tools)).toThrow(
      '1 of its 4 tools carry no `readOnlyHint` (unmarked).'
    );
  });

  it('generates nothing for an endpoint that Detent builds no schemas for', () => {
    expect(() =>
      buildMcpPermissionSchemas('my-mcp', `${MCP_ENDPOINT}?read_only=true`, TOOLS)
    ).toThrow(McpPermissionSchemasError);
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
