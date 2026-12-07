import { EMPTY_SUCCESSFUL_CURL_RESULT, streamingCurlFrom } from './streamingCurlMock.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BUILTIN_API_CREDENTIALS_TYPES } from '../src/apiCredentials/serialization.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import { derivePermissionsOverrideSigningKey } from '../src/gateway/permissionsOverride.js';
import { ApiCredentialStore } from '../src/apiCredentials/store.js';
import { ApiCredentialStatus } from '../src/apiCredentials/base.js';
import { Service } from '../src/services/core/base.js';
import { createMockService } from './mockService.js';
import { GOOGLE_GMAIL } from '../src/services/google/gmail.js';
import { ServiceRegistry } from '../src/serviceRegistry.js';
import { Config } from '../src/config.js';
import type { CliDependencies } from '../src/cliCommands.js';
import type { CurlResult } from '../src/curl.js';
import { startGateway, type GatewayServer } from '../src/gateway/server.js';
import type { GatewayOptions } from '../src/gateway/gatewayEndpoint.js';
import { LatchkeyRequestSchema } from '../src/gateway/latchkeyEndpoint.js';
import { writeFileSync } from 'node:fs';
import {
  createPermissionsOverrideJwt,
  PERMISSIONS_OVERRIDE_HEADER,
} from '../src/gateway/permissionsOverride.js';

const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

function writeSecureFile(path: string, content: string): void {
  const storage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
  storage.writeFile(path, content);
}

const mockSlackService: Service = createMockService({
  info: 'Test Slack service.',
  getSession: undefined,
});

// ─── Schema validation tests ──────────────────────────────────────────────────

describe('LatchkeyRequestSchema', () => {
  it('should validate services list with no params', () => {
    const result = LatchkeyRequestSchema.safeParse({ command: 'services list' });
    expect(result.success).toBe(true);
  });

  it('should validate services list with params', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'services list',
      params: { builtin: true, viable: false },
    });
    expect(result.success).toBe(true);
  });

  it('should validate services info', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'services info',
      params: { serviceName: 'slack' },
    });
    expect(result.success).toBe(true);
  });

  it('should reject services info without serviceName', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'services info',
      params: {},
    });
    expect(result.success).toBe(false);
  });

  it('should validate auth list with no params', () => {
    const result = LatchkeyRequestSchema.safeParse({ command: 'auth list' });
    expect(result.success).toBe(true);
  });

  it('should validate auth browser', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'slack' },
    });
    expect(result.success).toBe(true);
  });

  it('should validate auth browser with strict', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'slack', strict: true },
    });
    expect(result.success).toBe(true);
  });

  it('should reject auth browser with a non-boolean strict', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'slack', strict: 'yes' },
    });
    expect(result.success).toBe(false);
  });

  it('should validate auth browser with scopes', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'github', scopes: ['repo', 'gist'] },
    });
    expect(result.success).toBe(true);
  });

  it('should reject auth browser with scopes that are not a list', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'github', scopes: 'repo,gist' },
    });
    expect(result.success).toBe(false);
  });

  it('should validate auth browser with systemBrowser', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'notion-mcp', systemBrowser: true },
    });
    expect(result.success).toBe(true);
  });

  it('should validate auth browser with detectAccount', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'slack', account: 'work', detectAccount: false },
    });
    expect(result.success).toBe(true);
  });

  it('should validate auth browser with withPreparation', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'slack', withPreparation: '{"clientId":"id"}' },
    });
    expect(result.success).toBe(true);
  });

  it('should reject auth browser with a non-boolean detectAccount', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'slack', detectAccount: 'no' },
    });
    expect(result.success).toBe(false);
  });

  it('should reject auth browser with a non-boolean systemBrowser', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser',
      params: { serviceName: 'notion-mcp', systemBrowser: 'yes' },
    });
    expect(result.success).toBe(false);
  });

  it('should validate auth browser-prepare', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth browser-prepare',
      params: { serviceName: 'slack' },
    });
    expect(result.success).toBe(true);
  });

  it('should validate prepare with serviceName and json', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth prepare',
      params: { serviceName: 'google-gmail', json: '{"clientId":"a","clientSecret":"b"}' },
    });
    expect(result.success).toBe(true);
  });

  it('should reject prepare without json', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth prepare',
      params: { serviceName: 'google-gmail' },
    });
    expect(result.success).toBe(false);
  });

  it('should reject prepare without serviceName', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'auth prepare',
      params: { json: '{}' },
    });
    expect(result.success).toBe(false);
  });

  it('should validate curl dry-run', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'curl dry-run',
      params: {
        method: 'POST',
        url: 'https://slack.com/api/chat.postMessage',
        headers: { 'Content-Type': 'application/json' },
        bodyBase64: Buffer.from('{}').toString('base64'),
        account: 'work',
      },
    });
    expect(result.success).toBe(true);
  });

  it('should reject curl dry-run without a url', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'curl dry-run',
      params: { method: 'GET', headers: {}, bodyBase64: null },
    });
    expect(result.success).toBe(false);
  });

  it('should reject unknown command', () => {
    const result = LatchkeyRequestSchema.safeParse({
      command: 'unknown command',
    });
    expect(result.success).toBe(false);
  });

  it('should reject missing command', () => {
    const result = LatchkeyRequestSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

// ─── Integration tests via the gateway server ─────────────────────────────────

describe('/latchkey/ endpoint', () => {
  let tempDir: string;
  let gateway: GatewayServer | undefined;
  let logs: string[];
  let errorLogs: string[];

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
    credentialsData: Record<string, unknown> = {},
    overrides: Partial<CliDependencies> = {},
    configOverrides: Partial<Config> = {}
  ): Promise<GatewayServer> {
    const storePath = join(tempDir, 'credentials.json');
    // Store credentials under the default account, matching the on-disk layout.
    const nestedCredentials = Object.fromEntries(
      Object.entries(credentialsData).map(([service, creds]) => [service, { '': creds }])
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
      ...overrides,
    };

    const options: GatewayOptions = {
      port: 0,
      host: 'localhost',
      maxBodySize: 10 * 1024 * 1024,
      password: null,
      permissionsOverrideSigningKey: derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY),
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
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return `http://${host}:${String(address.port)}`;
  }

  function postLatchkey(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return globalThis.fetch(`${getHost()}/latchkey/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  function dryRunRequest(overrides: Record<string, unknown> = {}): unknown {
    return {
      command: 'curl dry-run',
      params: {
        method: 'GET',
        url: 'https://slack.com/api/auth.test',
        headers: {},
        bodyBase64: null,
        ...overrides,
      },
    };
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-endpoint-test-'));
    logs = [];
    errorLogs = [];
  });

  afterEach(async () => {
    if (gateway) {
      await gateway.close();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('method handling', () => {
    it('should reject GET with 405', async () => {
      gateway = await createTestGateway();
      const response = await globalThis.fetch(`${getHost()}/latchkey/`, { method: 'GET' });
      expect(response.status).toBe(405);
    });

    it('should reject PUT with 405', async () => {
      gateway = await createTestGateway();
      const response = await globalThis.fetch(`${getHost()}/latchkey/`, { method: 'PUT' });
      expect(response.status).toBe(405);
    });
  });

  describe('validation', () => {
    it('should return 400 for invalid JSON', async () => {
      gateway = await createTestGateway();
      const response = await globalThis.fetch(`${getHost()}/latchkey/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'not json',
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Invalid JSON');
    });

    it('should return 400 for unknown command', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({ command: 'unknown' });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string; latchkeyError: boolean };
      expect(body.error).toBe("unknown command 'unknown'");
      expect(body.latchkeyError).toBe(true);
    });

    it('should return 400 for missing command', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({});
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("missing required field 'command'");
    });

    it('should return 400 for missing required serviceName', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'services info',
        params: {},
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("missing required argument 'service_name'");
    });

    it('should return 400 for missing params', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({ command: 'services info' });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("missing required argument 'service_name'");
    });
  });

  describe('services list', () => {
    it('should return list of service names', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({ command: 'services list' });

      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: string[] };
      expect(body.result).toContain('slack');
    });

    it('should support builtin filter', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'services list',
        params: { builtin: true },
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: string[] };
      expect(body.result).toContain('slack');
    });
  });

  describe('services info', () => {
    it('should return service info', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'services info',
        params: { serviceName: 'slack' },
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: { type: string; credentials: Record<string, unknown> };
      };
      expect(body.result.type).toBe('built-in');
      expect(body.result.credentials).toEqual({});
    });

    it('should return error for unknown service', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'services info',
        params: { serviceName: 'unknown-service' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Unknown service');
    });
  });

  describe('prepare', () => {
    it('stores OAuth client credentials for a Google service', async () => {
      gateway = await createTestGateway({}, { baseServices: [GOOGLE_GMAIL] });
      const response = await postLatchkey({
        command: 'auth prepare',
        params: {
          serviceName: 'google-gmail',
          json: '{"clientId":"cid","clientSecret":"csecret"}',
        },
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: { serviceName: string; credentialType: string };
      };
      expect(body.result).toEqual({ serviceName: 'google-gmail', credentialType: 'oauth' });
    });

    it('returns 400 when the service does not support prepare', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'auth prepare',
        params: { serviceName: 'slack', json: '{"clientId":"a","clientSecret":"b"}' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('does not support');
    });

    it('returns 400 for malformed prepare JSON', async () => {
      gateway = await createTestGateway({}, { baseServices: [GOOGLE_GMAIL] });
      const response = await postLatchkey({
        command: 'auth prepare',
        params: { serviceName: 'google-gmail', json: '{not valid' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Invalid prepare input');
    });
  });

  describe('curl dry-run', () => {
    const storedSlackCredentials = {
      slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
    };

    it('reports the injecting service without sending the request', async () => {
      const runCurlStreaming = vi.fn();
      gateway = await createTestGateway(storedSlackCredentials, { runCurlStreaming });
      const response = await postLatchkey(dryRunRequest());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        result: { credentialsInjected: true, service: 'slack' },
      });
      expect(runCurlStreaming).not.toHaveBeenCalled();
    });

    it('reports no injection for a passed-through request', async () => {
      gateway = await createTestGateway({}, {}, { passthroughUnknown: true });
      const response = await postLatchkey(
        dryRunRequest({ url: 'https://unknown-api.example.com/test' })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        result: { credentialsInjected: false, service: null },
      });
    });

    it('returns 400 when no credentials can be injected', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey(dryRunRequest());

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('slack');
    });

    it('returns 403 when the permission check denies the request', async () => {
      const seenRequests: { method: string; url: string; body: string }[] = [];
      gateway = await createTestGateway(storedSlackCredentials, {
        checkPermission: async (request: Request) => {
          seenRequests.push({
            method: request.method,
            url: request.url,
            body: await request.text(),
          });
          return false;
        },
      });
      const response = await postLatchkey(
        dryRunRequest({
          method: 'POST',
          url: 'https://slack.com/api/chat.postMessage',
          headers: { 'Content-Type': 'application/json' },
          bodyBase64: Buffer.from('{"text":"hi"}').toString('base64'),
        })
      );

      expect(response.status).toBe(403);
      expect(seenRequests).toEqual([
        {
          method: 'POST',
          url: 'https://slack.com/api/chat.postMessage',
          body: '{"text":"hi"}',
        },
      ]);
    });

    it('honors the permissions-override header', async () => {
      const customPermissionsPath = join(tempDir, 'custom-permissions.json');
      writeFileSync(customPermissionsPath, '{}');
      const seenConfigPaths: string[] = [];
      gateway = await createTestGateway(storedSlackCredentials, {
        checkPermission: (_request, configPath) => {
          seenConfigPaths.push(configPath);
          return Promise.resolve(true);
        },
      });
      const token = createPermissionsOverrideJwt(
        customPermissionsPath,
        derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY)
      );
      const response = await postLatchkey(dryRunRequest(), {
        [PERMISSIONS_OVERRIDE_HEADER]: token,
      });

      expect(response.status).toBe(200);
      expect(seenConfigPaths).toEqual([customPermissionsPath]);
    });

    it('returns 401 for an invalid permissions-override header', async () => {
      gateway = await createTestGateway(storedSlackCredentials);
      const response = await postLatchkey(dryRunRequest(), {
        [PERMISSIONS_OVERRIDE_HEADER]: 'not-a-jwt',
      });

      expect(response.status).toBe(401);
    });
  });

  describe('auth list', () => {
    it('should return empty object when no credentials stored', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({ command: 'auth list' });

      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: Record<string, unknown> };
      expect(Object.keys(body.result)).toHaveLength(0);
    });

    it('should return stored credentials with status', async () => {
      gateway = await createTestGateway({
        slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
      });
      const response = await postLatchkey({ command: 'auth list' });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: Record<
          string,
          Record<string, { credentialType: string; credentialStatus: string }>
        >;
      };
      expect(body.result.slack).toEqual({
        '': {
          credentialType: 'slack',
          credentialStatus: 'valid',
        },
      });
    });
  });

  describe('auth browser', () => {
    it('should return error for unknown service', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'auth browser',
        params: { serviceName: 'unknown-service' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Unknown service');
    });

    it('should return error when browser is disabled', async () => {
      const browserSlack: Service = createMockService({
        info: 'Test Slack service.',
        getSession: vi.fn().mockReturnValue({
          login: vi.fn(),
        }),
      });
      gateway = await createTestGateway(
        {},
        { baseServices: [browserSlack] },
        { browserDisabled: true }
      );
      const response = await postLatchkey({
        command: 'auth browser',
        params: { serviceName: 'slack' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('disabled');
    });

    it('should return error for service without browser support', async () => {
      const noLoginService: Service = createMockService({
        name: 'nologin',
        displayName: 'No Login Service',
        baseApiUrls: ['https://nologin.example.com/api/'],
        loginUrl: 'https://nologin.example.com',
        info: 'No browser login support.',
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn().mockResolvedValue(ApiCredentialStatus.Missing),
        setCredentialsExample: (serviceName: string) =>
          `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`,
        getSession: undefined,
      });

      gateway = await createTestGateway({}, { baseServices: [noLoginService] });
      const response = await postLatchkey({
        command: 'auth browser',
        params: { serviceName: 'nologin' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('does not support browser flows');
    });
  });

  describe('auth browser-prepare', () => {
    it('should return error for unknown service', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'auth browser-prepare',
        params: { serviceName: 'unknown-service' },
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Unknown service');
    });

    it('should return alreadyPrepared when service has no prepare step', async () => {
      gateway = await createTestGateway();
      const response = await postLatchkey({
        command: 'auth browser-prepare',
        params: { serviceName: 'slack' },
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: { alreadyPrepared: boolean };
      };
      // mockSlackService has getSession but no prepare, so alreadyPrepared = true
      expect(body.result.alreadyPrepared).toBe(true);
    });
  });

  describe('logging', () => {
    it('should log requests', async () => {
      gateway = await createTestGateway();
      await postLatchkey({ command: 'services list' });

      expect(logs.some((l) => l.includes('POST /latchkey/') && l.includes('services list'))).toBe(
        true
      );
    });
  });

  describe('path variants', () => {
    it('should handle /latchkey without trailing slash', async () => {
      gateway = await createTestGateway();
      const response = await globalThis.fetch(`${getHost()}/latchkey`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'services list' }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: string[] };
      expect(body.result).toBeDefined();
    });
  });
});
