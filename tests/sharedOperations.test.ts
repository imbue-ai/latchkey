import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import { ApiCredentialStore } from '../src/apiCredentials/store.js';
import { AuthorizationBearer, OAuthCredentials } from '../src/apiCredentials/base.js';
import { SlackApiCredentials } from '../src/services/slack.js';
import {
  PrepareInputInvalidError,
  PrepareNotSupportedError,
  Service,
} from '../src/services/core/base.js';
import { MockService } from './mockService.js';
import { GOOGLE_GMAIL } from '../src/services/google/gmail.js';
import { GOOGLE_DOCS } from '../src/services/google/docs.js';
import { NOTION_MCP } from '../src/services/notion-mcp.js';
import { FASTMAIL } from '../src/services/fastmail.js';
import { GITHUB } from '../src/services/github.js';
import { DROPBOX } from '../src/services/dropbox.js';
import { RegisteredService } from '../src/services/core/registered.js';
import { ServiceRegistry } from '../src/serviceRegistry.js';
import { saveBrowserConfig } from '../src/configDataStore.js';
import { Config } from '../src/config.js';
import {
  servicesList,
  servicesInfo,
  servicesPermissionSchemas,
  authList,
  authBrowser,
  authBrowserPrepare,
  prepareService,
  UnknownServiceError,
  AccountNotFoundError,
  NotAnMcpServiceError,
  PreparationRequiredError,
  SystemBrowserLoginNotSupportedError,
  LoginScopesNotSupportedError,
  InvalidLoginScopesError,
  SystemBrowserCannotBeEphemeralError,
} from '../src/sharedOperations.js';
import {
  BrowserFlowsNotSupportedError,
  GraphicalEnvironmentNotFoundError,
} from '../src/playwrightUtils.js';
import { CodedError, ErrorCodes } from '../src/errorMessages.js';
import { McpLoginFlow } from '../src/services/core/loginFlows/mcp.js';
import { resetAsyncSubprocessRunner, setAsyncSubprocessRunner } from '../src/curl.js';
import { CredentialsExpiredError, NoCredentialsForServiceError } from '../src/curlInjection.js';
import { McpToolMarksInsufficientError } from '../src/services/core/mcpPermissionSchemas.js';

const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

function writeSecureFile(path: string, content: string): void {
  const storage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
  storage.writeFile(path, content);
}

function createMockService(overrides: Partial<MockService> = {}): Service {
  return Object.assign(new MockService(), overrides);
}

function createMockConfig(overrides: Partial<Config> = {}): Config {
  const defaultConfig = new Config(() => undefined);
  const config = Object.assign(
    Object.create(Object.getPrototypeOf(defaultConfig) as object) as Config,
    defaultConfig,
    { encryptionKeyOverride: TEST_ENCRYPTION_KEY },
    overrides
  );
  return config;
}

describe('operations', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-ops-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createApiCredentialStore(
    credentialsData: Record<string, unknown> = {}
  ): ApiCredentialStore {
    const storePath = join(tempDir, 'credentials.json');
    // Store credentials under the default account, matching the on-disk layout.
    const nestedCredentials = Object.fromEntries(
      Object.entries(credentialsData).map(([service, creds]) => [service, { '': creds }])
    );
    writeSecureFile(storePath, JSON.stringify({ credentials: nestedCredentials }));
    const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
    return new ApiCredentialStore(storePath, encryptedStorage);
  }

  describe('servicesList', () => {
    it('should return sorted service names', () => {
      const serviceA = createMockService({ name: 'zzz-service' });
      const serviceB = createMockService({ name: 'aaa-service' });
      const registry = new ServiceRegistry([serviceA, serviceB]);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const result = servicesList(registry, store, config, {});

      expect(result).toEqual(['aaa-service', 'zzz-service']);
    });

    it('should filter to builtin services only', () => {
      const builtinService = createMockService({ name: 'slack' });
      const registeredService = new RegisteredService('my-gitlab', 'https://gitlab.example.com');
      const registry = new ServiceRegistry([builtinService]);
      registry.addService(registeredService);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const result = servicesList(registry, store, config, { builtin: true });

      expect(result).toContain('slack');
      expect(result).not.toContain('my-gitlab');
    });

    it('should filter to viable services with stored credentials', () => {
      const service = createMockService({ name: 'slack', getSession: undefined });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore({
        slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
      });
      const config = createMockConfig({ browserDisabled: true });

      const result = servicesList(registry, store, config, { viable: true });

      expect(result).toContain('slack');
    });

    it('should exclude non-viable services without credentials or browser', () => {
      const service = createMockService({ name: 'nologin', getSession: undefined });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore({});
      const config = createMockConfig();

      const result = servicesList(registry, store, config, { viable: true });

      expect(result).not.toContain('nologin');
    });
  });

  describe('servicesInfo', () => {
    it('should return service info', async () => {
      const service = createMockService();
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'slack');

      expect(info.type).toBe('built-in');
      expect(info.baseApiUrls).toEqual(['https://slack.com/api/']);
      expect(info.authOptions).toContain('browser');
      expect(info.authOptions).toContain('set');
      expect(info.capabilities).toEqual({
        detectsLoginAccount: true,
        systemBrowserLogin: false,
        scopes: [],
      });
      expect(info.credentials).toEqual({});
      expect(info.developerNotes).toBe('Test info for Slack service.');
    });

    it('should report that a service without getAccount does not detect the login account', async () => {
      const service = createMockService({ getAccount: undefined });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'slack');

      expect(info.capabilities).toEqual({
        detectsLoginAccount: false,
        systemBrowserLogin: false,
        scopes: [],
      });
    });

    it.each([
      ['a Google service', GOOGLE_GMAIL],
      ['a remote MCP service', NOTION_MCP],
      ['Fastmail', FASTMAIL],
    ])('reports that %s supports the system browser login', async (_name, service) => {
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, service.name);

      expect(info.capabilities.systemBrowserLogin).toBe(true);
    });

    it.each([
      ['a Google service', GOOGLE_GMAIL, 'https://www.googleapis.com/auth/gmail.modify'],
      ['Fastmail', FASTMAIL, 'urn:ietf:params:oauth:scope:mail'],
      ['GitHub', GITHUB, 'repo'],
      ['Dropbox', DROPBOX, 'files.content.read'],
    ])('lists the login scopes %s lets the user choose from', async (_name, service, scope) => {
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, service.name);

      expect(info.capabilities.scopes).toContain(scope);
    });

    it('lists the login scopes sorted', async () => {
      const info = await servicesInfo(
        new ServiceRegistry([GITHUB]),
        createApiCredentialStore(),
        createMockConfig(),
        GITHUB.name
      );

      expect(info.capabilities.scopes).toEqual([...info.capabilities.scopes].sort());
      expect(info.capabilities.scopes.length).toBeGreaterThan(1);
    });

    it('lists scopes that a login does not ask for by default', async () => {
      const readOnlyScope = 'https://www.googleapis.com/auth/documents.readonly';
      const registry = new ServiceRegistry([GOOGLE_DOCS]);

      const info = await servicesInfo(
        registry,
        createApiCredentialStore(),
        createMockConfig(),
        GOOGLE_DOCS.name
      );

      expect(info.capabilities.scopes).toContain(readOnlyScope);
    });

    it('reports the system browser login for a service registered with the mcp login flow', async () => {
      const flow = new McpLoginFlow({
        mcpEndpoint: 'https://mcp.example.com/mcp',
        tokenEndpoint: 'https://auth.example.com/token',
        registrationEndpoint: 'https://auth.example.com/register',
      });
      const registeredService = new RegisteredService('my-mcp', flow.baseApiUrl, {
        loginFlow: flow,
        loginUrl: 'https://auth.example.com/authorize',
      });
      const registry = new ServiceRegistry([]);
      registry.addService(registeredService);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'my-mcp');

      expect(info.capabilities).toEqual({
        detectsLoginAccount: false,
        systemBrowserLogin: true,
        scopes: [],
      });
    });

    it('should throw UnknownServiceError for unknown service', async () => {
      const registry = new ServiceRegistry([]);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      await expect(servicesInfo(registry, store, config, 'unknown')).rejects.toThrow(
        UnknownServiceError
      );
    });

    it('should exclude browser from authOptions when browser disabled', async () => {
      const service = createMockService();
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const config = createMockConfig({ browserDisabled: true });

      const info = await servicesInfo(registry, store, config, 'slack');

      expect(info.authOptions).toEqual(['set']);
    });

    it('should show user-registered type for registered services', async () => {
      const registeredService = new RegisteredService('my-gitlab', 'https://gitlab.example.com');
      const registry = new ServiceRegistry([]);
      registry.addService(registeredService);
      const store = createApiCredentialStore();
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'my-gitlab');

      expect(info.type).toBe('user-registered');
      expect(info.capabilities).toEqual({
        detectsLoginAccount: false,
        systemBrowserLogin: false,
        scopes: [],
      });
    });

    it('should return stored credentials keyed by account', async () => {
      const service = createMockService();
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      store.save('slack', new SlackApiCredentials('default-token', 'default-cookie'));
      store.save('slack', new SlackApiCredentials('work-token', 'work-cookie'), 'work@example.com');
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'slack');

      expect(info.credentials).toEqual({
        '': { credentialType: 'slack', credentialStatus: 'valid' },
        'work@example.com': { credentialType: 'slack', credentialStatus: 'valid' },
      });
    });

    it('should report until when credentials with a known lifetime work', async () => {
      const service = createMockService({ name: 'github' });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const validUntil = '2030-01-02T03:04:05.000Z';
      store.save('github', new AuthorizationBearer('ghp_token', validUntil));
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'github');

      expect(info.credentials).toEqual({
        '': { credentialType: 'authorizationBearer', credentialStatus: 'valid', validUntil },
      });
    });

    it('should report the scopes the credentials carry, and leave them out when unknown', async () => {
      const registry = new ServiceRegistry([createMockService({ name: 'github' })]);
      const store = createApiCredentialStore();
      store.save('github', new AuthorizationBearer('ghp_a', undefined, ['repo', 'gist']), 'scoped');
      // Listed sorted, whatever order the login recorded them in.
      store.save('github', new AuthorizationBearer('ghp_b'), 'by-hand');

      const info = await servicesInfo(registry, store, createMockConfig(), 'github');

      expect(info.credentials.scoped?.scopes).toEqual(['gist', 'repo']);
      expect(info.credentials['by-hand']).not.toHaveProperty('scopes');
    });

    it('should leave out validUntil when the lifetime is unknown', async () => {
      const service = createMockService({ name: 'github' });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      store.save('github', new AuthorizationBearer('ghp_token'));
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'github');

      expect(Object.keys(info.credentials[''] ?? {})).toEqual([
        'credentialType',
        'credentialStatus',
      ]);
    });

    it('should not report validUntil for refreshable credentials with an expiring access token', async () => {
      const service = createMockService({
        name: 'oauth-service',
        refreshCredentials: vi.fn().mockResolvedValue(null),
      });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const accessTokenExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
      store.save(
        'oauth-service',
        new OAuthCredentials(
          'client-id',
          'client-secret',
          'access',
          'refresh',
          accessTokenExpiresAt
        )
      );
      const config = createMockConfig();

      const info = await servicesInfo(registry, store, config, 'oauth-service');

      expect(info.credentials).toEqual({
        '': { credentialType: 'oauth', credentialStatus: 'valid' },
      });
      expect(info.credentials['']).not.toHaveProperty('validUntil');
    });
  });

  describe('servicesPermissionSchemas', () => {
    afterEach(() => {
      resetAsyncSubprocessRunner();
    });

    function createRegistryWithMcpService(): ServiceRegistry {
      const flow = new McpLoginFlow({
        mcpEndpoint: 'https://mcp.example.com/mcp',
        tokenEndpoint: 'https://auth.example.com/token',
        registrationEndpoint: 'https://auth.example.com/register',
      });
      const registry = new ServiceRegistry([]);
      registry.addService(
        new RegisteredService('my-mcp', flow.baseApiUrl, {
          loginFlow: flow,
          loginUrl: 'https://auth.example.com/authorize',
        })
      );
      return registry;
    }

    /** Returns the curl arguments of each request made. */
    function answerToolsListWith(tools: readonly unknown[]): readonly (readonly string[])[] {
      const observedArguments: (readonly string[])[] = [];
      setAsyncSubprocessRunner((args) => {
        observedArguments.push(args);
        return Promise.resolve({
          returncode: 0,
          stdout: Buffer.from(
            `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } })}\n200`
          ),
          stderr: '',
        });
      });
      return observedArguments;
    }

    const storedCredentials = { 'my-mcp': { objectType: 'authorizationBearer', token: 'token-1' } };

    it('generates the schemas of a service registered with the mcp login flow', async () => {
      const observedArguments = answerToolsListWith([
        { name: 'list_items', annotations: { readOnlyHint: true } },
        { name: 'delete_item', annotations: { readOnlyHint: false } },
      ]);

      const result = await servicesPermissionSchemas(
        createRegistryWithMcpService(),
        createApiCredentialStore(storedCredentials),
        createMockConfig(),
        'my-mcp'
      );

      expect(Object.keys(result.schemas)).toEqual([
        'my-mcp-api',
        'my-mcp-session',
        'my-mcp-read-all',
        'my-mcp-write-all',
      ]);
      for (const curlArguments of observedArguments) {
        expect(curlArguments[curlArguments.length - 1]).toBe('https://mcp.example.com/mcp');
        expect(curlArguments).toContain('Authorization: Bearer token-1');
      }
    });

    it('uses the credentials of the given account', async () => {
      const observedArguments = answerToolsListWith([
        { name: 'list_items', annotations: { readOnlyHint: true } },
      ]);
      const store = createApiCredentialStore(storedCredentials);
      store.save('my-mcp', new AuthorizationBearer('token-work'), 'work');

      await servicesPermissionSchemas(
        createRegistryWithMcpService(),
        store,
        createMockConfig(),
        'my-mcp',
        'work'
      );

      for (const curlArguments of observedArguments) {
        expect(curlArguments).toContain('Authorization: Bearer token-work');
      }
    });

    it('rejects expired credentials that cannot be refreshed', async () => {
      const store = createApiCredentialStore();
      const expiredAt = new Date(Date.now() - 3_600_000).toISOString();
      store.save(
        'my-mcp',
        new OAuthCredentials('client-id', 'client-secret', 'access', undefined, expiredAt)
      );

      await expect(
        servicesPermissionSchemas(
          createRegistryWithMcpService(),
          store,
          createMockConfig({ credentialsRefreshDisabled: true }),
          'my-mcp'
        )
      ).rejects.toThrow(CredentialsExpiredError);
    });

    it('generates the schemas of a built-in MCP service', async () => {
      answerToolsListWith([{ name: 'search', annotations: { readOnlyHint: true } }]);

      const result = await servicesPermissionSchemas(
        new ServiceRegistry([NOTION_MCP]),
        createApiCredentialStore({
          'notion-mcp': { objectType: 'authorizationBearer', token: 'token-1' },
        }),
        createMockConfig(),
        'notion-mcp'
      );

      expect(Object.keys(result.schemas)).toContain('notion-mcp-read-all');
    });

    it('generates nothing when the server does not mark every tool', async () => {
      answerToolsListWith([
        { name: 'list_items', annotations: { readOnlyHint: true } },
        { name: 'delete_item' },
      ]);

      await expect(
        servicesPermissionSchemas(
          createRegistryWithMcpService(),
          createApiCredentialStore(storedCredentials),
          createMockConfig(),
          'my-mcp'
        )
      ).rejects.toThrow(McpToolMarksInsufficientError);
    });

    it('rejects a service that is not an MCP server', async () => {
      await expect(
        servicesPermissionSchemas(
          new ServiceRegistry([createMockService()]),
          createApiCredentialStore(),
          createMockConfig(),
          'slack'
        )
      ).rejects.toThrow(NotAnMcpServiceError);
    });

    it('rejects a service without stored credentials', async () => {
      await expect(
        servicesPermissionSchemas(
          createRegistryWithMcpService(),
          createApiCredentialStore(),
          createMockConfig(),
          'my-mcp'
        )
      ).rejects.toThrow(NoCredentialsForServiceError);
    });

    it('rejects an unknown service', async () => {
      await expect(
        servicesPermissionSchemas(
          new ServiceRegistry([]),
          createApiCredentialStore(),
          createMockConfig(),
          'nope'
        )
      ).rejects.toThrow(UnknownServiceError);
    });
  });

  describe('authList', () => {
    it('should return stored credentials with status', async () => {
      const service = createMockService();
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore({
        slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
      });

      const result = await authList(registry, store, createMockConfig());

      expect(result.slack).toEqual({
        '': {
          credentialType: 'slack',
          credentialStatus: 'valid',
        },
      });
    });

    it('should return empty object when no credentials stored', async () => {
      const registry = new ServiceRegistry([]);
      const store = createApiCredentialStore({});

      const result = await authList(registry, store, createMockConfig());

      expect(Object.keys(result)).toHaveLength(0);
    });

    it('should omit stored credentials for services not in the registry', async () => {
      const service = createMockService();
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore({
        slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
        unknown: { objectType: 'rawCurl', curlArguments: ['-H', 'X-Token: secret'] },
      });

      const result = await authList(registry, store, createMockConfig());

      expect(Object.keys(result)).toEqual(['slack']);
      expect(result.unknown).toBeUndefined();
    });
  });

  describe('authBrowser', () => {
    it('should throw UnknownServiceError for unknown service', async () => {
      const registry = new ServiceRegistry([]);
      const store = createApiCredentialStore();
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      await expect(
        authBrowser(registry, store, encryptedStorage, config, 'unknown')
      ).rejects.toThrow(UnknownServiceError);
    });

    it('should throw BrowserFlowsNotSupportedError when service has no browser support', async () => {
      const service = createMockService({ getSession: undefined });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      await expect(authBrowser(registry, store, encryptedStorage, config, 'slack')).rejects.toThrow(
        BrowserFlowsNotSupportedError
      );
    });

    describe('with the system browser', () => {
      const originalPlatform = process.platform;

      beforeEach(() => {
        // Pretend we are on macOS so the graphical-environment check passes
        // without relying on DISPLAY being set.
        Object.defineProperty(process, 'platform', { value: 'darwin' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      });

      it('refuses a service whose login needs the browser Latchkey controls, with an error code', async () => {
        const login = vi.fn();
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: false }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig();

        const loginAttempt = authBrowser(
          registry,
          store,
          encryptedStorage,
          config,
          'slack',
          undefined,
          {
            systemBrowser: true,
          }
        );

        await expect(loginAttempt).rejects.toThrow(SystemBrowserLoginNotSupportedError);
        await expect(loginAttempt).rejects.toMatchObject({
          errorCode: ErrorCodes.systemBrowserLoginNotSupported,
        });
        await expect(loginAttempt).rejects.toBeInstanceOf(CodedError);
        expect(login).not.toHaveBeenCalled();
      });

      it('leaves the decision to a session that supports the system browser only sometimes', async () => {
        const login = vi.fn().mockRejectedValue(new SystemBrowserLoginNotSupportedError('slack'));
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: 'sometimes' }),
        });
        const config = createMockConfig({ directory: tempDir });

        await expect(
          authBrowser(
            new ServiceRegistry([service]),
            createApiCredentialStore(),
            new EncryptedStorage(TEST_ENCRYPTION_KEY),
            config,
            'slack',
            undefined,
            { systemBrowser: true }
          )
        ).rejects.toThrow(SystemBrowserLoginNotSupportedError);
        expect(login).toHaveBeenCalled();

        const info = await servicesInfo(
          new ServiceRegistry([service]),
          createApiCredentialStore(),
          config,
          'slack',
          true
        );
        expect(info.capabilities.systemBrowserLogin).toBe(false);
      });

      it('prefers the preparation over stored account credentials of another kind', async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: '',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: true }),
        });
        const store = createApiCredentialStore({
          slack: { objectType: 'authorizationBearer', token: 'old-token' },
        });
        const preparation = OAuthCredentials.prepared('client-id', 'client-secret');
        store.savePreparation('slack', preparation);

        await authBrowser(
          new ServiceRegistry([service]),
          store,
          new EncryptedStorage(TEST_ENCRYPTION_KEY),
          createMockConfig({ directory: tempDir }),
          'slack',
          '',
          { systemBrowser: true }
        );

        expect(login.mock.calls[0]?.[2]).toEqual(preparation);
      });

      it('logs in without a browser configured by ensure-browser', async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: true }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        // No saveBrowserConfig: the system browser needs none.
        const config = createMockConfig({ directory: tempDir });

        const result = await authBrowser(
          registry,
          store,
          encryptedStorage,
          config,
          'slack',
          undefined,
          {
            systemBrowser: true,
          }
        );

        expect(result).toEqual({ account: 'user@example.com' });
        expect(login).toHaveBeenCalledWith(encryptedStorage, {}, undefined, {
          systemBrowser: true,
        });
      });

      it('refuses to run with the ephemeral browser setting, with an error code', async () => {
        const login = vi.fn();
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: true }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir, browserEphemeral: true });

        const loginAttempt = authBrowser(
          registry,
          store,
          encryptedStorage,
          config,
          'slack',
          undefined,
          { systemBrowser: true }
        );

        await expect(loginAttempt).rejects.toThrow(SystemBrowserCannotBeEphemeralError);
        await expect(loginAttempt).rejects.toMatchObject({
          errorCode: ErrorCodes.systemBrowserCannotBeEphemeral,
        });
        expect(login).not.toHaveBeenCalled();
      });

      it('still requires a graphical environment', async () => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        const originalDisplay = process.env.DISPLAY;
        const originalWayland = process.env.WAYLAND_DISPLAY;
        delete process.env.DISPLAY;
        delete process.env.WAYLAND_DISPLAY;
        try {
          const service = createMockService({
            getSession: vi.fn().mockReturnValue({ login: vi.fn(), supportsSystemBrowser: true }),
          });
          const registry = new ServiceRegistry([service]);
          const store = createApiCredentialStore();
          const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
          const config = createMockConfig({ directory: tempDir });

          await expect(
            authBrowser(registry, store, encryptedStorage, config, 'slack', undefined, {
              systemBrowser: true,
            })
          ).rejects.toThrow(GraphicalEnvironmentNotFoundError);
        } finally {
          if (originalDisplay !== undefined) {
            process.env.DISPLAY = originalDisplay;
          }
          if (originalWayland !== undefined) {
            process.env.WAYLAND_DISPLAY = originalWayland;
          }
        }
      });
    });

    it('should throw PreparationRequiredError when prepare is required but not done', async () => {
      const service = createMockService({
        getSession: vi.fn().mockReturnValue({
          prepare: vi.fn(),
          login: vi.fn(),
        }),
      });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore({});
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      await expect(authBrowser(registry, store, encryptedStorage, config, 'slack')).rejects.toThrow(
        PreparationRequiredError
      );
    });

    it('stores credentials under the account reported by the login flow', async () => {
      const originalPlatform = process.platform;
      // Pretend we are on macOS so the graphical-environment check passes
      // without relying on DISPLAY being set.
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        // A valid browser config is required for the login flow to start; point
        // it at any existing file.
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        const result = await authBrowser(registry, store, encryptedStorage, config, 'slack');

        expect(result).toEqual({ account: 'user@example.com' });
        expect(store.listAccounts('slack')).toEqual(['user@example.com']);
        expect(store.get('slack', 'user@example.com')).toBeInstanceOf(SlackApiCredentials);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('omits the browser state path when ephemeral browser mode is enabled', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({
          directory: tempDir,
          browserEphemeral: true,
        });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        await authBrowser(registry, store, encryptedStorage, config, 'slack');

        const launchOptions = login.mock.calls[0]?.[1] as { browserStatePath?: string };
        expect(launchOptions.browserStatePath).toBeUndefined();
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    describe('with chosen scopes', () => {
      function attemptLogin(session: object, scopes: readonly string[]) {
        const service = createMockService({ getSession: vi.fn().mockReturnValue(session) });
        return authBrowser(
          new ServiceRegistry([service]),
          createApiCredentialStore(),
          new EncryptedStorage(TEST_ENCRYPTION_KEY),
          createMockConfig(),
          'slack',
          undefined,
          { scopes }
        );
      }

      it('refuses a service whose login offers no choice of scopes', async () => {
        const login = vi.fn();

        const loginAttempt = attemptLogin({ login }, ['read']);

        await expect(loginAttempt).rejects.toThrow(LoginScopesNotSupportedError);
        await expect(loginAttempt).rejects.toMatchObject({
          errorCode: ErrorCodes.loginScopesNotSupported,
        });
        expect(login).not.toHaveBeenCalled();
      });

      it.each([
        ['a scope the service does not offer', ['read', 'admin']],
        ['no scopes at all', []],
      ])('refuses %s', async (_name, scopes) => {
        const login = vi.fn();

        const loginAttempt = attemptLogin(
          { login, defaultScopes: ['read'], additionalScopes: ['write'] },
          scopes
        );

        await expect(loginAttempt).rejects.toThrow(InvalidLoginScopesError);
        await expect(loginAttempt).rejects.toMatchObject({
          errorCode: ErrorCodes.invalidLoginScopes,
        });
        await expect(loginAttempt).rejects.toThrow('Available scopes: read, write.');
        expect(login).not.toHaveBeenCalled();
      });
    });

    it.each([
      ['passes a strict login on to the session', { strict: true }],
      ['logs in leniently by default', undefined],
    ])('%s', async (_name, loginOptions) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        await authBrowser(
          registry,
          store,
          encryptedStorage,
          config,
          'slack',
          undefined,
          loginOptions
        );

        expect(login.mock.calls[0]?.[3]).toEqual(loginOptions ?? {});
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('passes the browser state path when ephemeral browser mode is disabled', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        await authBrowser(registry, store, encryptedStorage, config, 'slack');

        const launchOptions = login.mock.calls[0]?.[1] as { browserStatePath?: string };
        expect(launchOptions.browserStatePath).toBe(config.browserStatePath);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('logs in to an additional account without ambiguity', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('second-token', 'second-cookie'),
          account: 'second@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.save(
          'slack',
          new SlackApiCredentials('first-token', 'first-cookie'),
          'first@example.com'
        );
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        const result = await authBrowser(registry, store, encryptedStorage, config, 'slack');

        expect(result).toEqual({ account: 'second@example.com' });
        expect(store.listAccounts('slack')).toEqual(['first@example.com', 'second@example.com']);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('uses the stored preparation for login and keeps it for future logins', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const preparedClient = new OAuthCredentials('client-id', 'client-secret');
        const fullCredentials = new OAuthCredentials(
          'client-id',
          'client-secret',
          'access-token',
          'refresh-token'
        );
        const login = vi.fn().mockResolvedValue({
          credentials: fullCredentials,
          account: 'user@example.com',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.savePreparation('slack', preparedClient);
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        const result = await authBrowser(registry, store, encryptedStorage, config, 'slack');

        expect(result).toEqual({ account: 'user@example.com' });
        expect(store.listAccounts('slack')).toEqual(['user@example.com']);
        const reusedCredentials = login.mock.calls[0]?.[2] as OAuthCredentials;
        expect(reusedCredentials.clientId).toBe('client-id');
        // The preparation stays around so another account can log in with the
        // same client.
        expect(store.getPreparation('slack')).toBeInstanceOf(OAuthCredentials);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it("reuses the named account's credentials when an account is given", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const existingCredentials = new OAuthCredentials(
          'client-id',
          'client-secret',
          'old-access-token',
          'old-refresh-token'
        );
        const login = vi.fn().mockResolvedValue({
          credentials: new OAuthCredentials(
            'client-id',
            'client-secret',
            'new-access-token',
            'new-refresh-token'
          ),
          account: 'second@example.com',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.save('slack', existingCredentials, 'first@example.com');
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        const result = await authBrowser(
          registry,
          store,
          encryptedStorage,
          config,
          'slack',
          'first@example.com'
        );

        expect(result).toEqual({ account: 'second@example.com' });
        expect(store.listAccounts('slack')).toEqual(['first@example.com', 'second@example.com']);
        const reusedCredentials = login.mock.calls[0]?.[2] as OAuthCredentials;
        expect(reusedCredentials.accessToken).toBe('old-access-token');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('throws AccountNotFoundError when the given account has no credentials', async () => {
      const service = createMockService({
        getSession: vi.fn().mockReturnValue({ login: vi.fn() }),
      });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      await expect(
        authBrowser(registry, store, encryptedStorage, config, 'slack', 'missing@example.com')
      ).rejects.toThrow(AccountNotFoundError);
    });

    describe('with account detection turned off', () => {
      function createDetectingService(): { service: Service; login: ReturnType<typeof vi.fn> } {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('fresh-token', 'fresh-cookie'),
          account: 'detected@example.com',
        });
        return {
          service: createMockService({ getSession: vi.fn().mockReturnValue({ login }) }),
          login,
        };
      }

      function prepareBrowserConfig(): Config {
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });
        return config;
      }

      let originalPlatform: NodeJS.Platform;

      beforeEach(() => {
        originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'darwin' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      });

      it('stores the login under the named account, even one that is not stored yet', async () => {
        const { service } = createDetectingService();
        const store = createApiCredentialStore();

        const result = await authBrowser(
          new ServiceRegistry([service]),
          store,
          new EncryptedStorage(TEST_ENCRYPTION_KEY),
          prepareBrowserConfig(),
          'slack',
          'work',
          { detectAccount: false }
        );

        expect(result).toEqual({ account: 'work' });
        expect(store.listAccounts('slack')).toEqual(['work']);
      });

      it('stores the login under the default account when none is named', async () => {
        const { service } = createDetectingService();
        const store = createApiCredentialStore();

        const result = await authBrowser(
          new ServiceRegistry([service]),
          store,
          new EncryptedStorage(TEST_ENCRYPTION_KEY),
          prepareBrowserConfig(),
          'slack',
          undefined,
          { detectAccount: false }
        );

        expect(result).toEqual({ account: '' });
        expect(store.listAccounts('slack')).toEqual(['']);
      });

      it('does not pass the setting on to the session', async () => {
        const { service, login } = createDetectingService();

        await authBrowser(
          new ServiceRegistry([service]),
          createApiCredentialStore(),
          new EncryptedStorage(TEST_ENCRYPTION_KEY),
          prepareBrowserConfig(),
          'slack',
          'work',
          { strict: true, detectAccount: false }
        );

        expect(login.mock.calls[0]?.[3]).toEqual({ strict: true });
      });
    });

    // The short version of this error ("no credentials stored for account X")
    // read as an instruction to go and create that account, which is the one
    // thing that cannot help here.
    describe('the AccountNotFoundError message', () => {
      async function captureMessage(storedAccounts: readonly string[]): Promise<string> {
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login: vi.fn() }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        for (const storedAccount of storedAccounts) {
          store.save('slack', new SlackApiCredentials('token', 'cookie'), storedAccount);
        }
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        try {
          await authBrowser(
            registry,
            store,
            encryptedStorage,
            createMockConfig(),
            'slack',
            'missing@example.com'
          );
        } catch (error) {
          return (error as Error).message;
        }
        throw new Error('expected authBrowser to reject');
      }

      it('lists the accounts that are stored, ready to be passed back', async () => {
        const message = await captureMessage(['', 'bob@example.com']);
        expect(message).toContain("Stored accounts: '', 'bob@example.com'.");
      });

      it('points at a login without --account as the way to add an account', async () => {
        const message = await captureMessage(['bob@example.com']);
        expect(message).toContain("run 'latchkey auth browser slack' without --account");
      });

      it('does not offer to add "another" account when none are stored', async () => {
        const message = await captureMessage([]);
        expect(message).toContain("No accounts are stored for 'slack' yet.");
        expect(message).not.toContain('another account');
      });
    });

    // A service that leaves getAccount unimplemented has no identity to
    // report, so --account names the account instead of merely selecting the
    // OAuth client to reuse. Without that, such a service could only ever hold
    // a single account's worth of credentials.
    describe('for a service that cannot name its own accounts', () => {
      // The login reports an account even though the service declares no
      // identity: that is what a registered service built on a family does,
      // since it runs the family's session and the family names accounts from
      // its own public API host. The name is meaningless here, so it is
      // discarded.
      function createAccountlessService(sessionOverrides: Record<string, unknown> = {}): Service {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('fresh-token', 'fresh-cookie'),
          account: 'family@example.com',
        });
        return createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ login, ...sessionOverrides }),
        });
      }

      function prepareBrowserConfig(): Config {
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });
        return config;
      }

      let originalPlatform: NodeJS.Platform;

      beforeEach(() => {
        originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'darwin' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      });

      it('stores the login under the account the user named', async () => {
        const service = createAccountlessService();
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        const result = await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'work'
        );

        expect(result).toEqual({ account: 'work' });
        expect(store.listAccounts('slack')).toEqual(['work']);
      });

      it('keeps several accounts side by side', async () => {
        const service = createAccountlessService();
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.save(
          'slack',
          new SlackApiCredentials('personal-token', 'personal-cookie'),
          'personal'
        );
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'work'
        );

        expect(store.listAccounts('slack')).toEqual(['personal', 'work']);
      });

      it('falls back to the default account when no account is named', async () => {
        const service = createAccountlessService();
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        const result = await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack'
        );

        expect(result).toEqual({ account: '' });
        expect(store.listAccounts('slack')).toEqual(['']);
      });

      it('discards the account the login reported when one is named', async () => {
        const service = createAccountlessService();
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'work'
        );

        expect(store.listAccounts('slack')).toEqual(['work']);
      });

      it('replaces the default account on a second login without --account', async () => {
        const service = createAccountlessService();
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = prepareBrowserConfig();

        await authBrowser(registry, store, encryptedStorage, config, 'slack');
        await authBrowser(registry, store, encryptedStorage, config, 'slack');

        expect(store.listAccounts('slack')).toEqual(['']);
      });

      it('reuses the preparation when the named account is new', async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new OAuthCredentials('client-id', 'client-secret', 'access-token'),
          account: '',
        });
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.savePreparation('slack', new OAuthCredentials('client-id', 'client-secret'));
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        const result = await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'work'
        );

        expect(result).toEqual({ account: 'work' });
        const reusedCredentials = login.mock.calls[0]?.[2] as OAuthCredentials;
        expect(reusedCredentials.clientId).toBe('client-id');
      });

      it("prefers the named account's own credentials over the preparation", async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new OAuthCredentials('work-client', 'work-secret', 'new-access-token'),
          account: '',
        });
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.savePreparation('slack', new OAuthCredentials('prepared-client', 'prepared-secret'));
        store.save(
          'slack',
          new OAuthCredentials('work-client', 'work-secret', 'old-access-token'),
          'work'
        );
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'work'
        );

        const reusedCredentials = login.mock.calls[0]?.[2] as OAuthCredentials;
        expect(reusedCredentials.clientId).toBe('work-client');
        expect(reusedCredentials.accessToken).toBe('old-access-token');
      });

      it('uses the given preparation in place of the stored one and the account credentials', async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new OAuthCredentials('given-client', 'given-secret', 'new-access-token'),
          account: '',
        });
        const prepareFromJson = vi
          .fn()
          .mockReturnValue(OAuthCredentials.prepared('given-client', 'given-secret'));
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
          prepareFromJson,
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.savePreparation('slack', new OAuthCredentials('prepared-client', 'prepared-secret'));
        store.save(
          'slack',
          new OAuthCredentials('work-client', 'work-secret', 'old-access-token'),
          'work'
        );
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'work',
          { withPreparation: '{"clientId":"given-client","clientSecret":"given-secret"}' }
        );

        expect(prepareFromJson).toHaveBeenCalledWith({
          clientId: 'given-client',
          clientSecret: 'given-secret',
        });
        const usedCredentials = login.mock.calls[0]?.[2] as OAuthCredentials;
        expect(usedCredentials.clientId).toBe('given-client');
        expect(usedCredentials.accessToken).toBeUndefined();
        // The given preparation applies to this login only.
        expect((store.getPreparation('slack') as OAuthCredentials).clientId).toBe(
          'prepared-client'
        );
      });

      it('lets the given preparation stand in for a missing stored one', async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new OAuthCredentials('given-client', 'given-secret', 'new-access-token'),
          account: '',
        });
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
          prepareFromJson: vi
            .fn()
            .mockReturnValue(OAuthCredentials.prepared('given-client', 'given-secret')),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          undefined,
          { withPreparation: '{"clientId":"given-client","clientSecret":"given-secret"}' }
        );

        expect((login.mock.calls[0]?.[2] as OAuthCredentials).clientId).toBe('given-client');
        expect(store.getPreparation('slack')).toBeNull();
      });

      it('does not require the named account to exist when a preparation is given', async () => {
        const login = vi.fn().mockResolvedValue({
          credentials: new OAuthCredentials('given-client', 'given-secret', 'new-access-token'),
          account: 'detected',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
          prepareFromJson: vi
            .fn()
            .mockReturnValue(OAuthCredentials.prepared('given-client', 'given-secret')),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        const result = await authBrowser(
          registry,
          store,
          encryptedStorage,
          prepareBrowserConfig(),
          'slack',
          'missing',
          { withPreparation: '{"clientId":"given-client","clientSecret":"given-secret"}' }
        );

        expect(result).toEqual({ account: 'detected' });
        expect((login.mock.calls[0]?.[2] as OAuthCredentials).clientId).toBe('given-client');
      });

      it('rejects a given preparation that is not valid JSON before logging in', async () => {
        const login = vi.fn();
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login }),
          prepareFromJson: vi.fn(),
        });
        const registry = new ServiceRegistry([service]);
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await expect(
          authBrowser(
            registry,
            createApiCredentialStore(),
            encryptedStorage,
            prepareBrowserConfig(),
            'slack',
            undefined,
            { withPreparation: '{not json' }
          )
        ).rejects.toThrow(PrepareInputInvalidError);
        expect(login).not.toHaveBeenCalled();
      });

      it('rejects a given preparation for a service that does not support prepare', async () => {
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ login: vi.fn() }),
        });
        const registry = new ServiceRegistry([service]);
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await expect(
          authBrowser(
            registry,
            createApiCredentialStore(),
            encryptedStorage,
            prepareBrowserConfig(),
            'slack',
            undefined,
            { withPreparation: '{}' }
          )
        ).rejects.toThrow(PrepareNotSupportedError);
      });

      it('still requires a preparation when the service has none', async () => {
        const service = createMockService({
          getAccount: undefined,
          getSession: vi.fn().mockReturnValue({ prepare: vi.fn(), login: vi.fn() }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);

        await expect(
          authBrowser(registry, store, encryptedStorage, createMockConfig(), 'slack', 'work')
        ).rejects.toThrow(PreparationRequiredError);
      });
    });

    it('keeps complete default-account credentials when a login adds a named account', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('named-token', 'named-cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.save('slack', new SlackApiCredentials('default-token', 'default-cookie'), '');
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        await authBrowser(registry, store, encryptedStorage, config, 'slack');

        expect(store.listAccounts('slack')).toEqual(['', 'user@example.com']);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });
  });

  describe('authBrowserPrepare', () => {
    it('should throw UnknownServiceError for unknown service', async () => {
      const registry = new ServiceRegistry([]);
      const store = createApiCredentialStore();
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      await expect(
        authBrowserPrepare(registry, store, encryptedStorage, config, 'unknown')
      ).rejects.toThrow(UnknownServiceError);
    });

    it('should return alreadyPrepared true when service has no prepare step', async () => {
      const service = createMockService({
        getSession: vi.fn().mockReturnValue({
          login: vi.fn(),
          // No prepare method
        }),
      });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      const result = await authBrowserPrepare(registry, store, encryptedStorage, config, 'slack');

      expect(result.alreadyPrepared).toBe(true);
    });

    it('re-runs the prepare flow when a preparation already exists', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const prepare = vi
          .fn()
          .mockResolvedValue(new OAuthCredentials('new-client-id', 'new-client-secret'));
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({
            prepare,
            login: vi.fn(),
          }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        store.savePreparation('slack', new OAuthCredentials('client-id', 'client-secret'));
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        const result = await authBrowserPrepare(registry, store, encryptedStorage, config, 'slack');

        expect(result).toEqual({ alreadyPrepared: false });
        expect(prepare).toHaveBeenCalledOnce();
        // The new preparation overwrites the previous one.
        const preparation = store.getPreparation('slack') as OAuthCredentials;
        expect(preparation.clientId).toBe('new-client-id');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('should return alreadyPrepared true when service has no getSession', async () => {
      const service = createMockService({ getSession: undefined });
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();
      const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
      const config = createMockConfig();

      const result = await authBrowserPrepare(registry, store, encryptedStorage, config, 'slack');

      expect(result.alreadyPrepared).toBe(true);
    });

    it("stores the prepared credentials as the service's preparation", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const prepare = vi
          .fn()
          .mockResolvedValue(new OAuthCredentials('client-id', 'client-secret'));
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ prepare, login: vi.fn() }),
        });
        const registry = new ServiceRegistry([service]);
        const store = createApiCredentialStore();
        const encryptedStorage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
        const config = createMockConfig({ directory: tempDir });
        saveBrowserConfig(config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        const result = await authBrowserPrepare(registry, store, encryptedStorage, config, 'slack');

        expect(result).toEqual({ alreadyPrepared: false });
        expect(store.getPreparation('slack')).toBeInstanceOf(OAuthCredentials);
        // Preparations are not account credentials.
        expect(store.listAccounts('slack')).toEqual([]);
        expect(prepare).toHaveBeenCalledOnce();
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });
  });

  describe('prepareService', () => {
    it('stores a token-less OAuth preparation for a Google service and returns the result', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      const result = prepareService(
        registry,
        store,
        'google-gmail',
        JSON.stringify({ clientId: 'cid', clientSecret: 'csecret' })
      );

      expect(result).toEqual({ serviceName: 'google-gmail', credentialType: 'oauth' });
      const stored = store.getPreparation('google-gmail');
      expect(stored).toBeInstanceOf(OAuthCredentials);
      const oauth = stored as OAuthCredentials;
      expect(oauth.clientId).toBe('cid');
      expect(oauth.clientSecret).toBe('csecret');
      expect(oauth.accessToken).toBeUndefined();
      expect(oauth.refreshToken).toBeUndefined();
      // Preparations do not touch the credentials section.
      expect(store.get('google-gmail')).toBeNull();
    });

    it('overwrites an existing preparation unconditionally', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();
      store.savePreparation('google-gmail', new OAuthCredentials('old-id', 'old-secret'));

      prepareService(
        registry,
        store,
        'google-gmail',
        JSON.stringify({ clientId: 'new-id', clientSecret: 'new-secret' })
      );

      expect((store.getPreparation('google-gmail') as OAuthCredentials).clientId).toBe('new-id');
      expect((store.getPreparation('google-gmail') as OAuthCredentials).clientSecret).toBe(
        'new-secret'
      );
    });

    it('throws UnknownServiceError for an unknown service', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      expect(() => prepareService(registry, store, 'nope', '{}')).toThrow(UnknownServiceError);
    });

    it('throws PrepareNotSupportedError for a service without a prepare schema, storing nothing', () => {
      const registry = new ServiceRegistry([createMockService({ name: 'slack' })]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(
          registry,
          store,
          'slack',
          JSON.stringify({ clientId: 'a', clientSecret: 'b' })
        )
      ).toThrow(PrepareNotSupportedError);
      expect(store.getPreparation('slack')).toBeNull();
    });

    it('rejects malformed JSON without storing anything', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      expect(() => prepareService(registry, store, 'google-gmail', '{not valid')).toThrow(
        PrepareInputInvalidError
      );
      expect(store.getPreparation('google-gmail')).toBeNull();
    });

    it('rejects input missing required fields without storing anything', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(registry, store, 'google-gmail', JSON.stringify({ clientId: 'only-id' }))
      ).toThrow(PrepareInputInvalidError);
      expect(store.getPreparation('google-gmail')).toBeNull();
    });

    it('rejects unknown keys (strict schema)', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(
          registry,
          store,
          'google-gmail',
          JSON.stringify({ clientId: 'a', clientSecret: 'b', extra: 'nope' })
        )
      ).toThrow(PrepareInputInvalidError);
      expect(store.getPreparation('google-gmail')).toBeNull();
    });

    it('rejects empty string fields', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(
          registry,
          store,
          'google-gmail',
          JSON.stringify({ clientId: '', clientSecret: 'b' })
        )
      ).toThrow(PrepareInputInvalidError);
    });

    it('stores a token-less OAuth client id for notion-mcp (public client, no secret)', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      const result = prepareService(
        registry,
        store,
        'notion-mcp',
        JSON.stringify({ clientId: 'notion-client-id' })
      );

      expect(result).toEqual({ serviceName: 'notion-mcp', credentialType: 'oauth' });
      const stored = store.getPreparation('notion-mcp');
      expect(stored).toBeInstanceOf(OAuthCredentials);
      const oauth = stored as OAuthCredentials;
      expect(oauth.clientId).toBe('notion-client-id');
      expect(oauth.clientSecret).toBe('');
      expect(oauth.accessToken).toBeUndefined();
      expect(oauth.refreshToken).toBeUndefined();
    });

    it('rejects a notion-mcp clientSecret (unknown key, strict schema)', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(
          registry,
          store,
          'notion-mcp',
          JSON.stringify({ clientId: 'a', clientSecret: 'b' })
        )
      ).toThrow(PrepareInputInvalidError);
      expect(store.getPreparation('notion-mcp')).toBeNull();
    });

    it('stores a prepared redirect URI alongside the client for a Google service', () => {
      const registry = new ServiceRegistry([GOOGLE_GMAIL]);
      const store = createApiCredentialStore();

      prepareService(
        registry,
        store,
        'google-gmail',
        JSON.stringify({
          clientId: 'cid',
          clientSecret: 'csecret',
          redirectUri: 'https://example.com/oauth-callback/',
          statePayload: 'payload',
        })
      );

      const preparation = store.getPreparation('google-gmail') as OAuthCredentials;
      expect(preparation.redirectUri).toBe('https://example.com/oauth-callback/');
      expect(preparation.statePayload).toBe('payload');
    });

    it('stores a prepared redirect URI for notion-mcp', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      prepareService(
        registry,
        store,
        'notion-mcp',
        JSON.stringify({
          clientId: 'notion-client-id',
          redirectUri: 'https://example.com/oauth-callback/',
        })
      );

      expect((store.getPreparation('notion-mcp') as OAuthCredentials).redirectUri).toBe(
        'https://example.com/oauth-callback/'
      );
    });

    it('leaves the redirect URI unset when the preparation omits it', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      prepareService(registry, store, 'notion-mcp', JSON.stringify({ clientId: 'notion-client' }));

      expect((store.getPreparation('notion-mcp') as OAuthCredentials).redirectUri).toBeUndefined();
    });

    it('rejects a redirect URI that is not a URL, storing nothing', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(
          registry,
          store,
          'notion-mcp',
          JSON.stringify({ clientId: 'notion-client', redirectUri: 'example.com/callback' })
        )
      ).toThrow(PrepareInputInvalidError);
      expect(store.getPreparation('notion-mcp')).toBeNull();
    });

    it('rejects a redirect URI that is not http(s)', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(
          registry,
          store,
          'notion-mcp',
          JSON.stringify({ clientId: 'notion-client', redirectUri: 'mailto:someone@example.com' })
        )
      ).toThrow(PrepareInputInvalidError);
      expect(store.getPreparation('notion-mcp')).toBeNull();
    });

    it('accepts notion-mcp input with neither clientId nor redirectUri', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      prepareService(registry, store, 'notion-mcp', JSON.stringify({ statePayload: 'payload' }));

      const preparation = store.getPreparation('notion-mcp');
      expect(preparation).toBeInstanceOf(OAuthCredentials);
      expect((preparation as OAuthCredentials).clientId).toBe('');
      expect((preparation as OAuthCredentials).redirectUri).toBeUndefined();
      expect((preparation as OAuthCredentials).statePayload).toBe('payload');
    });

    it('rejects an empty notion-mcp clientId', () => {
      const registry = new ServiceRegistry([NOTION_MCP]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(registry, store, 'notion-mcp', JSON.stringify({ clientId: '' }))
      ).toThrow(PrepareInputInvalidError);
      expect(store.getPreparation('notion-mcp')).toBeNull();
    });

    // Given only a redirect URI, login still registers a client dynamically —
    // an empty client id is how the preparation says so — but with that
    // redirect URI instead of the loopback one.
    it.each([
      ['notion-mcp', NOTION_MCP],
      ['fastmail', FASTMAIL],
    ])('stores a redirect URI without a client id for %s', (serviceName, service) => {
      const registry = new ServiceRegistry([service]);
      const store = createApiCredentialStore();

      prepareService(
        registry,
        store,
        serviceName,
        JSON.stringify({ redirectUri: 'https://example.com/oauth-callback/' })
      );

      const preparation = store.getPreparation(serviceName) as OAuthCredentials;
      expect(preparation).toBeInstanceOf(OAuthCredentials);
      expect(preparation.clientId).toBe('');
      expect(preparation.clientSecret).toBe('');
      expect(preparation.redirectUri).toBe('https://example.com/oauth-callback/');
      expect(preparation.accessToken).toBeUndefined();
    });

    // Dropbox login cannot add a redirect URI to an app it did not create.
    it('rejects a dropbox clientId without a redirectUri', () => {
      const registry = new ServiceRegistry([DROPBOX]);
      const store = createApiCredentialStore();

      expect(() =>
        prepareService(registry, store, 'dropbox', JSON.stringify({ clientId: 'app-key' }))
      ).toThrow(/redirectUri: required when a clientId is given/);
      expect(store.getPreparation('dropbox')).toBeNull();
    });

    it('stores a dropbox clientId together with its redirectUri', () => {
      const registry = new ServiceRegistry([DROPBOX]);
      const store = createApiCredentialStore();

      prepareService(
        registry,
        store,
        'dropbox',
        JSON.stringify({ clientId: 'app-key', redirectUri: 'https://example.com/oauth-callback' })
      );

      const preparation = store.getPreparation('dropbox') as OAuthCredentials;
      expect(preparation.clientId).toBe('app-key');
      expect(preparation.redirectUri).toBe('https://example.com/oauth-callback');
    });

    it('accepts dropbox input with neither clientId nor redirectUri', () => {
      const registry = new ServiceRegistry([DROPBOX]);
      const store = createApiCredentialStore();

      prepareService(registry, store, 'dropbox', JSON.stringify({ statePayload: 'payload' }));

      expect((store.getPreparation('dropbox') as OAuthCredentials).statePayload).toBe('payload');
    });
  });
});
