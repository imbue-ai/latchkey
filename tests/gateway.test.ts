import { EMPTY_SUCCESSFUL_CURL_RESULT, streamingCurlFrom } from './streamingCurlMock.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BUILTIN_API_CREDENTIALS_TYPES } from '../src/apiCredentials/serialization.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Command } from 'commander';
import { registerCommands, type CliDependencies } from '../src/cliCommands.js';
import {
  extractTargetUrl,
  buildCurlArguments,
  parseResponseHeaders,
  type GatewayOptions,
} from '../src/gateway/gatewayEndpoint.js';
import {
  createPermissionsOverrideJwt,
  derivePermissionsOverrideSigningKey,
  PERMISSIONS_OVERRIDE_HEADER,
} from '../src/gateway/permissionsOverride.js';
import { startGateway, type GatewayServer } from '../src/gateway/server.js';
import { runStreaming, type AsyncCurlResult, type CurlResult } from '../src/curl.js';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import { ApiCredentialStore } from '../src/apiCredentials/store.js';
import { Config } from '../src/config.js';
import {
  loadRegisteredServicesIntoServiceRegistry,
  ServiceRegistry,
} from '../src/serviceRegistry.js';
import { Service } from '../src/services/core/base.js';
import { AWS } from '../src/services/aws.js';
import { GITHUB } from '../src/services/github.js';
import { createHash } from 'node:crypto';
import { createMockService } from './mockService.js';

const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

function writeSecureFile(path: string, content: string): void {
  const storage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
  storage.writeFile(path, content);
}

// ─── Unit Tests ───────────────────────────────────────────────────────────────

describe('extractTargetUrl', () => {
  it('should extract https URL from gateway path', () => {
    expect(extractTargetUrl('/gateway/https://api.github.com/user')).toBe(
      'https://api.github.com/user'
    );
  });

  it('should extract http URL from gateway path', () => {
    expect(extractTargetUrl('/gateway/http://localhost:3000/api')).toBe(
      'http://localhost:3000/api'
    );
  });

  it('should preserve query parameters', () => {
    expect(
      extractTargetUrl('/gateway/https://api.github.com/search/repositories?q=auth&sort=stars')
    ).toBe('https://api.github.com/search/repositories?q=auth&sort=stars');
  });

  it('should return null for non-gateway paths', () => {
    expect(extractTargetUrl('/other/https://example.com')).toBeNull();
    expect(extractTargetUrl('/')).toBeNull();
    expect(extractTargetUrl('')).toBeNull();
  });

  it('should return null for non-HTTP schemes', () => {
    expect(extractTargetUrl('/gateway/ftp://example.com')).toBeNull();
    expect(extractTargetUrl('/gateway/not-a-url')).toBeNull();
  });

  it('should return null for empty target after prefix', () => {
    expect(extractTargetUrl('/gateway/')).toBeNull();
  });
});

describe('buildCurlArguments', () => {
  it('should build GET request with URL only', () => {
    const args = buildCurlArguments('GET', new Map(), 'https://api.example.com/test', null);
    expect(args).toEqual(['--globoff', 'https://api.example.com/test']);
  });

  it('should add -X for non-GET methods', () => {
    const args = buildCurlArguments('POST', new Map(), 'https://api.example.com/test', null);
    expect(args).toEqual(['--globoff', '-X', 'POST', 'https://api.example.com/test']);
  });

  it('should forward headers', () => {
    const headers = new Map([
      ['Content-Type', 'application/json'],
      ['Accept', 'application/json'],
    ]);
    const args = buildCurlArguments('GET', headers, 'https://api.example.com/test', null);
    expect(args).toContain('-H');
    expect(args).toContain('Content-Type: application/json');
    expect(args).toContain('Accept: application/json');
  });

  it('should strip hop-by-hop headers', () => {
    const headers = new Map([
      ['Content-Type', 'application/json'],
      ['Connection', 'keep-alive'],
      ['Host', 'api.example.com'],
      ['Transfer-Encoding', 'chunked'],
      ['Keep-Alive', 'timeout=5'],
    ]);
    const args = buildCurlArguments('GET', headers, 'https://api.example.com/test', null);
    expect(args).toContain('Content-Type: application/json');
    expect(args.join(' ')).not.toContain('Connection');
    expect(args.join(' ')).not.toContain('Host');
    expect(args.join(' ')).not.toContain('Transfer-Encoding');
    expect(args.join(' ')).not.toContain('Keep-Alive');
  });

  it('should strip gateway-internal headers so they cannot leak upstream', () => {
    const headers = new Map([
      ['Content-Type', 'application/json'],
      ['X-Latchkey-Gateway-Password', 'sekret'],
      ['X-Latchkey-Gateway-Permissions-Override', 'jwt-payload'],
      ['X-Latchkey-Gateway-Account', 'jou'],
      ['X-Latchkey-Gateway-No-Credentials', '1'],
    ]);
    const args = buildCurlArguments('GET', headers, 'https://api.example.com/test', null);
    expect(args).toContain('Content-Type: application/json');
    const joined = args.join('\n').toLowerCase();
    expect(joined).not.toContain('x-latchkey-gateway-password');
    expect(joined).not.toContain('x-latchkey-gateway-permissions-override');
    expect(joined).not.toContain('x-latchkey-gateway-account');
    expect(joined).not.toContain('x-latchkey-gateway-no-credentials');
    expect(joined).not.toContain('sekret');
    expect(joined).not.toContain('jwt-payload');
  });

  it('should stream the body from stdin with plain Content-Length framing', () => {
    const args = buildCurlArguments(
      'POST',
      new Map([['Content-Type', 'application/json']]),
      'https://api.example.com/test',
      5
    );
    expect(args).toEqual([
      '--globoff',
      '-X',
      'POST',
      '-H',
      'Content-Type: application/json',
      '-H',
      'Content-Length: 5',
      '-H',
      'Transfer-Encoding:',
      '-H',
      'Expect:',
      '-T',
      '-',
      'https://api.example.com/test',
    ]);
  });

  it('should state the length of the body actually read, not the announced one', () => {
    const args = buildCurlArguments(
      'POST',
      new Map([['content-length', '999']]),
      'https://api.example.com/test',
      5
    );
    expect(args).toContain('Content-Length: 5');
    expect(args).not.toContain('content-length: 999');
  });

  it('should keep the method of a GET request that has a body', () => {
    const args = buildCurlArguments('GET', new Map(), 'https://api.example.com/test', 5);
    expect(args.slice(0, 3)).toEqual(['--globoff', '-X', 'GET']);
  });

  it('should not read stdin when there is no body', () => {
    const args = buildCurlArguments('POST', new Map(), 'https://api.example.com/test', null);
    expect(args).not.toContain('-T');
  });

  it('should make curl send the piped body as is, to the URL as is', async () => {
    interface ReceivedRequest {
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly headers: http.IncomingHttpHeaders;
      readonly body: string;
    }
    const received: ReceivedRequest[] = [];
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString(),
        });
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      // Larger than a pipe holds, so that curl has to send while still reading.
      const body = Buffer.alloc(300_000, 'x');
      const args = buildCurlArguments(
        'GET',
        new Map([['Content-Type', 'application/json']]),
        `http://127.0.0.1:${String(port)}/directory/`,
        body.length
      );
      const curl = runStreaming(['-sS', ...args], { stdin: body });
      curl.stdout.resume();
      const result = await curl.completion;

      expect(result.stderr).toBe('');
      expect(result.returncode).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]!.method).toBe('GET');
      expect(received[0]!.url).toBe('/directory/');
      expect(received[0]!.headers['content-length']).toBe(String(body.length));
      expect(received[0]!.headers['content-type']).toBe('application/json');
      expect(received[0]!.headers['transfer-encoding']).toBeUndefined();
      expect(received[0]!.headers.expect).toBeUndefined();
      expect(received[0]!.body).toBe(body.toString());
    } finally {
      server.close();
    }
  });
});

describe('parseResponseHeaders', () => {
  it('should parse status line and headers', () => {
    const dump = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Custom: value\r\n\r\n';
    const result = parseResponseHeaders(dump);
    expect(result.statusCode).toBe(200);
    expect(result.headers.get('content-type')).toEqual(['application/json']);
    expect(result.headers.get('x-custom')).toEqual(['value']);
  });

  it('should parse HTTP/2 status line', () => {
    const dump = 'HTTP/2 404\r\nContent-Type: text/plain\r\n\r\n';
    const result = parseResponseHeaders(dump);
    expect(result.statusCode).toBe(404);
  });

  it('should handle multiple values for the same header', () => {
    const dump = 'HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\n';
    const result = parseResponseHeaders(dump);
    expect(result.headers.get('set-cookie')).toEqual(['a=1', 'b=2']);
  });

  it('should use last status line in case of redirects or 100 Continue', () => {
    const dump = 'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n';
    const result = parseResponseHeaders(dump);
    expect(result.statusCode).toBe(200);
    expect(result.headers.get('content-type')).toEqual(['text/html']);
  });

  it('should handle empty header dump', () => {
    const result = parseResponseHeaders('');
    expect(result.statusCode).toBe(0);
    expect(result.headers.size).toBe(0);
  });

  it('should handle LF-only line endings', () => {
    const dump = 'HTTP/1.1 200 OK\nContent-Type: text/plain\n\n';
    const result = parseResponseHeaders(dump);
    expect(result.statusCode).toBe(200);
    expect(result.headers.get('content-type')).toEqual(['text/plain']);
  });
});

// ─── Integration Tests ────────────────────────────────────────────────────────

describe('gateway server', () => {
  let tempDir: string;
  let gateway: GatewayServer | undefined;
  let logs: string[];
  let errorLogs: string[];
  let capturedCurlArgs: readonly string[];
  let capturedCurlStdin: Buffer | undefined;
  let capturedPermissionCheckBody: string | undefined;
  let mockCurlResponse: AsyncCurlResult;
  let mockCurlHeaderDump: string;
  let mockPermissionResult: boolean;

  /** Write the response head where curl's `-D` flag asks for it. */
  function writeHeaderDump(curlArguments: readonly string[], headerDump: string): void {
    const dashDIndex = curlArguments.indexOf('-D');
    if (dashDIndex !== -1 && dashDIndex + 1 < curlArguments.length) {
      writeFileSync(curlArguments[dashDIndex + 1]!, headerDump);
    }
  }

  const mockSlackService: Service = createMockService({
    info: 'Test Slack service.',
    getSession: undefined,
  });

  function createMockConfig(configOverrides: Partial<Config> = {}): Config {
    const base = new Config((name) => {
      if (name === 'LATCHKEY_DIRECTORY') return tempDir;
      if (name === 'LATCHKEY_ENCRYPTION_KEY') return TEST_ENCRYPTION_KEY;
      return undefined;
    });
    if (Object.keys(configOverrides).length === 0) {
      return base;
    }
    return Object.assign(
      Object.create(Object.getPrototypeOf(base) as object) as Config,
      base,
      configOverrides
    );
  }

  async function createTestGateway(
    credentialsData: Record<string, unknown> = {
      slack: { objectType: 'rawCurl', curlArguments: ['-H', 'Authorization: Bearer test-token'] },
    },
    overrides: Partial<CliDependencies> = {},
    optionOverrides: Partial<GatewayOptions> = {},
    configOverrides: Partial<Config> = {},
    accountKey = ''
  ): Promise<GatewayServer> {
    const storePath = join(tempDir, 'credentials.json');
    // Store credentials under the given account (default account by default),
    // matching the on-disk layout.
    const nestedCredentials = Object.fromEntries(
      Object.entries(credentialsData).map(([service, creds]) => [service, { [accountKey]: creds }])
    );
    writeSecureFile(storePath, JSON.stringify({ credentials: nestedCredentials }));

    const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
    const apiCredentialStore = new ApiCredentialStore(storePath, encryptedStorage);

    // One source for both, so that overriding the services a test runs against
    // cannot leave the registry describing a different set.
    const services: readonly Service[] = overrides.baseServices ?? [mockSlackService];
    const deps: CliDependencies = {
      baseServices: services,
      apiCredentialsTypes: BUILTIN_API_CREDENTIALS_TYPES,
      registry: new ServiceRegistry(services),
      config: createMockConfig(configOverrides),
      runCurl: (): CurlResult => ({ returncode: 0, stdout: '', stderr: '' }),
      runCurlStreaming: (args: readonly string[], options?: { stdin?: Buffer }) => {
        capturedCurlArgs = args;
        capturedCurlStdin = options?.stdin;
        writeHeaderDump(args, mockCurlHeaderDump);
        return streamingCurlFrom(mockCurlResponse);
      },
      checkPermission: async (request: Request): Promise<boolean> => {
        capturedPermissionCheckBody = await request.clone().text();
        return mockPermissionResult;
      },
      confirm: () => Promise.resolve(true),
      readStdin: () => Promise.resolve(''),
      exit: (code: number): never => {
        throw new Error(`process.exit(${String(code)})`);
      },
      log: (message: string) => {
        logs.push(message);
      },
      errorLog: (message: string) => {
        errorLogs.push(message);
      },
      version: '0.0.0-test',
      ...overrides,
    };

    const options: GatewayOptions = {
      port: 0, // auto-assign port
      host: 'localhost',
      maxBodySize: 10 * 1024 * 1024,
      password: null,
      permissionsOverrideSigningKey: derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY),
      ...optionOverrides,
    };

    return startGateway(deps, apiCredentialStore, encryptedStorage, options);
  }

  function getHost(): string {
    if (gateway === undefined) {
      throw new Error('Gateway not started');
    }
    const address = gateway.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Failed to get server address');
    }
    // Use the actual bound address to avoid IPv4/IPv6 mismatch
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return `http://${host}:${String(address.port)}`;
  }

  function fetch(path: string, options: RequestInit = {}): Promise<Response> {
    return globalThis.fetch(`${getHost()}${path}`, options);
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-gw-test-'));
    logs = [];
    errorLogs = [];
    capturedCurlArgs = [];
    capturedCurlStdin = undefined;
    capturedPermissionCheckBody = undefined;
    mockPermissionResult = true;
    mockCurlResponse = {
      returncode: 0,
      stdout: Buffer.from('{"ok":true}'),
      stderr: '',
    };
    mockCurlHeaderDump = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n';
  });

  afterEach(async () => {
    if (gateway) {
      await gateway.close();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('health endpoint', () => {
    it('should return status and version on GET /', async () => {
      gateway = await createTestGateway();
      const response = await fetch('/');

      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string; version: string };
      expect(body.status).toBe('ok');
      expect(body.version).toBe('0.0.0-test');
    });
  });

  describe('404 for unknown paths', () => {
    it('should return 404 for non-gateway, non-root paths', async () => {
      gateway = await createTestGateway();
      const response = await fetch('/unknown');

      expect(response.status).toBe(404);
    });
  });

  describe('proxy requests', () => {
    it('should proxy a GET request and forward response', async () => {
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      const body = await response.text();
      expect(body).toBe('{"ok":true}');

      // Verify curl was called with injected credentials
      expect(capturedCurlArgs).toContain('Authorization: Bearer test-token');
      expect(capturedCurlArgs).toContain('https://slack.com/api/auth.test');
    });

    it('should proxy a POST request with body', async () => {
      gateway = await createTestGateway();
      const requestBody = '{"channel":"C01","text":"hello"}';

      const response = await fetch('/gateway/https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });

      expect(response.status).toBe(200);

      // Verify method and body were forwarded
      expect(capturedCurlArgs).toContain('-X');
      expect(capturedCurlArgs).toContain('POST');
      expect(capturedCurlArgs.slice(-3, -1)).toEqual(['-T', '-']);
      expect(capturedCurlArgs).toContain(`Content-Length: ${String(requestBody.length)}`);
      expect(capturedCurlStdin?.toString()).toBe(requestBody);
    });

    it('should expose the real body to the permission check', async () => {
      gateway = await createTestGateway();
      const requestBody = '{"channel":"C01","text":"hello"}';

      await fetch('/gateway/https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });

      // The body is streamed to curl via `-T -`, but the permission check
      // must still see the actual payload.
      expect(capturedPermissionCheckBody).toBe(requestBody);
    });

    function bodyInPieces(pieces: readonly string[]): ReadableStream<Uint8Array> {
      const remaining = pieces.map((piece) => new TextEncoder().encode(piece));
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = remaining.shift();
          if (next === undefined) {
            controller.close();
          } else {
            controller.enqueue(next);
          }
        },
      });
    }

    it('should forward and check a body that arrives without an announced length', async () => {
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyInPieces(['{"channel":"C01",', '"text":"hello"}']),
        duplex: 'half',
      });

      expect(response.status).toBe(200);
      expect(capturedCurlStdin?.toString()).toBe('{"channel":"C01","text":"hello"}');
      expect(capturedPermissionCheckBody).toBe('{"channel":"C01","text":"hello"}');
    });

    it('should return 413 for an oversized body without an announced length', async () => {
      gateway = await createTestGateway({}, {}, { maxBodySize: 10 });

      const response = await fetch('/gateway/https://slack.com/api/chat.postMessage', {
        method: 'POST',
        body: bodyInPieces(['x'.repeat(100)]),
        duplex: 'half',
      });

      expect(response.status).toBe(413);
    });

    it('should sign the real body with AWS SigV4', async () => {
      gateway = await createTestGateway(
        {
          aws: {
            objectType: 'aws',
            accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG',
          },
        },
        { baseServices: [AWS] }
      );
      const requestBody = '{"logGroupName":"/aws/lambda/test","limit":1}';

      await fetch('/gateway/https://logs.us-east-1.amazonaws.com/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-amz-json-1.1',
          'X-Amz-Target': 'Logs_20140328.FilterLogEvents',
        },
        body: requestBody,
      });

      const expectedHash = createHash('sha256').update(requestBody, 'utf-8').digest('hex');
      expect(capturedCurlArgs).toContain(`x-amz-content-sha256: ${expectedHash}`);
      expect(capturedCurlStdin?.toString()).toBe(requestBody);
    });

    it('should forward query parameters in the target URL', async () => {
      gateway = await createTestGateway();

      await fetch('/gateway/https://slack.com/api/search.messages?query=hello&count=10');

      expect(capturedCurlArgs).toContain(
        'https://slack.com/api/search.messages?query=hello&count=10'
      );
    });

    it('should strip hop-by-hop headers from inbound request', async () => {
      gateway = await createTestGateway();

      await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: {
          'Content-Type': 'application/json',
          Connection: 'keep-alive',
        },
      });

      // The Connection header should not be in curl args
      const headerArgs: string[] = [];
      for (let i = 0; i < capturedCurlArgs.length; i++) {
        if (capturedCurlArgs[i] === '-H' && i + 1 < capturedCurlArgs.length) {
          headerArgs.push(capturedCurlArgs[i + 1]!);
        }
      }
      expect(headerArgs.some((h) => h.toLowerCase().startsWith('connection:'))).toBe(false);
    });

    it('should forward upstream response headers', async () => {
      mockCurlHeaderDump =
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Custom-Header: custom-value\r\n\r\n';
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.headers.get('x-custom-header')).toBe('custom-value');
    });

    it('should forward upstream status code', async () => {
      mockCurlHeaderDump = 'HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\n\r\n';
      mockCurlResponse = {
        returncode: 0,
        stdout: Buffer.from('not found'),
        stderr: '',
      };
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/unknown');

      expect(response.status).toBe(404);
      expect(await response.text()).toBe('not found');
    });
  });

  describe('error handling', () => {
    it('should return 400 for unknown service', async () => {
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://unknown-api.example.com/test');

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string; latchkeyError: boolean };
      expect(body.error).toContain('No service matches URL');
      expect(body.latchkeyError).toBe(true);
    });

    it('should return 400 for missing credentials', async () => {
      gateway = await createTestGateway({});

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('No credentials found for slack');
    });

    it('authenticates git operations with a GitHub token that was set by hand', async () => {
      gateway = await createTestGateway(
        {
          github: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer ghp_pasted'],
          },
        },
        { baseServices: [GITHUB], registry: new ServiceRegistry([GITHUB]) }
      );

      const response = await fetch(
        '/gateway/https://github.com/owner/repo.git/info/refs?service=git-upload-pack'
      );

      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('x-access-token:ghp_pasted');
      expect(capturedCurlArgs).not.toContain('Authorization: Bearer ghp_pasted');
    });

    it('should return 400 when the GitHub credentials cannot be used for git operations', async () => {
      gateway = await createTestGateway(
        { github: { objectType: 'rawCurl', curlArguments: ['-H', 'X-Custom: 1'] } },
        { baseServices: [GITHUB], registry: new ServiceRegistry([GITHUB]) }
      );

      const response = await fetch(
        '/gateway/https://github.com/owner/repo.git/info/refs?service=git-upload-pack'
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('cannot be used for repository access');
    });

    it('honors the account header by rejecting an account without credentials', async () => {
      // The stored slack credentials live under the default account, so a
      // request scoped to a different account must not silently fall back to
      // them: it must report that the requested account has no credentials.
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { 'X-Latchkey-Gateway-Account': 'jou' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain("No credentials found for slack (account 'jou')");
    });

    it('honors the account header by injecting the requested account credentials', async () => {
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer jou-token'],
          },
        },
        {},
        {},
        {},
        'jou'
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { 'X-Latchkey-Gateway-Account': 'jou' },
      });

      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('Authorization: Bearer jou-token');
    });

    it('honors an account header carrying non-ASCII text', async () => {
      // Accounts are named after real things: a Notion account combines the
      // user with the workspace name, which routinely holds spaces and
      // typographic punctuation. Node's HTTP parser hands header values back
      // as latin-1, so without decoding, the UTF-8 the client sent would never
      // match the stored account.
      const account = 'jou@example.com:Jane\u2019s Space';
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer jou-token'],
          },
        },
        {},
        {},
        {},
        account
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        // curl writes the bytes of its argument verbatim; expressing those
        // UTF-8 bytes as latin-1 characters is how a fetch header reproduces
        // the same wire bytes.
        headers: {
          'X-Latchkey-Gateway-Account': Buffer.from(account, 'utf8').toString('latin1'),
        },
      });

      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('Authorization: Bearer jou-token');
    });

    it('should pass through unknown service when passthroughUnknown is enabled', async () => {
      mockCurlHeaderDump = 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n';
      mockCurlResponse = {
        returncode: 0,
        stdout: Buffer.from('passthrough response'),
        stderr: '',
      };

      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        {},
        { passthroughUnknown: true }
      );

      const response = await fetch('/gateway/https://unknown-api.example.com/test');

      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toBe('passthrough response');

      // Should not contain any credential injection
      const headerArgs: string[] = [];
      for (let i = 0; i < capturedCurlArgs.length; i++) {
        if (capturedCurlArgs[i] === '-H' && i + 1 < capturedCurlArgs.length) {
          headerArgs.push(capturedCurlArgs[i + 1]!);
        }
      }
      expect(headerArgs.some((h) => h.includes('Authorization: Bearer test-token'))).toBe(false);
    });

    it('should pass through missing credentials when passthroughUnknown is enabled', async () => {
      mockCurlHeaderDump = 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n';
      mockCurlResponse = {
        returncode: 0,
        stdout: Buffer.from('no-creds response'),
        stderr: '',
      };

      gateway = await createTestGateway({}, {}, {}, { passthroughUnknown: true });

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toBe('no-creds response');
    });

    it('should still inject credentials for known services when passthroughUnknown is enabled', async () => {
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        {},
        { passthroughUnknown: true }
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('Authorization: Bearer test-token');
    });

    it('should report the matched service to curl when diagnostic headers are on', async () => {
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        {},
        { diagnosticHeaders: true }
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(200);
      const matchedServiceHeaders = capturedCurlArgs.filter((argument) =>
        argument.toLowerCase().startsWith('x-latchkey-matched-service')
      );
      expect(matchedServiceHeaders).toEqual(['X-Latchkey-Matched-Service: slack']);
    });

    it('should not report a matched service for a request that passes through', async () => {
      gateway = await createTestGateway(
        {},
        {},
        {},
        { passthroughUnknown: true, diagnosticHeaders: true }
      );

      const response = await fetch('/gateway/https://unknown-api.example.com/test');

      expect(response.status).toBe(200);
      expect(capturedCurlArgs.join('\n').toLowerCase()).not.toContain('x-latchkey-matched-service');
    });

    it('should return 400 for invalid target URL scheme', async () => {
      gateway = await createTestGateway();

      const response = await fetch('/gateway/ftp://example.com/file');

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Could not extract URL');
    });

    it('should return 400 for a GET request with a body', async () => {
      gateway = await createTestGateway();

      // The Fetch API refuses to send a body with GET, so use a raw request.
      const { status, body } = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const request = http.request(
            `${getHost()}/gateway/https://slack.com/api/test`,
            { method: 'GET', headers: { 'Content-Length': '4' } },
            (response) => {
              const chunks: Buffer[] = [];
              response.on('data', (chunk: Buffer) => chunks.push(chunk));
              response.on('end', () => {
                resolve({
                  status: response.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString(),
                });
              });
            }
          );
          request.on('error', reject);
          request.end('hola');
        }
      );

      expect(status).toBe(400);
      expect((JSON.parse(body) as { error: string }).error).toBe(
        'Error: A GET request cannot have a body.'
      );
      expect(capturedCurlArgs).toEqual([]);
    });

    it('should return 403 for permission denied', async () => {
      mockPermissionResult = false;
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('not permitted');
    });

    it('should return 413 for oversized body', async () => {
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        { maxBodySize: 10 }
      );

      const response = await fetch('/gateway/https://slack.com/api/chat.postMessage', {
        method: 'POST',
        body: 'x'.repeat(100),
      });

      expect(response.status).toBe(413);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('body too large');
    });

    it('should return 502 with curl stderr as the error message', async () => {
      mockCurlResponse = {
        returncode: 6,
        stdout: Buffer.from(''),
        stderr: 'curl: (6) Could not resolve host: nonexistent',
      };
      // Don't write any header file
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {
          runCurlStreaming: (args: readonly string[]) => {
            capturedCurlArgs = args;
            return streamingCurlFrom(mockCurlResponse);
          },
        }
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(502);
      const body = (await response.json()) as { error: string };
      // The upstream curl stderr is surfaced verbatim so callers see the
      // actual failure reason (DNS, connection refused, TLS, ...) rather
      // than a generic "Upstream request failed." placeholder.
      expect(body.error).toContain('Could not resolve host: nonexistent');
    });

    it('falls back to the generic message when upstream curl produces no stderr', async () => {
      mockCurlResponse = {
        returncode: 7,
        stdout: Buffer.from(''),
        stderr: '',
      };
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {
          runCurlStreaming: (args: readonly string[]) => {
            capturedCurlArgs = args;
            return streamingCurlFrom(mockCurlResponse);
          },
        }
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(502);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Upstream request failed');
    });
  });

  describe('logging', () => {
    it('should log startup message', async () => {
      gateway = await createTestGateway();

      expect(logs.some((l) => l.includes('Latchkey gateway listening on'))).toBe(true);
    });

    it('should log request with status', async () => {
      gateway = await createTestGateway();

      await fetch('/gateway/https://slack.com/api/auth.test');

      expect(logs.some((l) => l.includes('GET') && l.includes('200'))).toBe(true);
    });
  });

  describe('response streaming (through a real curl)', () => {
    let upstream: http.Server | undefined;

    async function startUpstream(listener: http.RequestListener): Promise<string> {
      const server = http.createServer(listener);
      upstream = server;
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    }

    function createStreamingGateway(): Promise<GatewayServer> {
      return createTestGateway(
        {},
        { runCurlStreaming: runStreaming },
        {},
        { passthroughUnknown: true }
      );
    }

    afterEach(() => {
      upstream?.closeAllConnections();
      upstream?.close();
      upstream = undefined;
    });

    it('delivers the start of a response while the upstream is still sending', async () => {
      let finishUpstreamResponse: () => void = () => undefined;
      const upstreamUrl = await startUpstream((_request, upstreamResponse) => {
        upstreamResponse.writeHead(200, { 'Content-Type': 'text/event-stream' });
        upstreamResponse.write('data: first\n\n');
        finishUpstreamResponse = () => upstreamResponse.end('data: last\n\n');
      });
      gateway = await createStreamingGateway();

      const response = await fetch(`/gateway/${upstreamUrl}/events`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      const reader = response.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      const decoder = new TextDecoder();
      const first = await reader.read();
      expect(decoder.decode(first.value)).toBe('data: first\n\n');

      finishUpstreamResponse();
      const rest = await reader.read();
      expect(decoder.decode(rest.value)).toBe('data: last\n\n');
      expect((await reader.read()).done).toBe(true);
    });

    it('relays a large response intact', async () => {
      const payload = Buffer.alloc(8 * 1024 * 1024, 'latchkey');
      const upstreamUrl = await startUpstream((_request, upstreamResponse) => {
        upstreamResponse.writeHead(200, { 'Content-Length': String(payload.length) });
        upstreamResponse.end(payload);
      });
      gateway = await createStreamingGateway();

      const response = await fetch(`/gateway/${upstreamUrl}/download`);

      expect(response.headers.get('content-length')).toBe(String(payload.length));
      const received = Buffer.from(await response.arrayBuffer());
      expect(received.equals(payload)).toBe(true);
    });

    it('breaks the connection off when the upstream fails mid-response', async () => {
      const upstreamUrl = await startUpstream((_request, upstreamResponse) => {
        upstreamResponse.writeHead(200, { 'Content-Length': '1000' });
        upstreamResponse.write('partial', () => {
          upstreamResponse.destroy();
        });
      });
      gateway = await createStreamingGateway();

      const response = await fetch(`/gateway/${upstreamUrl}/download`);

      expect(response.status).toBe(200);
      await expect(response.arrayBuffer()).rejects.toThrow();
      expect(logs.some((line) => line.includes('200 (interrupted)'))).toBe(true);
    });

    it('stops the upstream transfer when the client goes away', async () => {
      let reportUpstreamConnectionClosed: () => void = () => undefined;
      const upstreamConnectionClosed = new Promise<void>((resolve) => {
        reportUpstreamConnectionClosed = resolve;
      });
      const upstreamUrl = await startUpstream((_request, upstreamResponse) => {
        upstreamResponse.writeHead(200, { 'Content-Type': 'text/event-stream' });
        upstreamResponse.write('data: first\n\n');
        upstreamResponse.on('close', reportUpstreamConnectionClosed);
      });
      gateway = await createStreamingGateway();
      const abortController = new AbortController();
      const response = await fetch(`/gateway/${upstreamUrl}/events`, {
        signal: abortController.signal,
      });
      await response.body!.getReader().read();

      abortController.abort();

      await upstreamConnectionClosed;
    });

    it('answers 502 with the reason when the upstream cannot be reached', async () => {
      const upstreamUrl = await startUpstream(() => undefined);
      upstream?.close();
      gateway = await createStreamingGateway();

      const response = await fetch(`/gateway/${upstreamUrl}/anything`);

      expect(response.status).toBe(502);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('curl: (7)');
    });
  });

  describe('concurrent requests', () => {
    it('should handle multiple concurrent requests', async () => {
      let requestCount = 0;
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {
          runCurlStreaming: (args: readonly string[]) => {
            requestCount++;
            writeHeaderDump(args, 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n');
            const stdout = Buffer.from(`response-${String(requestCount)}`);
            // Small delay to ensure concurrency
            return streamingCurlFrom(
              new Promise((resolve) => {
                setTimeout(() => {
                  resolve({ returncode: 0, stdout, stderr: '' });
                }, 50);
              })
            );
          },
        }
      );

      const responses = await Promise.all([
        fetch('/gateway/https://slack.com/api/test1'),
        fetch('/gateway/https://slack.com/api/test2'),
        fetch('/gateway/https://slack.com/api/test3'),
      ]);

      for (const response of responses) {
        expect(response.status).toBe(200);
      }
    });
  });

  describe('password authentication', () => {
    const PASSWORD = 'super-secret';
    const HEADER = 'X-Latchkey-Gateway-Password';

    it('rejects requests without the password header when configured', async () => {
      gateway = await createTestGateway({}, {}, { password: PASSWORD });

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: string; latchkeyError: boolean };
      expect(body.error).toContain('Unauthorized');
      expect(body.latchkeyError).toBe(true);
    });

    it('rejects requests with the wrong password', async () => {
      gateway = await createTestGateway({}, {}, { password: PASSWORD });

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: 'wrong' },
      });

      expect(response.status).toBe(401);
    });

    it('accepts requests with the correct password', async () => {
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        { password: PASSWORD }
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: PASSWORD },
      });

      expect(response.status).toBe(200);
    });

    it('accepts a correct password containing non-ASCII characters', async () => {
      // The password travels in a header, which Node decodes as latin-1, so a
      // passphrase with any non-ASCII character in it would otherwise never
      // compare equal to the configured one.
      const password = 'h\u00e6sl\u00f6 \u2014 sekret';
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        { password }
      );

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: Buffer.from(password, 'utf8').toString('latin1') },
      });

      expect(response.status).toBe(200);
    });

    it('strips the password header from requests forwarded upstream', async () => {
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {},
        { password: PASSWORD }
      );

      await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: PASSWORD },
      });

      const headerArgs: string[] = [];
      for (let i = 0; i < capturedCurlArgs.length; i++) {
        if (capturedCurlArgs[i] === '-H' && i + 1 < capturedCurlArgs.length) {
          headerArgs.push(capturedCurlArgs[i + 1]!);
        }
      }
      expect(
        headerArgs.some((h) => h.toLowerCase().startsWith('x-latchkey-gateway-password:'))
      ).toBe(false);
    });

    it('protects the /latchkey/ endpoint as well', async () => {
      gateway = await createTestGateway({}, {}, { password: PASSWORD });

      const unauthorized = await fetch('/latchkey', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'services list' }),
      });
      expect(unauthorized.status).toBe(401);

      const authorized = await fetch('/latchkey', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [HEADER]: PASSWORD },
        body: JSON.stringify({ command: 'services list' }),
      });
      expect(authorized.status).toBe(200);
    });

    it('protects the health endpoint when a password is set', async () => {
      gateway = await createTestGateway({}, {}, { password: PASSWORD });

      const unauthorized = await fetch('/');
      expect(unauthorized.status).toBe(401);

      const authorized = await fetch('/', { headers: { [HEADER]: PASSWORD } });
      expect(authorized.status).toBe(200);
    });

    it('does not enforce a password when none is configured', async () => {
      gateway = await createTestGateway({}, {}, { password: null });

      const response = await fetch('/');
      expect(response.status).toBe(200);
    });
  });

  describe('permissions override header', () => {
    const signingKey = derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY);
    const HEADER = PERMISSIONS_OVERRIDE_HEADER;

    it('uses the referenced permissions.json instead of the default', async () => {
      const customPermissionsPath = join(tempDir, 'custom-permissions.json');
      writeFileSync(customPermissionsPath, '{}');
      const seenConfigPaths: string[] = [];
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {
          checkPermission: (_args, configPath) => {
            seenConfigPaths.push(configPath);
            return Promise.resolve(true);
          },
        }
      );
      const token = createPermissionsOverrideJwt(customPermissionsPath, signingKey);
      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: token },
      });

      expect(response.status).toBe(200);
      expect(seenConfigPaths).toEqual([customPermissionsPath]);
    });

    it('falls back to the default permissions config when no header is provided', async () => {
      const seenConfigPaths: string[] = [];
      gateway = await createTestGateway(
        {
          slack: {
            objectType: 'rawCurl',
            curlArguments: ['-H', 'Authorization: Bearer test-token'],
          },
        },
        {
          checkPermission: (_args, configPath) => {
            seenConfigPaths.push(configPath);
            return Promise.resolve(true);
          },
        }
      );
      await fetch('/gateway/https://slack.com/api/auth.test');
      expect(seenConfigPaths).toHaveLength(1);
      expect(seenConfigPaths[0]).not.toBe(join(tempDir, 'custom-permissions.json'));
    });

    it('strips the permissions-override header from upstream forwarding', async () => {
      const customPermissionsPath = join(tempDir, 'custom-permissions.json');
      writeFileSync(customPermissionsPath, '{}');
      gateway = await createTestGateway();
      const token = createPermissionsOverrideJwt(customPermissionsPath, signingKey);
      await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: token },
      });
      const headerArgs: string[] = [];
      for (let i = 0; i < capturedCurlArgs.length; i++) {
        if (capturedCurlArgs[i] === '-H' && i + 1 < capturedCurlArgs.length) {
          headerArgs.push(capturedCurlArgs[i + 1]!);
        }
      }
      expect(
        headerArgs.some((h) =>
          h.toLowerCase().startsWith('x-latchkey-gateway-permissions-override:')
        )
      ).toBe(false);
    });

    it('rejects an invalid JWT with 401', async () => {
      gateway = await createTestGateway();
      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: 'not.a.jwt' },
      });
      expect(response.status).toBe(401);
    });

    it('rejects a JWT signed with the wrong key', async () => {
      gateway = await createTestGateway();
      const otherKey = derivePermissionsOverrideSigningKey(
        'b3RoZXJrZXlvdGhlcmtleW90aGVya2V5b3RoZXJrZXk='
      );
      const customPermissionsPath = join(tempDir, 'custom-permissions.json');
      writeFileSync(customPermissionsPath, '{}');
      const token = createPermissionsOverrideJwt(customPermissionsPath, otherKey);
      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: token },
      });
      expect(response.status).toBe(401);
    });

    it('rejects a JWT pointing at a missing file with 400', async () => {
      gateway = await createTestGateway();
      const token = createPermissionsOverrideJwt(
        join(tempDir, 'missing-permissions.json'),
        signingKey
      );
      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { [HEADER]: token },
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('missing-permissions.json');
    });
  });

  describe('no-credentials header', () => {
    const noCredentialsHeaders = { 'X-Latchkey-Gateway-No-Credentials': '1' };

    const DEFAULT_CREDENTIALS = {
      slack: { objectType: 'rawCurl', curlArguments: ['-H', 'Authorization: Bearer test-token'] },
    };

    // The header is only honored on a gateway that allows forwarding requests
    // without credential injection.
    function createPassthroughGateway(
      optionOverrides: Partial<GatewayOptions> = {}
    ): Promise<GatewayServer> {
      return createTestGateway(DEFAULT_CREDENTIALS, {}, optionOverrides, {
        passthroughUnknown: true,
      });
    }

    function headerArgumentsOf(args: readonly string[]): string[] {
      const headerArguments: string[] = [];
      for (let index = 0; index < args.length; index++) {
        if (args[index] === '-H' && index + 1 < args.length) {
          headerArguments.push(args[index + 1]!);
        }
      }
      return headerArguments;
    }

    it('is refused unless the gateway allows uninjected requests', async () => {
      gateway = await createTestGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { ...noCredentialsHeaders, Authorization: 'Bearer already-injected' },
      });

      expect(response.status).toBe(403);
      expect(await response.text()).toContain('LATCHKEY_PASSTHROUGH_UNKNOWN');
      expect(capturedCurlArgs).toEqual([]);
      expect(capturedPermissionCheckBody).toBeUndefined();
    });

    it('forwards the request as received, without injecting stored credentials', async () => {
      gateway = await createPassthroughGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { ...noCredentialsHeaders, Authorization: 'Bearer already-injected' },
      });

      expect(response.status).toBe(200);
      const headerArguments = headerArgumentsOf(capturedCurlArgs);
      expect(headerArguments).toContain('Authorization: Bearer already-injected');
      expect(headerArguments).not.toContain('Authorization: Bearer test-token');
      expect(capturedCurlArgs).toContain('https://slack.com/api/auth.test');
    });

    it('never forwards the header itself upstream', async () => {
      gateway = await createPassthroughGateway();

      await fetch('/gateway/https://slack.com/api/auth.test', { headers: noCredentialsHeaders });

      expect(capturedCurlArgs.join('\n').toLowerCase()).not.toContain(
        'x-latchkey-gateway-no-credentials'
      );
    });

    it('still enforces the permission check', async () => {
      mockPermissionResult = false;
      gateway = await createPassthroughGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: noCredentialsHeaders,
      });

      expect(response.status).toBe(403);
      expect(capturedCurlArgs).toEqual([]);
    });

    it('checks permissions against the real request body', async () => {
      gateway = await createPassthroughGateway();
      const requestBody = JSON.stringify({ channel: 'general', text: 'hello' });

      const response = await fetch('/gateway/https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { ...noCredentialsHeaders, 'Content-Type': 'application/json' },
        body: requestBody,
      });

      expect(response.status).toBe(200);
      expect(capturedPermissionCheckBody).toBe(requestBody);
    });

    it('does not require the target to match a known service', async () => {
      gateway = await createPassthroughGateway();

      const response = await fetch('/gateway/https://unknown-api.example.com/test', {
        headers: noCredentialsHeaders,
      });

      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('https://unknown-api.example.com/test');
    });

    it('still requires the gateway password', async () => {
      gateway = await createPassthroughGateway({ password: 'sekret' });

      const unauthenticated = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: noCredentialsHeaders,
      });
      expect(unauthenticated.status).toBe(401);

      const authenticated = await fetch('/gateway/https://slack.com/api/auth.test', {
        headers: { ...noCredentialsHeaders, 'X-Latchkey-Gateway-Password': 'sekret' },
      });
      expect(authenticated.status).toBe(200);
    });

    it('is ignored when absent, so ordinary requests still get credentials', async () => {
      gateway = await createPassthroughGateway();

      const response = await fetch('/gateway/https://slack.com/api/auth.test');

      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('Authorization: Bearer test-token');
    });
  });

  describe('services registered while the gateway runs', () => {
    const REGISTERED_BASE_URL = 'https://selfhosted.example.com/api/';
    const CREDENTIALS = {
      slack: {
        objectType: 'rawCurl',
        curlArguments: ['-H', 'Authorization: Bearer test-token'],
      },
      'self-hosted': {
        objectType: 'rawCurl',
        curlArguments: ['-H', 'Authorization: Bearer self-hosted-token'],
      },
    };

    function writeRegisteredServices(registeredServices: Record<string, unknown>): void {
      writeFileSync(join(tempDir, 'config.json'), JSON.stringify({ registeredServices }));
    }

    it('injects credentials for a service registered after startup', async () => {
      gateway = await createTestGateway(CREDENTIALS);

      const beforeRegistering = await fetch(`/gateway/${REGISTERED_BASE_URL}thing`);
      expect(beforeRegistering.status).toBe(400);

      writeRegisteredServices({ 'self-hosted': { baseApiUrl: REGISTERED_BASE_URL } });

      const afterRegistering = await fetch(`/gateway/${REGISTERED_BASE_URL}thing`);
      expect(afterRegistering.status).toBe(200);
      expect(capturedCurlArgs).toContain('Authorization: Bearer self-hosted-token');
    });

    it('stops serving a service deregistered after startup', async () => {
      writeRegisteredServices({ 'self-hosted': { baseApiUrl: REGISTERED_BASE_URL } });
      gateway = await createTestGateway(CREDENTIALS);

      const beforeDeregistering = await fetch(`/gateway/${REGISTERED_BASE_URL}thing`);
      expect(beforeDeregistering.status).toBe(200);

      writeRegisteredServices({});

      const afterDeregistering = await fetch(`/gateway/${REGISTERED_BASE_URL}thing`);
      expect(afterDeregistering.status).toBe(400);
    });

    // The registry in the dependencies is the one cli.ts already loaded
    // config.json into, so a deregistered service is still sitting in it. The
    // gateway builds its own registry per request and must not fall back to
    // that one.
    it('drops a service deregistered after startup even when it was loaded at startup', async () => {
      writeRegisteredServices({ 'self-hosted': { baseApiUrl: REGISTERED_BASE_URL } });
      const startupRegistry = new ServiceRegistry([mockSlackService]);
      loadRegisteredServicesIntoServiceRegistry(join(tempDir, 'config.json'), startupRegistry);
      expect(startupRegistry.getByName('self-hosted')).not.toBeNull();

      gateway = await createTestGateway(CREDENTIALS, { registry: startupRegistry });

      const beforeDeregistering = await fetch(`/gateway/${REGISTERED_BASE_URL}thing`);
      expect(beforeDeregistering.status).toBe(200);

      writeRegisteredServices({});

      const afterDeregistering = await fetch(`/gateway/${REGISTERED_BASE_URL}thing`);
      expect(afterDeregistering.status).toBe(400);
    });

    it('keeps serving the built-in services it started with', async () => {
      gateway = await createTestGateway(CREDENTIALS);

      writeRegisteredServices({ 'self-hosted': { baseApiUrl: REGISTERED_BASE_URL } });

      const response = await fetch('/gateway/https://slack.com/api/auth.test');
      expect(response.status).toBe(200);
      expect(capturedCurlArgs).toContain('Authorization: Bearer test-token');
    });
  });

  describe('shutdown', () => {
    it('should shut down cleanly', async () => {
      gateway = await createTestGateway();
      const baseUrl = getHost();

      await gateway.close();

      expect(logs.some((l) => l.includes('Shutting down'))).toBe(true);

      // Verify server is no longer accepting connections
      await expect(globalThis.fetch(`${baseUrl}/`)).rejects.toThrow();

      // Prevent double-close in afterEach
      gateway = undefined;
    });
  });
});

// ─── CLI Command Tests ────────────────────────────────────────────────────────

describe('gateway CLI command registration', () => {
  it('should register the gateway command', () => {
    const program = new Command();
    program.exitOverride();

    const logs: string[] = [];
    const errorLogs: string[] = [];

    const mockDeps: CliDependencies = {
      registry: new ServiceRegistry([]),
      baseServices: [],
      apiCredentialsTypes: BUILTIN_API_CREDENTIALS_TYPES,
      config: new Config(() => undefined),
      runCurl: (): CurlResult => ({ returncode: 0, stdout: '', stderr: '' }),
      runCurlStreaming: () => streamingCurlFrom(EMPTY_SUCCESSFUL_CURL_RESULT),
      checkPermission: () => Promise.resolve(true),
      confirm: () => Promise.resolve(true),
      readStdin: () => Promise.resolve(''),
      exit: (code: number): never => {
        throw new Error(`process.exit(${String(code)})`);
      },
      log: (message: string) => {
        logs.push(message);
      },
      errorLog: (message: string) => {
        errorLogs.push(message);
      },
      version: '0.0.0-test',
    };

    registerCommands(program, mockDeps);

    const gatewayCommand = program.commands.find((c) => c.name() === 'gateway');
    expect(gatewayCommand).toBeDefined();
    expect(gatewayCommand!.description()).toContain('gateway');
  });
});
