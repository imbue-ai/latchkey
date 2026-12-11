import { EMPTY_SUCCESSFUL_CURL_RESULT, streamingCurlFrom } from './streamingCurlMock.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BUILTIN_API_CREDENTIALS_TYPES } from '../src/apiCredentials/serialization.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync, ExecSyncOptionsWithStringEncoding } from 'node:child_process';
import { Command } from 'commander';
import {
  PERMISSION_DENIED_EXIT_CODE,
  registerCommands,
  type CliDependencies,
} from '../src/cliCommands.js';
import {
  CurlParseError,
  extractUrlFromCurlArguments,
  resolveCurlRequestBodySource,
} from '../src/curl.js';
import { hasGraphicalEnvironment } from '../src/playwrightUtils.js';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import { Config } from '../src/config.js';
import { ServiceRegistry } from '../src/serviceRegistry.js';
import { type ApiCredentials, ApiCredentialStatus } from '../src/apiCredentials/base.js';
import { LATEST_VERSION } from '../src/migrations.js';
import { Service } from '../src/services/core/base.js';
import { createMockService, MockService } from './mockService.js';
import { RegisteredService } from '../src/services/core/registered.js';
import { GITLAB } from '../src/services/gitlab.js';
import { SlackApiCredentials } from '../src/services/slack.js';
import { GITHUB } from '../src/services/github.js';
import {
  derivePermissionsOverrideSigningKey,
  verifyPermissionsOverrideJwt,
} from '../src/gateway/permissionsOverride.js';
import { TELEGRAM } from '../src/services/telegram.js';
import { GOOGLE_GMAIL } from '../src/services/google/gmail.js';
import { GOOGLE_DRIVE } from '../src/services/google/drive.js';
import { GOOGLE_DOCS } from '../src/services/google/docs.js';
import {
  deleteRegisteredService,
  loadRegisteredServices,
  saveRegisteredService,
  saveBrowserConfig,
} from '../src/configDataStore.js';
import { loadRegisteredServicesIntoServiceRegistry } from '../src/serviceRegistry.js';
import {
  resetAsyncSubprocessRunner,
  setAsyncSubprocessRunner,
  type CurlResult,
} from '../src/curl.js';
import { McpLoginFlow } from '../src/services/core/loginFlows/mcp.js';
import type { PermissionCheckMetadata } from '../src/permissions.js';
import {
  ChromeProfileNotReadableError,
  importChromeBrowserState,
} from '../src/browserStateImport.js';
import { ErrorCodes } from '../src/errorMessages.js';

vi.mock('../src/browserStateImport.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/browserStateImport.js')>();
  return { ...original, importChromeBrowserState: vi.fn(original.importChromeBrowserState) };
});

// Use a fixed test key for deterministic test behavior (32 bytes = 256 bits, base64 encoded)
const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

function writeSecureFile(path: string, content: string): void {
  const storage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
  storage.writeFile(path, content);
}

function readSecureFile(path: string): string | null {
  const storage = new EncryptedStorage(TEST_ENCRYPTION_KEY);
  return storage.readFile(path);
}

// Wrap a flat { service: credentials } map into the on-disk layout, storing
// everything as account-keyed credentials under the default account.
function nestAccounts(flat: Record<string, unknown>): Record<string, unknown> {
  return {
    credentials: Object.fromEntries(
      Object.entries(flat).map(([service, creds]) => [service, { '': creds }])
    ),
  };
}

// Read the raw account-keyed credentials section of the store.
function readStore(path: string): Record<string, Record<string, unknown>> {
  const parsed = JSON.parse(readSecureFile(path) ?? '{}') as {
    credentials?: Record<string, Record<string, unknown>>;
  };
  return parsed.credentials ?? {};
}

// Read the raw preparations section of the store.
function readPreparations(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readSecureFile(path) ?? '{}') as {
    preparations?: Record<string, unknown>;
  };
  return parsed.preparations ?? {};
}

// Read a single service's default-account credentials from the store.
function readDefaultCredentials(path: string, service: string): unknown {
  return readStore(path)[service]?.[''];
}

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

interface ExecError {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface StoredCredentials {
  slack?: { objectType: string; token: string; d_cookie: string };
  discord?: { objectType: string; token: string };
  [key: string]: unknown;
}

function getCliPath(): string | null {
  const projectRoot = join(__dirname, '..');
  // Check both possible paths based on tsconfig setup
  const pathWithSrc = join(projectRoot, 'dist', 'src', 'cli.js');
  const pathWithoutSrc = join(projectRoot, 'dist', 'cli.js');

  if (existsSync(pathWithSrc)) {
    return pathWithSrc;
  }
  if (existsSync(pathWithoutSrc)) {
    return pathWithoutSrc;
  }
  return null;
}

const cliPath = getCliPath();

interface TestEnv {
  LATCHKEY_DIRECTORY: string;
  LATCHKEY_DISABLE_BROWSER?: string;
}

interface RunCliOptions {
  removeEnvVars?: string[];
}

function runCli(args: string[], env: TestEnv, options?: RunCliOptions): CliResult {
  const keysToRemove = new Set(options?.removeEnvVars ?? []);
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !keysToRemove.has(key))
  );
  const execOptions: ExecSyncOptionsWithStringEncoding = {
    cwd: join(__dirname, '..'),
    encoding: 'utf-8',
    env: {
      ...baseEnv,
      LATCHKEY_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      LATCHKEY_DISABLE_COUNTING: '1',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  };

  try {
    if (!cliPath) {
      throw new Error('CLI not built');
    }
    const stdout = execSync(`node ${cliPath} ${args.join(' ')}`, execOptions);
    return { exitCode: 0, stdout, stderr: '' };
  } catch (error) {
    const execError = error as ExecError;
    return {
      exitCode: execError.status,
      stdout: execError.stdout,
      stderr: execError.stderr,
    };
  }
}

describe('extractUrlFromCurlArguments', () => {
  it('should extract URL from simple arguments', () => {
    const arguments_ = ['https://example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://example.com');
  });

  it('should extract URL with http scheme', () => {
    const arguments_ = ['http://example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('http://example.com');
  });

  it('should extract URL after options', () => {
    const arguments_ = ['-X', 'POST', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');
  });

  it('should extract URL with headers', () => {
    const arguments_ = ['-H', 'Content-Type: application/json', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');
  });

  it('should extract URL with data', () => {
    const arguments_ = ['-d', '{"key": "value"}', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');
  });

  it('should extract URL with long options', () => {
    const arguments_ = ['--header', 'Authorization: Bearer token', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');
  });

  it('should throw CurlParseError when no URL is present', () => {
    const arguments_ = ['-X', 'POST', '-H', 'Content-Type: application/json'];
    expect(() => extractUrlFromCurlArguments(arguments_)).toThrow(CurlParseError);
  });

  it('should throw CurlParseError for empty arguments', () => {
    const arguments_: string[] = [];
    expect(() => extractUrlFromCurlArguments(arguments_)).toThrow(CurlParseError);
  });

  it('should handle verbose flag', () => {
    let arguments_ = ['-v', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');

    arguments_ = ['--verbose', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');

    arguments_ = ['-v', '-X', 'POST', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');
  });

  it('should skip flags without values', () => {
    const arguments_ = ['-k', '--compressed', '-s', '-i', 'https://api.example.com'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://api.example.com');
  });

  it('should return the raw arg for schemeless URLs (curl defaults to http://)', () => {
    expect(extractUrlFromCurlArguments(['www.seznam.cz'])).toBe('www.seznam.cz');
    expect(extractUrlFromCurlArguments(['-X', 'POST', 'api.example.com/path'])).toBe(
      'api.example.com/path'
    );
  });

  it('should return null for non-http(s) schemes', () => {
    expect(extractUrlFromCurlArguments(['ftp://example.com/'])).toBeNull();
  });

  it('should propagate CurlParseError for malformed arguments', () => {
    expect(() => extractUrlFromCurlArguments(['-H', 'no-colon-here'])).toThrow(CurlParseError);
  });

  it('should extract the bare URL when -G folds --data-urlencode into the query', () => {
    const arguments_ = [
      '-s',
      '-G',
      'https://slack.com/api/search.messages',
      '--data-urlencode',
      'query=from:me',
    ];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://slack.com/api/search.messages');
  });

  it('should extract the bare URL when -G folds -d into the query', () => {
    const arguments_ = ['-G', 'https://example.com/api', '-d', 'foo=bar', '-d', 'baz=qux'];
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://example.com/api');
  });

  it('should prefer an exact-match argv token over the stripped-query fallback', () => {
    // If the user already put the query in the URL, we must return *that*
    // argv token, not some other URL-looking arg with the same path.
    const arguments_ = [
      '-G',
      'https://example.com/api?query=from%3Ame',
      '--data-urlencode',
      'extra=value',
    ];
    // With -G, detent appends the --data-urlencode to the existing query.
    // The parsed URL has both params; neither exact nor stripped form matches
    // the argv token exactly, but the stripped form does — and that's the
    // argv token we want to return for positional substitution.
    expect(extractUrlFromCurlArguments(arguments_)).toBe('https://example.com/api?query=from%3Ame');
  });
});

describe('resolveCurlRequestBodySource', () => {
  it('should report an inline body when no file reference is present', () => {
    expect(
      resolveCurlRequestBodySource(['-d', '{"a":1}', 'https://example.com'], '{"a":1}')
    ).toEqual({ kind: 'inline', text: '{"a":1}' });
  });

  it('should report an inline body for --data-raw, which treats @ literally', () => {
    expect(
      resolveCurlRequestBodySource(['--data-raw', '@literal', 'https://example.com'], '@literal')
    ).toEqual({ kind: 'inline', text: '@literal' });
  });

  it('should report a file reference', () => {
    expect(
      resolveCurlRequestBodySource(
        ['--data-binary', '@/tmp/payload.json', 'https://example.com'],
        '@/tmp/payload.json'
      )
    ).toEqual({ kind: 'file', path: '/tmp/payload.json' });
  });

  it('should report stdin for @-', () => {
    expect(
      resolveCurlRequestBodySource(['--data-binary', '@-', 'https://example.com'], '@-')
    ).toEqual({ kind: 'stdin' });
  });

  it('should report an unreconstructable body for combined data arguments', () => {
    expect(
      resolveCurlRequestBodySource(
        ['-d', '@/tmp/payload.json', '-d', 'extra=1', 'https://example.com'],
        '@/tmp/payload.json&extra=1'
      )
    ).toEqual({ kind: 'unreconstructable' });
  });

  it('should report an unreconstructable body for url-encoded file data', () => {
    expect(
      resolveCurlRequestBodySource(
        ['--data-urlencode', '@/tmp/payload.json', 'https://example.com'],
        '@/tmp/payload.json'
      )
    ).toEqual({ kind: 'unreconstructable' });
  });
});

describe('hasGraphicalEnvironment', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('should return true on non-linux platforms', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(hasGraphicalEnvironment()).toBe(true);

    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(hasGraphicalEnvironment()).toBe(true);
  });

  it('should return true on linux when DISPLAY is set', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const originalDisplay = process.env.DISPLAY;
    const originalWayland = process.env.WAYLAND_DISPLAY;
    try {
      process.env.DISPLAY = ':0';
      delete process.env.WAYLAND_DISPLAY;
      expect(hasGraphicalEnvironment()).toBe(true);
    } finally {
      if (originalDisplay !== undefined) {
        process.env.DISPLAY = originalDisplay;
      } else {
        delete process.env.DISPLAY;
      }
      if (originalWayland !== undefined) {
        process.env.WAYLAND_DISPLAY = originalWayland;
      } else {
        delete process.env.WAYLAND_DISPLAY;
      }
    }
  });

  it('should return true on linux when WAYLAND_DISPLAY is set', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const originalDisplay = process.env.DISPLAY;
    const originalWayland = process.env.WAYLAND_DISPLAY;
    try {
      delete process.env.DISPLAY;
      process.env.WAYLAND_DISPLAY = 'wayland-0';
      expect(hasGraphicalEnvironment()).toBe(true);
    } finally {
      if (originalDisplay !== undefined) {
        process.env.DISPLAY = originalDisplay;
      } else {
        delete process.env.DISPLAY;
      }
      if (originalWayland !== undefined) {
        process.env.WAYLAND_DISPLAY = originalWayland;
      } else {
        delete process.env.WAYLAND_DISPLAY;
      }
    }
  });

  it('should return false on linux when neither DISPLAY nor WAYLAND_DISPLAY is set', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const originalDisplay = process.env.DISPLAY;
    const originalWayland = process.env.WAYLAND_DISPLAY;
    try {
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
      expect(hasGraphicalEnvironment()).toBe(false);
    } finally {
      if (originalDisplay !== undefined) {
        process.env.DISPLAY = originalDisplay;
      } else {
        delete process.env.DISPLAY;
      }
      if (originalWayland !== undefined) {
        process.env.WAYLAND_DISPLAY = originalWayland;
      } else {
        delete process.env.WAYLAND_DISPLAY;
      }
    }
  });

  it('should return false on linux when DISPLAY is empty string', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const originalDisplay = process.env.DISPLAY;
    const originalWayland = process.env.WAYLAND_DISPLAY;
    try {
      process.env.DISPLAY = '';
      delete process.env.WAYLAND_DISPLAY;
      expect(hasGraphicalEnvironment()).toBe(false);
    } finally {
      if (originalDisplay !== undefined) {
        process.env.DISPLAY = originalDisplay;
      } else {
        delete process.env.DISPLAY;
      }
      if (originalWayland !== undefined) {
        process.env.WAYLAND_DISPLAY = originalWayland;
      } else {
        delete process.env.WAYLAND_DISPLAY;
      }
    }
  });
});

describe('CLI commands with dependency injection', () => {
  let tempDir: string;
  let capturedArgs: string[];
  let logs: string[];
  let errorLogs: string[];
  let exitCode: number | null;

  function createMockConfig(overrides: Partial<Config> = {}): Config {
    const defaultConfig = new Config(() => undefined);
    const directory = overrides.directory ?? tempDir;
    return {
      directory,
      get credentialStorePath() {
        return join(directory, 'credentials.json');
      },
      get browserStatePath() {
        return join(directory, 'browser_state.json');
      },
      get configPath() {
        return join(directory, 'config.json');
      },
      permissionsConfigOverride: overrides.permissionsConfigOverride ?? null,
      get permissionsConfigPath() {
        return overrides.permissionsConfigOverride ?? join(directory, 'permissions.json');
      },
      get extensionsDirectoryPath() {
        return join(directory, 'extensions');
      },
      get pluginsDirectoryPath() {
        return join(directory, 'plugins');
      },
      curlCommand: overrides.curlCommand ?? defaultConfig.curlCommand,
      encryptionKeyOverride: overrides.encryptionKeyOverride ?? TEST_ENCRYPTION_KEY,
      serviceName: overrides.serviceName ?? defaultConfig.serviceName,
      accountName: overrides.accountName ?? defaultConfig.accountName,
      browserDisabled: overrides.browserDisabled ?? false,
      browserEphemeral: overrides.browserEphemeral ?? false,
      countingDisabled: overrides.countingDisabled ?? false,
      credentialsRefreshDisabled: overrides.credentialsRefreshDisabled ?? false,
      permissionsDoNotUseBuiltinSchemas: overrides.permissionsDoNotUseBuiltinSchemas ?? false,
      passthroughUnknown: overrides.passthroughUnknown ?? false,
      hideBuiltinServices: overrides.hideBuiltinServices ?? [],
      diagnosticHeaders: overrides.diagnosticHeaders ?? false,
      gatewayUrl: overrides.gatewayUrl ?? null,
      gatewayListenHost: overrides.gatewayListenHost ?? 'localhost',
      gatewayListenPort: overrides.gatewayListenPort ?? 1989,
      gatewayPassword: overrides.gatewayPassword ?? null,
      gatewayListenPassword: overrides.gatewayListenPassword ?? null,
      gatewayPermissionsOverride: overrides.gatewayPermissionsOverride ?? null,
      appNamePrefix: overrides.appNamePrefix ?? defaultConfig.appNamePrefix,
      debug: overrides.debug ?? defaultConfig.debug,
      spinnerDisabled: overrides.spinnerDisabled ?? defaultConfig.spinnerDisabled,
      checkSensitiveFilePermissions: () => undefined,
      checkSystemPrerequisites: () => undefined,
    };
  }

  function createMockDependencies(overrides: Partial<CliDependencies> = {}): CliDependencies {
    const mockSlackService: Service = new MockService();

    const mockRegistry = new ServiceRegistry([mockSlackService]);

    return {
      registry: mockRegistry,
      baseServices: [mockSlackService],
      apiCredentialsTypes: BUILTIN_API_CREDENTIALS_TYPES,
      config: createMockConfig(),
      runCurl: (args: readonly string[]): CurlResult => {
        capturedArgs.push(...args);
        return { returncode: 0, stdout: '', stderr: '' };
      },
      runCurlStreaming: () => streamingCurlFrom(EMPTY_SUCCESSFUL_CURL_RESULT),
      checkPermission: () => Promise.resolve(true),
      confirm: () => Promise.resolve(true),
      readStdin: () => Promise.resolve(''),
      exit: (code: number): never => {
        exitCode = code;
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
  }

  async function runCommand(args: string[], deps: CliDependencies): Promise<void> {
    const program = new Command();
    program.exitOverride();
    registerCommands(program, deps);
    try {
      await program.parseAsync(['node', 'latchkey', ...args]);
    } catch (error) {
      // Swallow exit errors since we capture the exit code
      if (!(error instanceof Error) || !error.message.startsWith('process.exit(')) {
        throw error;
      }
    }
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-cli-test-'));
    capturedArgs = [];
    logs = [];
    errorLogs = [];
    exitCode = null;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('services list command', () => {
    it('should list all services as JSON', async () => {
      const deps = createMockDependencies();
      await runCommand(['services', 'list'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).toContain('slack');
    });

    it('should include registered services by default', async () => {
      const registeredService = new RegisteredService('my-gitlab', 'https://gitlab.example.com');
      const deps = createMockDependencies();
      deps.registry.addService(registeredService);
      await runCommand(['services', 'list'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).toContain('slack');
      expect(services).toContain('my-gitlab');
    });

    it('should exclude registered services with --builtin', async () => {
      const registeredService = new RegisteredService('my-gitlab', 'https://gitlab.example.com');
      const deps = createMockDependencies();
      deps.registry.addService(registeredService);
      await runCommand(['services', 'list', '--builtin'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).toContain('slack');
      expect(services).not.toContain('my-gitlab');
    });

    it('should include services with stored credentials when using --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
          })
        )
      );

      const deps = createMockDependencies();
      await runCommand(['services', 'list', '--viable'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).toContain('slack');
    });

    it('should include services with browser auth when using --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      // The default mock slack service has getSession defined, so it supports browser auth
      // Ensure a graphical environment is available so browser auth is considered viable
      const originalDisplay = process.env.DISPLAY;
      try {
        process.env.DISPLAY = ':0';
        const deps = createMockDependencies();
        await runCommand(['services', 'list', '--viable'], deps);

        expect(logs).toHaveLength(1);
        const services = JSON.parse(logs[0] ?? '') as string[];
        expect(services).toContain('slack');
      } finally {
        if (originalDisplay !== undefined) {
          process.env.DISPLAY = originalDisplay;
        } else {
          delete process.env.DISPLAY;
        }
      }
    });

    it('should exclude services without credentials or browser auth when using --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const noLoginService: Service = createMockService({
        name: 'nologin',
        displayName: 'No Login Service',
        baseApiUrls: ['https://nologin.example.com/api/'],
        loginUrl: 'https://nologin.example.com',
        info: 'A service without browser login support.',
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn().mockResolvedValue(ApiCredentialStatus.Missing),
        setCredentialsExample: (serviceName: string) =>
          `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`,
        getSession: undefined,
      });

      const deps = createMockDependencies({
        registry: new ServiceRegistry([noLoginService]),
      });
      await runCommand(['services', 'list', '--viable'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).not.toContain('nologin');
    });

    it('should exclude browser-capable services when browser is disabled and no credentials with --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        config: createMockConfig({ browserDisabled: true }),
      });
      await runCommand(['services', 'list', '--viable'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).not.toContain('slack');
    });

    it('should exclude browser-capable services when no graphical environment and no credentials with --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const originalPlatform = process.platform;
      const originalDisplay = process.env.DISPLAY;
      const originalWayland = process.env.WAYLAND_DISPLAY;
      try {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        delete process.env.DISPLAY;
        delete process.env.WAYLAND_DISPLAY;

        const deps = createMockDependencies();
        await runCommand(['services', 'list', '--viable'], deps);

        expect(logs).toHaveLength(1);
        const services = JSON.parse(logs[0] ?? '') as string[];
        expect(services).not.toContain('slack');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        if (originalDisplay !== undefined) {
          process.env.DISPLAY = originalDisplay;
        } else {
          delete process.env.DISPLAY;
        }
        if (originalWayland !== undefined) {
          process.env.WAYLAND_DISPLAY = originalWayland;
        } else {
          delete process.env.WAYLAND_DISPLAY;
        }
      }
    });

    it('should include services with credentials even when no graphical environment with --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
          })
        )
      );

      const originalPlatform = process.platform;
      const originalDisplay = process.env.DISPLAY;
      const originalWayland = process.env.WAYLAND_DISPLAY;
      try {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        delete process.env.DISPLAY;
        delete process.env.WAYLAND_DISPLAY;

        const deps = createMockDependencies();
        await runCommand(['services', 'list', '--viable'], deps);

        expect(logs).toHaveLength(1);
        const services = JSON.parse(logs[0] ?? '') as string[];
        expect(services).toContain('slack');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        if (originalDisplay !== undefined) {
          process.env.DISPLAY = originalDisplay;
        } else {
          delete process.env.DISPLAY;
        }
        if (originalWayland !== undefined) {
          process.env.WAYLAND_DISPLAY = originalWayland;
        } else {
          delete process.env.WAYLAND_DISPLAY;
        }
      }
    });

    it('should include services with credentials even when browser is disabled with --viable', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
          })
        )
      );

      const deps = createMockDependencies({
        config: createMockConfig({ browserDisabled: true }),
      });
      await runCommand(['services', 'list', '--viable'], deps);

      expect(logs).toHaveLength(1);
      const services = JSON.parse(logs[0] ?? '') as string[];
      expect(services).toContain('slack');
    });

    it('should combine --builtin and --viable filters', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'my-gitlab': {
              objectType: 'rawCurl',
              curlArguments: ['-H', 'PRIVATE-TOKEN: token'],
            },
          })
        )
      );

      // Ensure a graphical environment is available so browser auth is considered viable
      const originalDisplay = process.env.DISPLAY;
      try {
        process.env.DISPLAY = ':0';
        const registeredService = new RegisteredService('my-gitlab', 'https://gitlab.example.com');
        const deps = createMockDependencies();
        deps.registry.addService(registeredService);
        await runCommand(['services', 'list', '--builtin', '--viable'], deps);

        expect(logs).toHaveLength(1);
        const services = JSON.parse(logs[0] ?? '') as string[];
        // slack is built-in and has browser auth, so it's viable
        expect(services).toContain('slack');
        // my-gitlab has credentials but is not built-in, so it's excluded by --builtin
        expect(services).not.toContain('my-gitlab');
      } finally {
        if (originalDisplay !== undefined) {
          process.env.DISPLAY = originalDisplay;
        } else {
          delete process.env.DISPLAY;
        }
      }
    });
  });

  describe('services permission-schemas command', () => {
    afterEach(() => {
      resetAsyncSubprocessRunner();
    });

    function createDependenciesWithMcpService(
      storedCredentials: object,
      mcpEndpoint = 'https://mcp.example.com/mcp'
    ): CliDependencies {
      writeSecureFile(
        join(tempDir, 'credentials.json'),
        JSON.stringify(nestAccounts({ 'my-mcp': storedCredentials }))
      );
      const flow = new McpLoginFlow({
        mcpEndpoint,
        tokenEndpoint: 'https://auth.example.com/token',
        registrationEndpoint: 'https://auth.example.com/register',
      });
      const service = new RegisteredService('my-mcp', flow.baseApiUrl, {
        loginFlow: flow,
        loginUrl: 'https://auth.example.com/authorize',
      });
      return createMockDependencies({ registry: new ServiceRegistry([service]) });
    }

    function answerToolsListWith(tools: readonly unknown[]): void {
      setAsyncSubprocessRunner(() =>
        Promise.resolve({
          returncode: 0,
          stdout: Buffer.from(
            `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } })}\n200`
          ),
          stderr: '',
        })
      );
    }

    const bearerToken = { objectType: 'authorizationBearer', token: 'token-1' };

    it('prints a permissions config that holds the schemas', async () => {
      answerToolsListWith([{ name: 'list_items', annotations: { readOnlyHint: true } }]);

      await runCommand(
        ['services', 'permission-schemas', 'my-mcp'],
        createDependenciesWithMcpService(bearerToken)
      );

      expect(logs).toHaveLength(1);
      const config = JSON.parse(logs[0] ?? '') as { schemas: Record<string, unknown> };
      expect(Object.keys(config)).toEqual(['schemas']);
      expect(Object.keys(config.schemas)).toContain('my-mcp-read-all');
      expect(exitCode).toBeNull();
    });

    it('prints no config when the server does not mark every tool', async () => {
      answerToolsListWith([{ name: 'list_items' }]);

      await runCommand(
        ['services', 'permission-schemas', 'my-mcp'],
        createDependenciesWithMcpService(bearerToken)
      );

      expect(logs).toEqual([]);
      expect(errorLogs).toEqual([
        'Error: Cannot tell which tools of the MCP server only read: 1 of its 1 tools carry no ' +
          '`readOnlyHint` (list_items).',
      ]);
      expect(exitCode).toBe(1);
    });

    it('prints no config for an endpoint that Detent builds no schemas for', async () => {
      answerToolsListWith([{ name: 'list_items', annotations: { readOnlyHint: true } }]);

      await runCommand(
        ['services', 'permission-schemas', 'my-mcp'],
        createDependenciesWithMcpService(bearerToken, 'https://mcp.example.com/mcp?read_only=true')
      );

      expect(logs).toEqual([]);
      expect(errorLogs[0]).toContain('query parameters');
      expect(exitCode).toBe(1);
    });

    it('reports credentials that hold no access token', async () => {
      await runCommand(
        ['services', 'permission-schemas', 'my-mcp'],
        createDependenciesWithMcpService({ objectType: 'oauth', clientId: 'id', clientSecret: '' })
      );

      expect(logs).toEqual([]);
      expect(errorLogs).toHaveLength(1);
      expect(errorLogs[0]).toContain('missing access token');
      expect(exitCode).toBe(1);
    });

    it('is refused in gateway mode', async () => {
      const deps = createDependenciesWithMcpService(bearerToken);

      await runCommand(['services', 'permission-schemas', 'my-mcp'], {
        ...deps,
        config: createMockConfig({ gatewayUrl: 'http://localhost:1989' }),
      });

      expect(logs).toEqual([]);
      expect(errorLogs[0]).toContain('LATCHKEY_GATEWAY');
      expect(exitCode).toBe(1);
    });
  });

  describe('services info command', () => {
    it('should show login options, credentials status, and developer notes', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies();
      await runCommand(['services', 'info', 'slack'], deps);

      expect(logs).toHaveLength(1);
      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.type).toBe('built-in');
      expect(info.baseApiUrls).toEqual(['https://slack.com/api/']);
      expect(info.authOptions).toEqual(['browser', 'set']);
      expect(info.capabilities).toEqual({
        detectsLoginAccount: true,
        systemBrowserLogin: false,
        scopes: [],
      });
      expect(info.credentials).toEqual({});
      expect(info.setCredentialsExample).toBe(
        'latchkey auth set slack -H "Authorization: Bearer xoxb-your-token"'
      );
      expect(info.developerNotes).toBe('Test info for Slack service.');
    });

    it('should show auth set only for services without browser login', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const noLoginService: Service = createMockService({
        name: 'nologin',
        displayName: 'No Login Service',
        baseApiUrls: ['https://nologin.example.com/api/'],
        loginUrl: 'https://nologin.example.com',
        info: 'A service without browser login support.',
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn().mockResolvedValue(ApiCredentialStatus.Missing),
        setCredentialsExample: (serviceName: string) =>
          `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`,
        getSession: undefined,
      });

      const deps = createMockDependencies({
        registry: new ServiceRegistry([noLoginService]),
      });
      await runCommand(['services', 'info', 'nologin'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.authOptions).toEqual(['set']);
    });

    it('should not list browser in authOptions when LATCHKEY_DISABLE_BROWSER is in effect', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        config: createMockConfig({ browserDisabled: true }),
      });
      await runCommand(['services', 'info', 'slack'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.authOptions).toEqual(['set']);
    });

    it('should show valid credentials status when credentials are valid', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(['services', 'info', 'slack'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.credentials).toEqual({
        '': { credentialType: 'slack', credentialStatus: 'valid' },
      });
    });

    it('should list credentials for each account', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify({
          credentials: {
            slack: {
              '': { objectType: 'rawCurl', curlArguments: ['-H', 'X-Token: default'] },
              'work@example.com': { objectType: 'rawCurl', curlArguments: ['-H', 'X-Token: work'] },
            },
          },
        })
      );

      const deps = createMockDependencies();

      await runCommand(['services', 'info', 'slack'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.credentials).toEqual({
        '': { credentialType: 'rawCurl', credentialStatus: 'valid' },
        'work@example.com': { credentialType: 'rawCurl', credentialStatus: 'valid' },
      });
    });

    it('should return error for unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['services', 'info', 'unknown-service'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.length).toBeGreaterThan(0);
    });

    it('should show type as registered for registered services', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const registeredService = new RegisteredService('my-gitlab', 'https://gitlab.example.com');
      const deps = createMockDependencies();
      deps.registry.addService(registeredService);
      await runCommand(['services', 'info', 'my-gitlab'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.type).toBe('user-registered');
    });
  });

  describe('clear command', () => {
    it('should delete credentials for a service', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(['auth', 'clear', 'slack'], deps);

      const storedData = JSON.parse(readSecureFile(storePath) ?? '{}') as StoredCredentials;
      expect(storedData.slack).toBeUndefined();
    });

    it('should return error for unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'clear', 'unknown-service'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.length).toBeGreaterThan(0);
    });

    it('should preserve other services when clearing one', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'slack-token', dCookie: 'slack-cookie' },
            discord: { objectType: 'authorizationBare', token: 'discord-token' },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(['auth', 'clear', 'slack'], deps);

      const storedData = readStore(storePath);
      expect(storedData.slack).toBeUndefined();
      expect(storedData.discord).toBeDefined();
      expect((storedData.discord?.[''] as { token: string }).token).toBe('discord-token');
    });

    it('should delete both store and browser state with -y flag', async () => {
      const storePath = join(tempDir, 'credentials.json');
      const browserStatePath = join(tempDir, 'browser_state.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({ slack: { objectType: 'slack', token: 'test', dCookie: 'test' } })
        )
      );
      writeSecureFile(browserStatePath, '{}');

      const deps = createMockDependencies();

      await runCommand(['auth', 'clear', '-y'], deps);

      expect(existsSync(storePath)).toBe(false);
      expect(existsSync(browserStatePath)).toBe(false);
    });
  });

  describe('--account option', () => {
    const rawCurl = (token: string) => ({
      objectType: 'rawCurl',
      curlArguments: ['-H', `X-Token: ${token}`],
    });

    function writeMultiAccountStore(accounts: Record<string, string>): string {
      const storePath = join(tempDir, 'credentials.json');
      const slackAccounts = Object.fromEntries(
        Object.entries(accounts).map(([account, token]) => [account, rawCurl(token)])
      );
      writeSecureFile(storePath, JSON.stringify({ credentials: { slack: slackAccounts } }));
      return storePath;
    }

    it('auth set stores credentials under the given account', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies();
      await runCommand(
        ['--account', 'work@example.com', 'auth', 'set', 'slack', '-H', 'X-Token: secret'],
        deps
      );

      expect(logs).toContain('Credentials stored.');
      const store = readStore(storePath);
      expect(store.slack?.['work@example.com']).toEqual(rawCurl('secret'));
      expect(store.slack?.['']).toBeUndefined();
    });

    it('curl injects credentials for the requested account', async () => {
      writeMultiAccountStore({ '': 'default', 'work@example.com': 'work' });

      const deps = createMockDependencies();
      await runCommand(
        ['--account', 'work@example.com', 'curl', 'https://slack.com/api/test'],
        deps
      );

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual(['-H', 'X-Token: work', 'https://slack.com/api/test']);
    });

    it('curl uses the single stored account without requiring --account', async () => {
      writeMultiAccountStore({ 'only@example.com': 'solo' });

      const deps = createMockDependencies();
      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual(['-H', 'X-Token: solo', 'https://slack.com/api/test']);
    });

    it('curl requires --account when multiple accounts exist', async () => {
      writeMultiAccountStore({ 'a@example.com': 'a', 'b@example.com': 'b' });

      const deps = createMockDependencies();
      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('--account');
    });

    it('curl fails gracefully for a non-existing account', async () => {
      writeMultiAccountStore({ '': 'default' });

      const deps = createMockDependencies();
      await runCommand(
        ['--account', 'missing@example.com', 'curl', 'https://slack.com/api/test'],
        deps
      );

      // A missing account is treated as "no credentials for this service",
      // and the suggested commands carry the requested account.
      expect(exitCode).toBe(1);
      expect(capturedArgs).toEqual([]);
      expect(errorLogs.join('\n')).toContain(
        "No credentials found for slack (account 'missing@example.com')"
      );
      expect(errorLogs.join('\n')).toContain(
        'latchkey --account missing@example.com auth browser slack'
      );
    });

    it('shell-quotes an account that needs it in the suggested commands', async () => {
      // A Notion account is named after its workspace, so it routinely holds
      // spaces and typographic punctuation. The suggested commands have to
      // survive a copy-paste into the shell.
      writeMultiAccountStore({ 'jane@example.com:Jane\u2019s Space': 'workspace' });

      const deps = createMockDependencies();
      await runCommand(
        ['--account', 'Jane\u2019s Space', 'curl', 'https://slack.com/api/test'],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain(
        'latchkey --account "Jane\u2019s Space" auth browser slack'
      );
    });

    it('auth clear keeps the preparation without --all', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify({
          credentials: { slack: { 'a@example.com': rawCurl('a') } },
          preparations: {
            slack: { objectType: 'oauth', clientId: 'cid', clientSecret: 'csecret' },
          },
        })
      );

      const deps = createMockDependencies();
      await runCommand(['auth', 'clear', 'slack'], deps);

      expect(readStore(storePath).slack).toBeUndefined();
      expect(readPreparations(storePath).slack).toBeDefined();
    });

    it('auth clear --all removes all accounts and the preparation', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify({
          credentials: { slack: { 'a@example.com': rawCurl('a'), 'b@example.com': rawCurl('b') } },
          preparations: {
            slack: { objectType: 'oauth', clientId: 'cid', clientSecret: 'csecret' },
          },
        })
      );

      const deps = createMockDependencies();
      await runCommand(['auth', 'clear', 'slack', '--all'], deps);

      expect(logs.join('\n')).toContain('API credentials for slack have been cleared.');
      expect(readStore(storePath).slack).toBeUndefined();
      expect(readPreparations(storePath).slack).toBeUndefined();
    });

    it('auth clear --all rejects a missing service name', async () => {
      const deps = createMockDependencies();
      await runCommand(['auth', 'clear', '--all'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('--all requires a service name');
    });

    it('auth clear --all rejects --account', async () => {
      writeMultiAccountStore({ 'a@example.com': 'a' });

      const deps = createMockDependencies();
      await runCommand(['--account', 'a@example.com', 'auth', 'clear', 'slack', '--all'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('--all cannot be combined with --account');
    });

    it('auth clear removes only the requested account', async () => {
      const storePath = writeMultiAccountStore({
        'a@example.com': 'a',
        'b@example.com': 'b',
      });

      const deps = createMockDependencies();
      await runCommand(['--account', 'a@example.com', 'auth', 'clear', 'slack'], deps);

      const store = readStore(storePath);
      expect(store.slack?.['a@example.com']).toBeUndefined();
      expect(store.slack?.['b@example.com']).toBeDefined();
    });

    it('auth clear requires --account when multiple accounts exist', async () => {
      writeMultiAccountStore({ 'a@example.com': 'a', 'b@example.com': 'b' });

      const deps = createMockDependencies();
      await runCommand(['auth', 'clear', 'slack'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('--account');
    });

    it('auth clear fails gracefully for a non-existing account', async () => {
      writeMultiAccountStore({ '': 'default' });

      const deps = createMockDependencies();
      await runCommand(['--account', 'missing@example.com', 'auth', 'clear', 'slack'], deps);

      // Clearing a missing account is a no-op rather than an error.
      expect(exitCode).toBeNull();
      expect(logs.join('\n')).toContain('No API credentials found for slack.');
    });

    it.each([
      ['services', 'info', 'slack'],
      ['auth', 'browser-prepare', 'slack'],
      ['auth', 'prepare', 'google-gmail', '{"clientId":"a","clientSecret":"b"}'],
      ['auth', 'list'],
      ['services', 'list'],
    ])('rejects --account for the unsupported command: %s %s', async (...commandArgs) => {
      const deps = createMockDependencies();
      await runCommand(['--account', 'hola@jola.com', ...commandArgs], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('--account option is not supported');
    });
  });

  describe('--dry-run option', () => {
    it('curl reports the injecting service instead of sending the request', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies();
      await runCommand(['--dry-run', 'curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0] ?? '') as unknown).toEqual({
        credentialsInjected: true,
        service: 'slack',
      });
    });

    it('curl reports no injection for a passed-through request', async () => {
      const deps = createMockDependencies({
        config: createMockConfig({ passthroughUnknown: true }),
      });
      await runCommand(['--dry-run', 'curl', 'https://unknown-api.example.com/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual([]);
      expect(JSON.parse(logs[0] ?? '') as unknown).toEqual({
        credentialsInjected: false,
        service: null,
      });
    });

    it('curl still fails when no credentials can be injected', async () => {
      const deps = createMockDependencies();
      await runCommand(['--dry-run', 'curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(1);
      expect(logs).toHaveLength(0);
      expect(capturedArgs).toEqual([]);
    });

    it.each([
      ['auth', 'list'],
      ['services', 'list'],
      ['auth', 'set', 'slack', '-H', 'X-Token: secret'],
    ])('rejects --dry-run for the unsupported command: %s %s', async (...commandArgs) => {
      const deps = createMockDependencies();
      await runCommand(['--dry-run', ...commandArgs], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('--dry-run option is not supported');
    });
  });

  describe('auth list command', () => {
    it('should list stored credentials with their status', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
          })
        )
      );

      const deps = createMockDependencies();
      await runCommand(['auth', 'list'], deps);

      expect(logs).toHaveLength(1);
      const entries = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(entries.slack).toEqual({
        '': { credentialType: 'slack', credentialStatus: 'valid' },
      });
    });

    it('should key each service by account', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify({
          credentials: {
            slack: {
              '': { objectType: 'rawCurl', curlArguments: ['-H', 'X-Token: default'] },
              'work@example.com': { objectType: 'rawCurl', curlArguments: ['-H', 'X-Token: work'] },
            },
          },
        })
      );

      const deps = createMockDependencies();
      await runCommand(['auth', 'list'], deps);

      const entries = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(entries.slack).toEqual({
        '': { credentialType: 'rawCurl', credentialStatus: 'valid' },
        'work@example.com': { credentialType: 'rawCurl', credentialStatus: 'valid' },
      });
    });

    it('should output empty object when no credentials are stored', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies();
      await runCommand(['auth', 'list'], deps);

      expect(logs).toHaveLength(1);
      const entries = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(Object.keys(entries)).toHaveLength(0);
    });

    it('should omit stored credentials for services not in the registry', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'test-token', dCookie: 'test-cookie' },
            unknown: { objectType: 'rawCurl', curlArguments: ['-H', 'X-Token: secret'] },
          })
        )
      );

      const deps = createMockDependencies();
      await runCommand(['auth', 'list'], deps);

      expect(logs).toHaveLength(1);
      const entries = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(Object.keys(entries)).toEqual(['slack']);
      expect(entries.unknown).toBeUndefined();
    });
  });

  describe('auth set command', () => {
    it('should store raw curl credentials', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies();

      await runCommand(
        ['auth', 'set', 'slack', '-H', 'X-Token: secret', '-H', 'X-Other: value'],
        deps
      );

      expect(logs).toContain('Credentials stored.');

      expect(readDefaultCredentials(storePath, 'slack')).toEqual({
        objectType: 'rawCurl',
        curlArguments: ['-H', 'X-Token: secret', '-H', 'X-Other: value'],
      });
    });

    it('should return error for empty curl arguments', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'set', 'slack'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error when arguments lack curl switches', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'set', 'slack', 'my-raw-token-value'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error for unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'set', 'unknown-service', '-H', 'X-Token: secret'], deps);

      expect(exitCode).toBe(1);
    });

    it('should overwrite existing credentials', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'old-token', dCookie: 'old-cookie' },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(['auth', 'set', 'slack', '-H', 'X-Token: new-secret'], deps);

      expect(logs).toContain('Credentials stored.');

      expect(readDefaultCredentials(storePath, 'slack')).toEqual({
        objectType: 'rawCurl',
        curlArguments: ['-H', 'X-Token: new-secret'],
      });
    });
  });

  describe('auth re-encrypt command', () => {
    // A second valid 32-byte base64 key, distinct from TEST_ENCRYPTION_KEY.
    const NEW_ENCRYPTION_KEY = 'Cc3mOUF63KFLOU3oJwFdfCBaMWlvjlbgxkcLlX+bEzM=';

    function readWithKey(path: string, key: string): Record<string, unknown> {
      const storage = new EncryptedStorage(key);
      const raw = JSON.parse(storage.readFile(path) ?? '{}') as {
        credentials?: Record<string, Record<string, unknown>>;
      };
      // Unwrap the default account so assertions can compare flat credentials.
      return Object.fromEntries(
        Object.entries(raw.credentials ?? {}).map(([service, accounts]) => [service, accounts['']])
      );
    }

    function withStdinKey(key: string, overrides: Partial<CliDependencies> = {}): CliDependencies {
      return createMockDependencies({ readStdin: () => Promise.resolve(key), ...overrides });
    }

    // The filenames used by the mock config.
    const STORE_FILENAME = 'credentials.json';
    const BROWSER_STATE_FILENAME = 'browser_state.json';

    function writeStore(
      contents: Record<string, unknown>,
      preparations: Record<string, unknown> = {}
    ): void {
      writeSecureFile(
        join(tempDir, STORE_FILENAME),
        JSON.stringify({ ...nestAccounts(contents), preparations })
      );
    }

    // Write an on-disk store with explicit account keys.
    function writeAccountStore(
      credentials: Record<string, Record<string, unknown>>,
      preparations: Record<string, unknown> = {}
    ): void {
      writeSecureFile(join(tempDir, STORE_FILENAME), JSON.stringify({ credentials, preparations }));
    }

    function readAccountsWithKey(
      path: string,
      key: string
    ): Record<string, Record<string, unknown>> {
      const raw = JSON.parse(new EncryptedStorage(key).readFile(path) ?? '{}') as {
        credentials?: Record<string, Record<string, unknown>>;
      };
      return raw.credentials ?? {};
    }

    function readPreparationsWithKey(path: string, key: string): Record<string, unknown> {
      const raw = JSON.parse(new EncryptedStorage(key).readFile(path) ?? '{}') as {
        preparations?: Record<string, unknown>;
      };
      return raw.preparations ?? {};
    }

    // A destination that already holds a store must be in the current data
    // format, which real Latchkey directories record in this file.
    function stampDataFormatVersion(directory: string): void {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'data-format-version'), String(LATEST_VERSION));
    }

    const GITLAB_PREPARATION = {
      objectType: 'oauth',
      clientId: 'gitlab-client-id',
      clientSecret: 'gitlab-client-secret',
    };

    it('re-encrypts all stored credentials with the new key', async () => {
      writeStore({
        slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' },
        discord: { objectType: 'authorizationBearer', token: 'discord-token' },
      });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      const destination = join(destinationDirectory, STORE_FILENAME);
      expect(existsSync(destination)).toBe(true);
      const reEncrypted = readWithKey(destination, NEW_ENCRYPTION_KEY);
      expect(Object.keys(reEncrypted).sort()).toEqual(['discord', 'slack']);
      expect(reEncrypted.slack).toEqual({
        objectType: 'slack',
        token: 'tok',
        dCookie: 'cookie',
      });
    });

    it('reuses the existing encryption key when stdin is empty', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey('   \n');
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      const destination = join(destinationDirectory, STORE_FILENAME);
      expect(existsSync(destination)).toBe(true);
      // The destination is readable with the original (unchanged) key.
      const reEncrypted = readWithKey(destination, TEST_ENCRYPTION_KEY);
      expect(reEncrypted.slack).toEqual({
        objectType: 'slack',
        token: 'tok',
        dCookie: 'cookie',
      });
    });

    it('only includes the selected services when using --services', async () => {
      writeStore({
        slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' },
        discord: { objectType: 'authorizationBearer', token: 'discord-token' },
      });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory, '--services', 'slack'], deps);

      expect(exitCode).toBeNull();
      const reEncrypted = readWithKey(
        join(destinationDirectory, STORE_FILENAME),
        NEW_ENCRYPTION_KEY
      );
      expect(Object.keys(reEncrypted)).toEqual(['slack']);
    });

    it('errors when a requested service has neither credentials nor a preparation', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory, '--services', 'discord'], deps);

      expect(exitCode).toBe(1);
      expect(existsSync(join(destinationDirectory, STORE_FILENAME))).toBe(false);
    });

    it('carries the preparations of the re-encrypted services', async () => {
      writeStore(
        { gitlab: { objectType: 'authorizationBearer', token: 'gitlab-token' } },
        { gitlab: GITLAB_PREPARATION }
      );
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      const destination = join(destinationDirectory, STORE_FILENAME);
      expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: GITLAB_PREPARATION,
      });
    });

    it('includes services that only have a preparation', async () => {
      writeStore(
        { slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } },
        { gitlab: GITLAB_PREPARATION }
      );
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      const destination = join(destinationDirectory, STORE_FILENAME);
      expect(Object.keys(readWithKey(destination, NEW_ENCRYPTION_KEY))).toEqual(['slack']);
      expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: GITLAB_PREPARATION,
      });
      expect(logs.join('\n')).toContain('2 service(s)');
    });

    it('selects a service that only has a preparation with --services', async () => {
      writeStore(
        { slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } },
        { gitlab: GITLAB_PREPARATION }
      );
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory, '--services', 'gitlab'], deps);

      expect(exitCode).toBeNull();
      const destination = join(destinationDirectory, STORE_FILENAME);
      expect(readWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({});
      expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: GITLAB_PREPARATION,
      });
    });

    it('replaces an existing preparation in the destination', async () => {
      writeStore({}, { gitlab: GITLAB_PREPARATION });
      const destinationDirectory = join(tempDir, 'export');
      const destination = join(destinationDirectory, STORE_FILENAME);
      stampDataFormatVersion(destinationDirectory);
      new EncryptedStorage(NEW_ENCRYPTION_KEY).writeFile(
        destination,
        JSON.stringify({
          credentials: {},
          preparations: {
            gitlab: { objectType: 'oauth', clientId: 'old-id', clientSecret: 'old-secret' },
          },
        })
      );

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: GITLAB_PREPARATION,
      });
    });

    it('only includes the given account when using --account', async () => {
      writeAccountStore(
        {
          slack: {
            'work@example.com': { objectType: 'slack', token: 'work-tok', dCookie: 'work-cookie' },
            'home@example.com': { objectType: 'slack', token: 'home-tok', dCookie: 'home-cookie' },
          },
          gitlab: {
            'work@example.com': { objectType: 'authorizationBearer', token: 'gitlab-token' },
          },
        },
        { gitlab: GITLAB_PREPARATION }
      );
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(
        ['--account', 'work@example.com', 'auth', 're-encrypt', destinationDirectory],
        deps
      );

      expect(exitCode).toBeNull();
      const destination = join(destinationDirectory, STORE_FILENAME);
      expect(readAccountsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        slack: {
          'work@example.com': { objectType: 'slack', token: 'work-tok', dCookie: 'work-cookie' },
        },
        gitlab: {
          'work@example.com': { objectType: 'authorizationBearer', token: 'gitlab-token' },
        },
      });
      // Preparations are not account-specific and are carried over as usual.
      expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: GITLAB_PREPARATION,
      });
    });

    it('keeps the other accounts of the destination when using --account', async () => {
      writeAccountStore({
        slack: {
          'work@example.com': { objectType: 'slack', token: 'new-tok', dCookie: 'new-cookie' },
        },
      });
      const destinationDirectory = join(tempDir, 'export');
      const destination = join(destinationDirectory, STORE_FILENAME);
      stampDataFormatVersion(destinationDirectory);
      new EncryptedStorage(NEW_ENCRYPTION_KEY).writeFile(
        destination,
        JSON.stringify({
          credentials: {
            slack: {
              'work@example.com': { objectType: 'slack', token: 'old-tok', dCookie: 'old-cookie' },
              'home@example.com': {
                objectType: 'slack',
                token: 'home-tok',
                dCookie: 'home-cookie',
              },
            },
          },
          preparations: {},
        })
      );

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(
        ['--account', 'work@example.com', 'auth', 're-encrypt', destinationDirectory],
        deps
      );

      expect(exitCode).toBeNull();
      expect(readAccountsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        slack: {
          'work@example.com': { objectType: 'slack', token: 'new-tok', dCookie: 'new-cookie' },
          'home@example.com': { objectType: 'slack', token: 'home-tok', dCookie: 'home-cookie' },
        },
      });
    });

    it('leaves the destination account alone when the source does not have it', async () => {
      writeAccountStore(
        {
          slack: {
            'work@example.com': { objectType: 'slack', token: 'work-tok', dCookie: 'work-cookie' },
          },
        },
        { gitlab: GITLAB_PREPARATION }
      );
      const destinationDirectory = join(tempDir, 'export');
      const destination = join(destinationDirectory, STORE_FILENAME);
      stampDataFormatVersion(destinationDirectory);
      new EncryptedStorage(NEW_ENCRYPTION_KEY).writeFile(
        destination,
        JSON.stringify({
          credentials: {
            // gitlab only has a preparation in the source, so its credentials
            // in the destination must survive.
            gitlab: {
              'work@example.com': {
                objectType: 'authorizationBearer',
                token: 'destination-token',
              },
            },
          },
          preparations: {},
        })
      );

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(
        ['--account', 'work@example.com', 'auth', 're-encrypt', destinationDirectory],
        deps
      );

      expect(exitCode).toBeNull();
      expect(readAccountsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: {
          'work@example.com': { objectType: 'authorizationBearer', token: 'destination-token' },
        },
        slack: {
          'work@example.com': { objectType: 'slack', token: 'work-tok', dCookie: 'work-cookie' },
        },
      });
      expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
        gitlab: GITLAB_PREPARATION,
      });
    });

    it('errors when no stored credentials belong to the given account', async () => {
      writeAccountStore({
        slack: {
          'work@example.com': { objectType: 'slack', token: 'work-tok', dCookie: 'work-cookie' },
        },
      });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(
        ['--account', 'missing@example.com', 'auth', 're-encrypt', destinationDirectory],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs.join('\n')).toContain('missing@example.com');
      expect(existsSync(join(destinationDirectory, STORE_FILENAME))).toBe(false);
    });

    it('errors for an invalid encryption key read from stdin', async () => {
      writeStore({});
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey('TOEkRVeMnCY=');
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBe(1);
      expect(existsSync(join(destinationDirectory, STORE_FILENAME))).toBe(false);
    });

    it('trims surrounding whitespace from the key read from stdin', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(`  ${NEW_ENCRYPTION_KEY}\n`);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      expect(
        Object.keys(readWithKey(join(destinationDirectory, STORE_FILENAME), NEW_ENCRYPTION_KEY))
      ).toEqual(['slack']);
    });

    it('adds the services into an existing credential store, overwriting by service', async () => {
      writeStore({
        slack: { objectType: 'slack', token: 'new-tok', dCookie: 'new-cookie' },
      });
      const destinationDirectory = join(tempDir, 'export');
      const destination = join(destinationDirectory, STORE_FILENAME);
      stampDataFormatVersion(destinationDirectory);
      new EncryptedStorage(NEW_ENCRYPTION_KEY).writeFile(
        destination,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'old-tok', dCookie: 'old-cookie' },
            discord: { objectType: 'authorizationBearer', token: 'discord-token' },
          })
        )
      );

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBeNull();
      const reEncrypted = readWithKey(destination, NEW_ENCRYPTION_KEY);
      expect(Object.keys(reEncrypted).sort()).toEqual(['discord', 'slack']);
      expect(reEncrypted.slack).toEqual({
        objectType: 'slack',
        token: 'new-tok',
        dCookie: 'new-cookie',
      });
      expect(reEncrypted.discord).toEqual({
        objectType: 'authorizationBearer',
        token: 'discord-token',
      });
    });

    it('errors when the existing credential store cannot be read with the new key', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      const destinationDirectory = join(tempDir, 'export');
      stampDataFormatVersion(destinationDirectory);
      const destination = join(destinationDirectory, STORE_FILENAME);
      writeFileSync(destination, 'existing');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBe(1);
      expect(readFileSync(destination, 'utf-8')).toBe('existing');
    });

    it('re-encrypts the browser state with --browser-state', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      new EncryptedStorage(TEST_ENCRYPTION_KEY).writeFile(
        join(tempDir, BROWSER_STATE_FILENAME),
        '{"cookies":[]}'
      );
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory, '--browser-state'], deps);

      expect(exitCode).toBeNull();
      const browserStateDestination = join(destinationDirectory, BROWSER_STATE_FILENAME);
      expect(new EncryptedStorage(NEW_ENCRYPTION_KEY).readFile(browserStateDestination)).toBe(
        '{"cookies":[]}'
      );
      expect(
        Object.keys(readWithKey(join(destinationDirectory, STORE_FILENAME), NEW_ENCRYPTION_KEY))
      ).toEqual(['slack']);
    });

    it('errors with --browser-state when there is no browser state', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory, '--browser-state'], deps);

      expect(exitCode).toBe(1);
      expect(existsSync(join(destinationDirectory, STORE_FILENAME))).toBe(false);
    });

    it('overwrites an existing browser state in the destination', async () => {
      writeStore({});
      new EncryptedStorage(TEST_ENCRYPTION_KEY).writeFile(
        join(tempDir, BROWSER_STATE_FILENAME),
        '{"cookies":["new"]}'
      );
      const destinationDirectory = join(tempDir, 'export');
      const browserStateDestination = join(destinationDirectory, BROWSER_STATE_FILENAME);
      new EncryptedStorage(NEW_ENCRYPTION_KEY).writeFile(browserStateDestination, 'old');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory, '--browser-state'], deps);

      expect(exitCode).toBeNull();
      expect(new EncryptedStorage(NEW_ENCRYPTION_KEY).readFile(browserStateDestination)).toBe(
        '{"cookies":["new"]}'
      );
    });

    it('errors when the destination is an existing file, not a directory', async () => {
      writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
      const destinationDirectory = join(tempDir, 'export');
      writeFileSync(destinationDirectory, 'i am a file');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBe(1);
    });

    it('errors when there are no stored credentials to re-encrypt', async () => {
      writeStore({});
      const destinationDirectory = join(tempDir, 'export');

      const deps = withStdinKey(NEW_ENCRYPTION_KEY);
      await runCommand(['auth', 're-encrypt', destinationDirectory], deps);

      expect(exitCode).toBe(1);
      expect(existsSync(join(destinationDirectory, STORE_FILENAME))).toBe(false);
    });

    describe('with credentials of a type defined by a plugin', () => {
      class PluginCredentials implements ApiCredentials {
        static readonly objectType = 'pluginCredentials' as const;
        readonly objectType = PluginCredentials.objectType;

        constructor(readonly secret: string) {}

        static fromJSON(data: unknown): PluginCredentials {
          return new PluginCredentials((data as { readonly secret: string }).secret);
        }

        injectIntoCurlCall(curlArguments: readonly string[]): Promise<readonly string[]> {
          return Promise.resolve(['-H', `X-Secret: ${this.secret}`, ...curlArguments]);
        }

        isExpired(): undefined {
          return undefined;
        }

        toJSON(): { objectType: string; secret: string } {
          return { objectType: this.objectType, secret: this.secret };
        }
      }

      const PLUGIN_CREDENTIALS = { objectType: 'pluginCredentials', secret: 's3cret' };
      const PLUGIN_PREPARATION = { objectType: 'pluginCredentials', secret: 'prepared' };

      function withPluginCredentialsType(key: string): CliDependencies {
        return withStdinKey(key, {
          apiCredentialsTypes: [...BUILTIN_API_CREDENTIALS_TYPES, PluginCredentials],
        });
      }

      it('re-encrypts the credentials and the preparation', async () => {
        writeStore({ foo: PLUGIN_CREDENTIALS }, { foo: PLUGIN_PREPARATION });
        const destinationDirectory = join(tempDir, 'export');

        await runCommand(
          ['auth', 're-encrypt', destinationDirectory],
          withPluginCredentialsType(NEW_ENCRYPTION_KEY)
        );

        expect(errorLogs).toEqual([]);
        expect(exitCode).toBeNull();
        const destination = join(destinationDirectory, STORE_FILENAME);
        expect(readWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({ foo: PLUGIN_CREDENTIALS });
        expect(readPreparationsWithKey(destination, NEW_ENCRYPTION_KEY)).toEqual({
          foo: PLUGIN_PREPARATION,
        });
      });

      it('adds into a destination store that already holds such credentials', async () => {
        writeStore({ slack: { objectType: 'slack', token: 'tok', dCookie: 'cookie' } });
        const destinationDirectory = join(tempDir, 'export');
        stampDataFormatVersion(destinationDirectory);
        const destination = join(destinationDirectory, STORE_FILENAME);
        new EncryptedStorage(NEW_ENCRYPTION_KEY).writeFile(
          destination,
          JSON.stringify({ ...nestAccounts({ foo: PLUGIN_CREDENTIALS }), preparations: {} })
        );

        await runCommand(
          ['auth', 're-encrypt', destinationDirectory],
          withPluginCredentialsType(NEW_ENCRYPTION_KEY)
        );

        expect(errorLogs).toEqual([]);
        expect(exitCode).toBeNull();
        const reEncrypted = readWithKey(destination, NEW_ENCRYPTION_KEY);
        expect(Object.keys(reEncrypted).sort()).toEqual(['foo', 'slack']);
        expect(reEncrypted.foo).toEqual(PLUGIN_CREDENTIALS);
      });
    });
  });

  describe('auth set-nocurl command', () => {
    it('should store telegram bot credentials', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        registry: new ServiceRegistry([TELEGRAM]),
      });

      await runCommand(['auth', 'set-nocurl', 'telegram', '123456:ABC-DEF'], deps);

      expect(logs).toContain('Credentials stored.');

      expect(readDefaultCredentials(storePath, 'telegram')).toEqual({
        objectType: 'telegramBot',
        token: '123456:ABC-DEF',
      });
    });

    it('should return error for unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'set-nocurl', 'unknown-service', 'some-arg'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error when service does not support set-nocurl', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'set-nocurl', 'slack', 'some-token'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error when telegram token is missing', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([TELEGRAM]),
      });

      await runCommand(['auth', 'set-nocurl', 'telegram'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error when telegram token format is invalid', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([TELEGRAM]),
      });

      await runCommand(['auth', 'set-nocurl', 'telegram', 'not-a-valid-token'], deps);

      expect(exitCode).toBe(1);
    });
  });

  describe('prepare command', () => {
    it("stores an OAuth client as the service's preparation and reports success", async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_GMAIL]),
      });

      await runCommand(
        ['auth', 'prepare', 'google-gmail', '{"clientId":"cid","clientSecret":"csecret"}'],
        deps
      );

      expect(logs).toContain('Done');
      expect(readPreparations(storePath)['google-gmail']).toEqual({
        objectType: 'oauth',
        clientId: 'cid',
        clientSecret: 'csecret',
      });
      expect(readDefaultCredentials(storePath, 'google-gmail')).toBeUndefined();
    });

    it('returns an error for an unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'prepare', 'unknown-service', '{}'], deps);

      expect(exitCode).toBe(1);
    });

    it('returns an error for a service that does not support prepare', async () => {
      const deps = createMockDependencies();

      await runCommand(['auth', 'prepare', 'slack', '{"clientId":"a","clientSecret":"b"}'], deps);

      expect(exitCode).toBe(1);
    });

    it('returns an error and stores nothing for malformed JSON', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_GMAIL]),
      });

      await runCommand(['auth', 'prepare', 'google-gmail', '{not valid'], deps);

      expect(exitCode).toBe(1);
      const storedData = JSON.parse(readSecureFile(storePath) ?? '{}') as Record<string, unknown>;
      expect(storedData['google-gmail']).toBeUndefined();
    });

    it('returns an error for input that fails the schema', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_GMAIL]),
      });

      await runCommand(['auth', 'prepare', 'google-gmail', '{"clientId":"only-id"}'], deps);

      expect(exitCode).toBe(1);
      const storedData = JSON.parse(readSecureFile(storePath) ?? '{}') as Record<string, unknown>;
      expect(storedData['google-gmail']).toBeUndefined();
    });
  });

  describe('curl command', () => {
    it('should pass arguments to subprocess', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(capturedArgs).toEqual([
        '-H',
        'Authorization: Bearer stored-token',
        '-H',
        'Cookie: d=stored-cookie',
        'https://slack.com/api/test',
      ]);
      expect(exitCode).toBe(0);
    });

    it('should pass raw curl credentials to subprocess', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'rawCurl', curlArguments: ['-H', 'X-Custom: header'] },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(capturedArgs).toEqual(['-H', 'X-Custom: header', 'https://slack.com/api/test']);
      expect(exitCode).toBe(0);
    });

    it('should pass multiple arguments correctly', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies();

      await runCommand(
        [
          'curl',
          '--',
          '-X',
          'POST',
          '-H',
          'Content-Type: application/json',
          'https://slack.com/api/test',
        ],
        deps
      );

      expect(capturedArgs).toContain('-X');
      expect(capturedArgs).toContain('POST');
      expect(capturedArgs).toContain('-H');
      expect(capturedArgs).toContain('Content-Type: application/json');
      expect(capturedArgs).toContain('https://slack.com/api/test');
      expect(capturedArgs).toContain('Authorization: Bearer stored-token');
    });

    it('should return subprocess exit code', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies({
        runCurl: (): CurlResult => ({ returncode: 42, stdout: '', stderr: '' }),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(42);
    });

    it('should return error when no URL found', async () => {
      const deps = createMockDependencies();

      await runCommand(['curl', '--', '-X', 'POST'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error for unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['curl', 'https://unknown-api.example.com'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error when OAuth credentials lack an access token', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'google-gmail': { objectType: 'oauth', clientId: 'cid', clientSecret: 'csecret' },
          })
        )
      );

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_GMAIL]),
      });

      await runCommand(['curl', 'https://gmail.googleapis.com/gmail/v1/users/me/profile'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.length).toBeGreaterThan(0);
    });

    it('should route a shared Drive files call to the Docs service when only Docs is authed', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'google-docs': {
              objectType: 'oauth',
              clientId: 'cid',
              clientSecret: 'csecret',
              accessToken: 'docs-token',
            },
          })
        )
      );

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_DRIVE, GOOGLE_DOCS]),
      });

      await runCommand(['curl', 'https://www.googleapis.com/drive/v3/files?pageSize=1'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('Authorization: Bearer docs-token');
    });

    it('should prefer the canonical Drive service for a shared Drive files call when both are authed', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'google-drive': {
              objectType: 'oauth',
              clientId: 'cid',
              clientSecret: 'csecret',
              accessToken: 'drive-token',
            },
            'google-docs': {
              objectType: 'oauth',
              clientId: 'cid',
              clientSecret: 'csecret',
              accessToken: 'docs-token',
            },
          })
        )
      );

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_DRIVE, GOOGLE_DOCS]),
      });

      await runCommand(['curl', 'https://www.googleapis.com/drive/v3/files?pageSize=1'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('Authorization: Bearer drive-token');
    });

    it('should skip an expired candidate in favor of one with unexpired credentials', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'google-drive': {
              objectType: 'oauth',
              clientId: 'cid',
              clientSecret: 'csecret',
              accessToken: 'drive-token',
              accessTokenExpiresAt: '2000-01-01T00:00:00.000Z',
            },
            'google-docs': {
              objectType: 'oauth',
              clientId: 'cid',
              clientSecret: 'csecret',
              accessToken: 'docs-token',
            },
          })
        )
      );

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_DRIVE, GOOGLE_DOCS]),
        config: createMockConfig({ credentialsRefreshDisabled: true }),
      });

      await runCommand(['curl', 'https://www.googleapis.com/drive/v3/files?pageSize=1'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('Authorization: Bearer docs-token');
    });

    it('should not route a non-files Drive call to the Docs service', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'google-docs': {
              objectType: 'oauth',
              clientId: 'cid',
              clientSecret: 'csecret',
              accessToken: 'docs-token',
            },
          })
        )
      );

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GOOGLE_DRIVE, GOOGLE_DOCS]),
      });

      await runCommand(['curl', 'https://www.googleapis.com/drive/v3/about?fields=user'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((line) => line.includes('google-drive'))).toBe(true);
    });

    it('should report the matched service to curl when diagnostic headers are on', async () => {
      writeSecureFile(
        join(tempDir, 'credentials.json'),
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'rawCurl', curlArguments: ['-H', 'X-Custom: header'] },
          })
        )
      );
      const deps = createMockDependencies({
        config: createMockConfig({ diagnosticHeaders: true }),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual([
        '-H',
        'X-Latchkey-Matched-Service: slack',
        '-H',
        'X-Custom: header',
        'https://slack.com/api/test',
      ]);
    });

    it('should not report a matched service for a request that passes through', async () => {
      const deps = createMockDependencies({
        config: createMockConfig({ passthroughUnknown: true, diagnosticHeaders: true }),
      });

      await runCommand(['curl', 'https://unknown-api.example.com/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual(['https://unknown-api.example.com/test']);
    });

    it('should pass through unknown service when passthroughUnknown is enabled', async () => {
      const deps = createMockDependencies({
        config: createMockConfig({ passthroughUnknown: true }),
      });

      await runCommand(['curl', 'https://unknown-api.example.com/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual(['https://unknown-api.example.com/test']);
      expect(errorLogs).toHaveLength(0);
    });

    it('should pass through missing credentials when passthroughUnknown is enabled', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        config: createMockConfig({ passthroughUnknown: true }),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual(['https://slack.com/api/test']);
      expect(errorLogs).toHaveLength(0);
    });

    it('should still inject credentials for known services when passthroughUnknown is enabled', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies({
        config: createMockConfig({ passthroughUnknown: true }),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('Authorization: Bearer stored-token');
    });

    it('should read credentials from store and not call login', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const mockLogin = vi.fn();
      const mockSlackService: Service = createMockService({
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn(),
        getSession: vi.fn().mockReturnValue({ login: mockLogin }),
      });

      const deps = createMockDependencies({
        registry: new ServiceRegistry([mockSlackService]),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(mockLogin).not.toHaveBeenCalled();
      expect(capturedArgs).toContain('Authorization: Bearer stored-token');
    });

    it('should return error when no credentials in store', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies();

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(1);
    });

    it('should inject telegram bot token into URL path', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            telegram: { objectType: 'telegramBot', token: '123456:ABC-DEF' },
          })
        )
      );

      const deps = createMockDependencies({
        registry: new ServiceRegistry([TELEGRAM]),
      });

      await runCommand(['curl', 'https://api.telegram.org/getMe'], deps);

      expect(capturedArgs).toEqual(['https://api.telegram.org/bot123456:ABC-DEF/getMe']);
      expect(exitCode).toBe(0);
    });

    it('should work when service does not have getSession but credentials exist', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            nologin: { objectType: 'rawCurl', curlArguments: ['-H', 'X-API-Key: secret'] },
          })
        )
      );

      const noLoginService: Service = createMockService({
        name: 'nologin',
        displayName: 'No Login Service',
        baseApiUrls: ['https://nologin.example.com/api/'],
        loginUrl: 'https://nologin.example.com',
        info: 'A service without browser login support.',
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn().mockResolvedValue(ApiCredentialStatus.Valid),
        setCredentialsExample: (serviceName: string) =>
          `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`,
        // No getSession - service doesn't support browser login
        getSession: undefined,
      });

      const deps = createMockDependencies({
        registry: new ServiceRegistry([noLoginService]),
      });

      await runCommand(['curl', 'https://nologin.example.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('-H');
      expect(capturedArgs).toContain('X-API-Key: secret');
    });

    it('should reject request when permission check denies it', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies({
        checkPermission: () => Promise.resolve(false),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(126);
      expect(errorLogs[0]).toBe('Error: Request not permitted.');
      expect(capturedArgs).toHaveLength(0);
    });

    it('should allow request when permission check approves it', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const deps = createMockDependencies({
        checkPermission: () => Promise.resolve(true),
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('https://slack.com/api/test');
    });

    it('should report the account in use to the permission check', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify({
          credentials: {
            slack: {
              'work@example.com': {
                objectType: 'rawCurl',
                curlArguments: ['-H', 'X-Token: work'],
              },
            },
          },
        })
      );

      const capturedMetadata: (PermissionCheckMetadata | undefined)[] = [];
      const deps = createMockDependencies({
        checkPermission: (_request, _configPath, _doNotUseBuiltinSchemas, metadata) => {
          capturedMetadata.push(metadata);
          return Promise.resolve(true);
        },
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedMetadata).toEqual([{ account: 'work@example.com' }]);
    });

    it('should report the default account as an empty string to the permission check', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const capturedMetadata: (PermissionCheckMetadata | undefined)[] = [];
      const deps = createMockDependencies({
        checkPermission: (_request, _configPath, _doNotUseBuiltinSchemas, metadata) => {
          capturedMetadata.push(metadata);
          return Promise.resolve(true);
        },
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedMetadata).toEqual([{ account: '' }]);
    });

    it('should not report an account when the request is passed through', async () => {
      const capturedMetadata: (PermissionCheckMetadata | undefined)[] = [];
      const deps = createMockDependencies({
        config: createMockConfig({ passthroughUnknown: true }),
        checkPermission: (_request, _configPath, _doNotUseBuiltinSchemas, metadata) => {
          capturedMetadata.push(metadata);
          return Promise.resolve(true);
        },
      });

      await runCommand(['curl', 'https://unknown-api.example.com/test'], deps);

      expect(exitCode).toBe(0);
      expect(capturedMetadata).toEqual([undefined]);
    });

    it('should exit with error when permission check fails', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            slack: { objectType: 'slack', token: 'stored-token', dCookie: 'stored-cookie' },
          })
        )
      );

      const { PermissionCheckError } = await import('../src/permissions.js');
      const deps = createMockDependencies({
        checkPermission: () => {
          throw new PermissionCheckError('Permission check failed: bad config');
        },
      });

      await runCommand(['curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(126);
      expect(errorLogs[0]).toContain('Permission check failed');
      expect(capturedArgs).toHaveLength(0);
    });
  });

  describe('auth browser command', () => {
    it('should return error when service does not support browser login', async () => {
      const noLoginService: Service = createMockService({
        name: 'nologin',
        displayName: 'No Login Service',
        baseApiUrls: ['https://nologin.example.com/api/'],
        loginUrl: 'https://nologin.example.com',
        info: 'A service without browser login support.',
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn(),
        setCredentialsExample: (serviceName: string) =>
          `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`,
        // eslint-disable-next-line @typescript-eslint/unbound-method
        getCredentialsNoCurl: Service.prototype.getCredentialsNoCurl,
        // No getSession - service doesn't support browser login
        getSession: undefined,
      });

      const deps = createMockDependencies({
        registry: new ServiceRegistry([noLoginService]),
      });

      await runCommand(['auth', 'browser', 'nologin'], deps);

      expect(exitCode).toBe(1);
    });

    it('should return error when no graphical environment is available', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const originalPlatform = process.platform;
      const originalDisplay = process.env.DISPLAY;
      const originalWayland = process.env.WAYLAND_DISPLAY;
      try {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        delete process.env.DISPLAY;
        delete process.env.WAYLAND_DISPLAY;

        const deps = createMockDependencies();
        await runCommand(['auth', 'browser', 'slack'], deps);

        expect(exitCode).toBe(1);
        expect(errorLogs[0]).toContain('No graphical environment detected');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        if (originalDisplay !== undefined) {
          process.env.DISPLAY = originalDisplay;
        } else {
          delete process.env.DISPLAY;
        }
        if (originalWayland !== undefined) {
          process.env.WAYLAND_DISPLAY = originalWayland;
        } else {
          delete process.env.WAYLAND_DISPLAY;
        }
      }
    });

    it.each([
      [
        '--strict asks the session for a strict login',
        ['--strict'],
        { strict: true, systemBrowser: false },
      ],
      ['logs in leniently without --strict', [], { strict: false, systemBrowser: false }],
      [
        '--scopes asks the session for the listed scopes only',
        ['--scopes=read, write,read'],
        { strict: false, systemBrowser: false, scopes: ['read', 'write'] },
      ],
    ])('%s', async (_name, extraArguments, expectedLoginOptions) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, defaultScopes: ['read', 'write', 'admin'] }),
        });
        const deps = createMockDependencies({ registry: new ServiceRegistry([service]) });
        saveBrowserConfig(deps.config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        await runCommand(['auth', 'browser', 'slack', ...extraArguments], deps);

        expect(exitCode).toBeNull();
        expect(login.mock.calls[0]?.[3]).toEqual(expectedLoginOptions);
        expect(logs).toContain("Done. Stored credentials for account 'user@example.com'.");
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('--no-detect-account stores the login under the account given with --account', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({ getSession: vi.fn().mockReturnValue({ login }) });
        const deps = createMockDependencies({ registry: new ServiceRegistry([service]) });
        saveBrowserConfig(deps.config.configPath, {
          executablePath: process.execPath,
          source: 'system',
          discoveredAt: new Date().toISOString(),
        });

        await runCommand(
          ['--account', 'work', 'auth', 'browser', 'slack', '--no-detect-account'],
          deps
        );

        expect(exitCode).toBeNull();
        expect(logs).toContain("Done. Stored credentials for account 'work'.");
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('--system logs in with the system browser and needs no configured browser', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn().mockResolvedValue({
          credentials: new SlackApiCredentials('xoxc-token', 'cookie'),
          account: 'user@example.com',
        });
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: true }),
        });
        const deps = createMockDependencies({ registry: new ServiceRegistry([service]) });

        await runCommand(['auth', 'browser', 'slack', '--system'], deps);

        expect(exitCode).toBeNull();
        expect(login.mock.calls[0]?.[1]).toEqual({});
        expect(login.mock.calls[0]?.[3]).toEqual({ strict: false, systemBrowser: true });
        expect(logs).toContain("Done. Stored credentials for account 'user@example.com'.");
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('reports --system under LATCHKEY_EPHEMERAL_BROWSER as JSON on stderr', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn();
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: true }),
        });
        const deps = createMockDependencies({
          registry: new ServiceRegistry([service]),
          config: createMockConfig({ browserEphemeral: true }),
        });

        await runCommand(['auth', 'browser', 'slack', '--system'], deps);

        expect(exitCode).toBe(1);
        expect(login).not.toHaveBeenCalled();
        expect(errorLogs).toHaveLength(1);
        const reported = JSON.parse(errorLogs[0]!) as { errorCode: string; errorMessage: string };
        expect(reported.errorCode).toBe(ErrorCodes.systemBrowserCannotBeEphemeral);
        expect(reported.errorMessage).toContain('LATCHKEY_EPHEMERAL_BROWSER');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('reports --system for an unsupported service as JSON on stderr', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try {
        const login = vi.fn();
        const service = createMockService({
          getSession: vi.fn().mockReturnValue({ login, supportsSystemBrowser: false }),
        });
        const deps = createMockDependencies({ registry: new ServiceRegistry([service]) });

        await runCommand(['auth', 'browser', 'slack', '--system'], deps);

        expect(exitCode).toBe(1);
        expect(login).not.toHaveBeenCalled();
        expect(errorLogs).toHaveLength(1);
        const reported = JSON.parse(errorLogs[0]!) as { errorCode: string; errorMessage: string };
        expect(reported.errorCode).toBe(ErrorCodes.systemBrowserLoginNotSupported);
        expect(reported.errorMessage).toContain("'slack'");
        expect(reported.errorMessage).toContain('without --system');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('should suggest set-nocurl when service supports nocurl credentials', async () => {
      const nocurlService: Service = createMockService({
        name: 'nocurl-only',
        displayName: 'NoCurl Only Service',
        baseApiUrls: ['https://nocurl.example.com/api/'],
        loginUrl: 'https://nocurl.example.com',
        info: 'A service with nocurl credentials but no browser login.',
        credentialCheckCurlArguments: [],
        checkApiCredentials: vi.fn(),
        setCredentialsExample: (serviceName: string) =>
          `latchkey auth set-nocurl ${serviceName} <some-arg>`,
        getCredentialsNoCurl(arguments_: readonly string[]) {
          if (arguments_.length !== 1) {
            throw new Error('Expected exactly one argument');
          }
          return { objectType: 'test', injectIntoCurlCall: vi.fn(), isExpired: () => false };
        },
        // No getSession - service doesn't support browser login
        getSession: undefined,
      });

      const deps = createMockDependencies({
        registry: new ServiceRegistry([nocurlService]),
      });

      await runCommand(['auth', 'browser', 'nocurl-only'], deps);

      expect(exitCode).toBe(1);
    });
  });

  describe('services register command', () => {
    it('should register a new service', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-gitlab' registered.");

      // Should be findable by name
      expect(deps.registry.getByName('my-gitlab')).not.toBeNull();

      // Should be findable by URL
      expect(
        deps.registry.getCandidatesByUrl('https://gitlab.mycompany.com/api/v4/user')
      ).not.toHaveLength(0);
    });

    it('should persist registration to config.json', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      const configPath = deps.config.configPath;
      const entries = loadRegisteredServices(configPath);
      expect(entries.get('my-gitlab')).toEqual({
        baseApiUrl: 'https://gitlab.mycompany.com/api/',
        serviceFamily: 'gitlab',
      });
    });

    it('should reject unknown service family', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--service-family',
          'nonexistent',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('Unknown service family');
    });

    it('should reject duplicate service name', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('already exists');
    });

    it('should canonicalize service name to lowercase', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'My-GitLab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-gitlab' registered.");
      expect(deps.registry.getByName('my-gitlab')).not.toBeNull();
    });

    it('should convert spaces to hyphens in service name', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-api' registered.");
      expect(deps.registry.getByName('my-api')).not.toBeNull();
    });

    it('should reject service name with invalid characters', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my@service!', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('Invalid service name');
    });

    it('should not expose browser auth without --login-url', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      logs = [];
      exitCode = null;
      await runCommand(['services', 'info', 'my-gitlab'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.authOptions).toEqual(['set']);
    });

    it('should persist and restore loginUrl', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITHUB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-github',
          '--base-api-url',
          'https://github.mycompany.com/api/',
          '--service-family',
          'github',
          '--login-url',
          'https://github.mycompany.com/login',
        ],
        deps
      );

      const entries = loadRegisteredServices(deps.config.configPath);
      expect(entries.get('my-github')?.loginUrl).toBe('https://github.mycompany.com/login');
    });

    it('should reject --login-url without --service-family or --login-flow', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-url',
          'https://example.com/login',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--login-url requires either a --service-family');
    });

    it('should register a service with the cookie-capture login flow', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-url',
          'https://example.com/login',
          '--login-flow',
          'cookie-capture',
          '--login-flow-params',
          '{"cookieKeys": ["sessionid", "csrftoken"]}',
        ],
        deps
      );

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-service' registered.");
      expect(loadRegisteredServices(deps.config.configPath).get('my-service')).toEqual({
        baseApiUrl: 'https://example.com/api/',
        loginUrl: 'https://example.com/login',
        loginFlow: {
          name: 'cookie-capture',
          params: { cookieKeys: ['sessionid', 'csrftoken'] },
        },
      });

      logs = [];
      await runCommand(['services', 'info', 'my-service'], deps);
      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.authOptions).toEqual(['browser', 'set']);
    });

    const REMOTE_MCP_PARAMS = {
      mcpEndpoint: 'https://mcp.example.com/mcp',
      tokenEndpoint: 'https://auth.example.com/token',
      registrationEndpoint: 'https://auth.example.com/register',
    };

    it('should register an mcp service with the base API URL the flow determines', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-mcp',
          '--login-url',
          'https://auth.example.com/authorize',
          '--login-flow',
          'mcp',
          '--login-flow-params',
          JSON.stringify(REMOTE_MCP_PARAMS),
        ],
        deps
      );

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-mcp' registered.");
      expect(loadRegisteredServices(deps.config.configPath).get('my-mcp')).toEqual({
        baseApiUrl: 'https://mcp.example.com/',
        loginUrl: 'https://auth.example.com/authorize',
        loginFlow: { name: 'mcp', params: REMOTE_MCP_PARAMS },
      });

      logs = [];
      await runCommand(['services', 'info', 'my-mcp'], deps);
      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.baseApiUrls).toEqual(['https://mcp.example.com/']);
      expect(info.authOptions).toEqual(['browser', 'set']);
    });

    it('should let an explicit --base-api-url win over the one the login flow determines', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-mcp',
          '--base-api-url',
          'https://api.example.com/',
          '--login-url',
          'https://auth.example.com/authorize',
          '--login-flow',
          'mcp',
          '--login-flow-params',
          JSON.stringify(REMOTE_MCP_PARAMS),
        ],
        deps
      );

      expect(exitCode).toBeNull();
      expect(loadRegisteredServices(deps.config.configPath).get('my-mcp')).toMatchObject({
        baseApiUrl: 'https://api.example.com/',
      });
    });

    it('should require --base-api-url when the login flow does not determine it', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--login-url',
          'https://example.com/login',
          '--login-flow',
          'cookie-capture',
          '--login-flow-params',
          '{"cookieKeys": ["sessionid"]}',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--base-api-url is required');
    });

    it('should reject an unknown login flow and list the available ones', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-url',
          'https://example.com/login',
          '--login-flow',
          'nonexistent',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain("Unknown login flow 'nonexistent'");
      expect(errorLogs.join('\n')).toContain('cookie-capture');
    });

    it('should reject login flow parameters that are not valid JSON', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-url',
          'https://example.com/login',
          '--login-flow',
          'cookie-capture',
          '--login-flow-params',
          '{not json}',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--login-flow-params must be valid JSON');
    });

    it('should reject login flow parameters that do not match the flow schema', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-url',
          'https://example.com/login',
          '--login-flow',
          'cookie-capture',
          '--login-flow-params',
          '{"cookieKeys": []}',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain("Invalid parameters for login flow 'cookie-capture'");
    });

    it('should reject --login-flow-params without --login-flow', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-url',
          'https://example.com/login',
          '--login-flow-params',
          '{"cookieKeys": ["sessionid"]}',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--login-flow-params requires --login-flow');
    });

    it('should reject --login-flow without --login-url', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-service',
          '--base-api-url',
          'https://example.com/api/',
          '--login-flow',
          'cookie-capture',
          '--login-flow-params',
          '{"cookieKeys": ["sessionid"]}',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--login-flow requires --login-url');
    });

    it('should reject --login-flow combined with --service-family', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
          '--login-url',
          'https://gitlab.mycompany.com/users/sign_in',
          '--login-flow',
          'cookie-capture',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--login-flow cannot be combined with --service-family');
    });

    it('should reject --login-url when service family does not support browser login', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
          '--login-url',
          'https://gitlab.mycompany.com/users/sign_in',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('does not support browser login');
    });

    it('should require --login-url when service family supports browser login', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITHUB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-github',
          '--base-api-url',
          'https://github.mycompany.com/api/',
          '--service-family',
          'github',
        ],
        deps
      );

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('--login-url is required');
    });

    it('should make registered service usable with auth set', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      // Register the service
      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      // Now store credentials for it
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      logs = [];
      exitCode = null;
      await runCommand(['auth', 'set', 'my-gitlab', '-H', 'PRIVATE-TOKEN: my-secret-token'], deps);

      expect(exitCode).toBeNull();
      expect(logs).toContain('Credentials stored.');
    });

    it('should register a service without --service-family', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my-api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-api' registered.");

      // Should be findable by name
      expect(deps.registry.getByName('my-api')).not.toBeNull();

      // Should be findable by URL
      expect(deps.registry.getCandidatesByUrl('https://api.example.com/v1/users')).not.toHaveLength(
        0
      );
    });

    it('should persist registration without service family to config.json', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my-api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      const configPath = deps.config.configPath;
      const entries = loadRegisteredServices(configPath);
      expect(entries.get('my-api')).toEqual({
        baseApiUrl: 'https://api.example.com/',
      });
    });

    it('should not expose browser auth for service without family', async () => {
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(storePath, '{}');

      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my-api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      logs = [];
      exitCode = null;
      await runCommand(['services', 'info', 'my-api'], deps);

      const info = JSON.parse(logs[0] ?? '') as Record<string, unknown>;
      expect(info.authOptions).toEqual(['set']);
    });

    it('should make service without family usable with auth set and curl', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      // Register the service without family
      await runCommand(
        ['services', 'register', 'my-api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      // Store credentials
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'my-api': {
              objectType: 'rawCurl',
              curlArguments: ['-H', 'Authorization: Bearer my-token'],
            },
          })
        )
      );

      logs = [];
      exitCode = null;
      capturedArgs = [];
      await runCommand(['curl', 'https://api.example.com/v1/users'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('-H');
      expect(capturedArgs).toContain('Authorization: Bearer my-token');
    });

    it('should reject browser login for service without family', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my-api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      logs = [];
      errorLogs = [];
      exitCode = null;
      await runCommand(['auth', 'browser', 'my-api'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('does not support browser flows');
    });

    it('should reject set-nocurl for service without family', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        ['services', 'register', 'my-api', '--base-api-url', 'https://api.example.com/'],
        deps
      );

      logs = [];
      errorLogs = [];
      exitCode = null;
      await runCommand(['auth', 'set-nocurl', 'my-api', 'some-token'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('does not support set-nocurl');
    });

    it('should make registered service usable with curl', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      // Register the service
      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      // Store credentials
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'my-gitlab': {
              objectType: 'rawCurl',
              curlArguments: ['-H', 'PRIVATE-TOKEN: my-secret-token'],
            },
          })
        )
      );

      logs = [];
      exitCode = null;
      capturedArgs = [];
      await runCommand(['curl', 'https://gitlab.mycompany.com/api/v4/user'], deps);

      expect(exitCode).toBe(0);
      expect(capturedArgs).toContain('-H');
      expect(capturedArgs).toContain('PRIVATE-TOKEN: my-secret-token');
    });
  });

  describe('services deregister command', () => {
    it('should deregister a registered service', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      // Register a service first
      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      logs = [];
      exitCode = null;
      await runCommand(['services', 'deregister', 'my-gitlab'], deps);

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-gitlab' deregistered.");
    });

    it('should remove service from config.json', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      logs = [];
      exitCode = null;
      await runCommand(['services', 'deregister', 'my-gitlab'], deps);

      const entries = loadRegisteredServices(deps.config.configPath);
      expect(entries.get('my-gitlab')).toBeUndefined();
    });

    it('should reject deregistering an unknown service', async () => {
      const deps = createMockDependencies();

      await runCommand(['services', 'deregister', 'nonexistent'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('Unknown service');
    });

    it('should reject deregistering a built-in service', async () => {
      const deps = createMockDependencies();

      await runCommand(['services', 'deregister', 'slack'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('built-in service');
    });

    it('should reject deregistering when credentials still exist', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      // Register a service
      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      // Store credentials for it
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'my-gitlab': {
              objectType: 'rawCurl',
              curlArguments: ['-H', 'PRIVATE-TOKEN: my-secret-token'],
            },
          })
        )
      );

      logs = [];
      errorLogs = [];
      exitCode = null;
      await runCommand(['services', 'deregister', 'my-gitlab'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('Credentials or a preparation still exist');
      expect(errorLogs[0]).toContain('latchkey auth clear my-gitlab --all');

      // Service should still be in config
      const entries = loadRegisteredServices(deps.config.configPath);
      expect(entries.get('my-gitlab')).toBeDefined();
    });

    it('should reject deregistering when only a preparation still exists', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      // Store a preparation (but no credentials) for the service
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify({
          credentials: {},
          preparations: {
            'my-gitlab': { objectType: 'oauth', clientId: 'cid', clientSecret: 'csecret' },
          },
        })
      );

      logs = [];
      errorLogs = [];
      exitCode = null;
      await runCommand(['services', 'deregister', 'my-gitlab'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs[0]).toContain('Credentials or a preparation still exist');
      expect(errorLogs[0]).toContain('latchkey auth clear my-gitlab --all');

      // Service should still be in config
      const entries = loadRegisteredServices(deps.config.configPath);
      expect(entries.get('my-gitlab')).toBeDefined();
    });

    it('should allow deregistering after credentials are cleared', async () => {
      const deps = createMockDependencies({
        registry: new ServiceRegistry([GITLAB]),
      });

      // Register
      await runCommand(
        [
          'services',
          'register',
          'my-gitlab',
          '--base-api-url',
          'https://gitlab.mycompany.com/api/',
          '--service-family',
          'gitlab',
        ],
        deps
      );

      // Store and then clear credentials
      const storePath = join(tempDir, 'credentials.json');
      writeSecureFile(
        storePath,
        JSON.stringify(
          nestAccounts({
            'my-gitlab': {
              objectType: 'rawCurl',
              curlArguments: ['-H', 'PRIVATE-TOKEN: my-secret-token'],
            },
          })
        )
      );

      logs = [];
      errorLogs = [];
      exitCode = null;
      await runCommand(['auth', 'clear', 'my-gitlab'], deps);

      expect(exitCode).toBeNull();

      logs = [];
      errorLogs = [];
      exitCode = null;
      await runCommand(['services', 'deregister', 'my-gitlab'], deps);

      expect(exitCode).toBeNull();
      expect(logs).toContain("Service 'my-gitlab' deregistered.");
    });
  });

  describe('gateway create-jwt command', () => {
    it('prints a JWT for an existing absolute path', async () => {
      const permissionsPath = join(tempDir, 'permissions.json');
      writeFileSync(permissionsPath, '{}');
      const deps = createMockDependencies();

      await runCommand(['gateway', 'create-jwt', permissionsPath], deps);

      expect(exitCode).toBeNull();
      expect(logs).toHaveLength(1);
      const jwt = logs[0]!;
      expect(jwt.split('.')).toHaveLength(3);

      const signingKey = derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY);
      const payload = verifyPermissionsOverrideJwt(jwt, signingKey);
      expect(payload.permissionsConfig).toBe(permissionsPath);
    });

    it('refuses to issue a JWT when the path does not exist', async () => {
      const missingPath = join(tempDir, 'missing.json');
      const deps = createMockDependencies();

      await runCommand(['gateway', 'create-jwt', missingPath], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('does not exist'))).toBe(true);
    });

    it('issues a JWT without checking existence when --no-validate is given', async () => {
      const missingPath = join(tempDir, 'missing.json');
      const deps = createMockDependencies();

      await runCommand(['gateway', 'create-jwt', missingPath, '--no-validate'], deps);

      expect(exitCode).toBeNull();
      expect(logs).toHaveLength(1);
      const signingKey = derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY);
      const payload = verifyPermissionsOverrideJwt(logs[0]!, signingKey);
      expect(payload.permissionsConfig).toBe(missingPath);
    });

    it('rejects a non-absolute path', async () => {
      const deps = createMockDependencies();

      await runCommand(['gateway', 'create-jwt', 'relative.json', '--no-validate'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('absolute'))).toBe(true);
    });

    it('includes additional JSON-encoded claims in the minted JWT', async () => {
      const permissionsPath = join(tempDir, 'permissions.json');
      writeFileSync(permissionsPath, '{}');
      const deps = createMockDependencies();
      const additionalClaims = JSON.stringify({ issuer: 'tester', scopes: ['a', 'b'] });

      await runCommand(['gateway', 'create-jwt', permissionsPath, additionalClaims], deps);

      expect(exitCode).toBeNull();
      expect(logs).toHaveLength(1);
      const jwt = logs[0]!;
      const payloadSegment = jwt.split('.')[1]!;
      const payload: unknown = JSON.parse(
        Buffer.from(payloadSegment, 'base64url').toString('utf-8')
      );
      expect(payload).toEqual({
        issuer: 'tester',
        scopes: ['a', 'b'],
        permissionsConfig: permissionsPath,
      });
      const signingKey = derivePermissionsOverrideSigningKey(TEST_ENCRYPTION_KEY);
      expect(verifyPermissionsOverrideJwt(jwt, signingKey).permissionsConfig).toBe(permissionsPath);
    });

    it('rejects additional claims that are not valid JSON', async () => {
      const permissionsPath = join(tempDir, 'permissions.json');
      writeFileSync(permissionsPath, '{}');
      const deps = createMockDependencies();

      await runCommand(['gateway', 'create-jwt', permissionsPath, 'not-json'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('valid JSON'))).toBe(true);
    });

    it('rejects additional claims that are not a JSON object', async () => {
      const permissionsPath = join(tempDir, 'permissions.json');
      writeFileSync(permissionsPath, '{}');
      const deps = createMockDependencies();

      await runCommand(['gateway', 'create-jwt', permissionsPath, '[1, 2, 3]'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('JSON object'))).toBe(true);
    });

    it('rejects additional claims whose keys collide with default claims', async () => {
      const permissionsPath = join(tempDir, 'permissions.json');
      writeFileSync(permissionsPath, '{}');
      const deps = createMockDependencies();
      const additionalClaims = JSON.stringify({ permissionsConfig: '/elsewhere.json' });

      await runCommand(['gateway', 'create-jwt', permissionsPath, additionalClaims], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('reserved key'))).toBe(true);
    });
  });

  describe('auth import-chrome command', () => {
    it('reports an unreadable Chrome profile as JSON on stderr', async () => {
      vi.mocked(importChromeBrowserState).mockRejectedValueOnce(
        new ChromeProfileNotReadableError('/Users/jane/Chrome/Default', new Error('EPERM: nope'))
      );
      const deps = createMockDependencies();

      await runCommand(['auth', 'import-chrome'], deps);

      expect(exitCode).toBe(1);
      expect(errorLogs).toHaveLength(1);
      const reported = JSON.parse(errorLogs[0]!) as { errorCode: string; errorMessage: string };
      expect(reported.errorCode).toBe(ErrorCodes.chromeProfileNotReadable);
      expect(reported.errorMessage).toContain('/Users/jane/Chrome/Default');
      expect(reported.errorMessage).toContain('EPERM: nope');
    });
  });

  describe('gateway mode (LATCHKEY_GATEWAY)', () => {
    const GATEWAY_URL = 'http://localhost:9000';
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    function makeFetchMock(response: Response) {
      const fetchMock = vi.fn().mockResolvedValue(response);
      globalThis.fetch = fetchMock;
      return fetchMock;
    }

    it('forwards `services list` to the gateway /latchkey endpoint', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: ['slack', 'github'] }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['services', 'list', '--builtin'], deps);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${GATEWAY_URL}/latchkey`);
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'services list',
        params: { builtin: true },
      });
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0] ?? '') as unknown).toEqual(['slack', 'github']);
    });

    it('asks the gateway for a `--dry-run curl` report over the /latchkey endpoint', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: { credentialsInjected: true, service: 'slack' } }), {
          status: 200,
        })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(
        [
          '--dry-run',
          '--account',
          'work',
          'curl',
          '-H',
          'Content-Type: application/json',
          '-d',
          '{"text":"hi"}',
          'https://slack.com/api/chat.postMessage',
        ],
        deps
      );

      expect(exitCode).toBe(0);
      expect(capturedArgs).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${GATEWAY_URL}/latchkey`);
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'curl dry-run',
        params: {
          method: 'POST',
          url: 'https://slack.com/api/chat.postMessage',
          headers: { 'content-type': 'application/json' },
          bodyBase64: Buffer.from('{"text":"hi"}').toString('base64'),
          account: 'work',
        },
      });
      expect(JSON.parse(logs[0] ?? '') as unknown).toEqual({
        credentialsInjected: true,
        service: 'slack',
      });
    });

    it('exits with the permission-denied code when the gateway denies a dry run', async () => {
      makeFetchMock(
        new Response(JSON.stringify({ error: 'Request not permitted.', latchkeyError: true }), {
          status: 403,
        })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['--dry-run', 'curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(PERMISSION_DENIED_EXIT_CODE);
      expect(capturedArgs).toEqual([]);
      expect(errorLogs.join('\n')).toContain('Request not permitted.');
    });

    it('fails without sending anything when the gateway does not know dry runs', async () => {
      makeFetchMock(
        new Response(
          JSON.stringify({ error: "unknown command 'curl dry-run'", latchkeyError: true }),
          { status: 400 }
        )
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['--dry-run', 'curl', 'https://slack.com/api/test'], deps);

      expect(exitCode).toBe(1);
      expect(capturedArgs).toEqual([]);
      expect(errorLogs.join('\n')).toContain("unknown command 'curl dry-run'");
    });

    it('refuses a dry run whose body curl would read from stdin', async () => {
      const fetchMock = makeFetchMock(new Response('{}', { status: 200 }));
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(
        ['--dry-run', 'curl', '-d', '@-', 'https://slack.com/api/chat.postMessage'],
        deps
      );

      expect(exitCode).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(capturedArgs).toEqual([]);
      expect(errorLogs.join('\n')).toContain('stdin');
    });

    it('forwards `services info` to the gateway /latchkey endpoint', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: { type: 'built-in' } }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['services', 'info', 'slack'], deps);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'services info',
        params: { serviceName: 'slack' },
      });
    });

    it('forwards `auth list` to the gateway /latchkey endpoint', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: { slack: { credentialType: 'slack' } } }), {
          status: 200,
        })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'list'], deps);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({ command: 'auth list' });
      expect(JSON.parse(logs[0] ?? '') as unknown).toEqual({
        slack: { credentialType: 'slack' },
      });
    });

    it('forwards `auth browser` to the gateway /latchkey endpoint', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: null }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'browser', 'slack'], deps);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth browser',
        params: { serviceName: 'slack' },
      });
      expect(logs).toContain('Done');
    });

    it('forwards `auth browser --strict` to the gateway as a strict login', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: null }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'browser', 'slack', '--strict'], deps);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth browser',
        params: { serviceName: 'slack', strict: true },
      });
    });

    it('forwards `auth browser --no-detect-account` to the gateway', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: { account: 'work' } }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(
        ['--account', 'work', 'auth', 'browser', 'slack', '--no-detect-account'],
        deps
      );

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth browser',
        params: { serviceName: 'slack', account: 'work', detectAccount: false },
      });
    });

    it('forwards `auth browser --with-preparation` to the gateway', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: { account: 'work' } }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(
        ['auth', 'browser', 'slack', '--with-preparation', '{"clientId":"id"}'],
        deps
      );

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth browser',
        params: { serviceName: 'slack', withPreparation: '{"clientId":"id"}' },
      });
    });

    it('forwards `auth browser --scopes` to the gateway as a list of scopes', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: null }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'browser', 'slack', '--scopes', 'read,write'], deps);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth browser',
        params: { serviceName: 'slack', scopes: ['read', 'write'] },
      });
    });

    it('forwards `auth browser --system` to the gateway as a system browser login', async () => {
      const fetchMock = makeFetchMock(
        new Response(JSON.stringify({ result: null }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'browser', 'slack', '--system'], deps);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth browser',
        params: { serviceName: 'slack', systemBrowser: true },
      });
    });

    it('reports the account returned by the gateway for `auth browser`', async () => {
      makeFetchMock(
        new Response(JSON.stringify({ result: { account: 'user@example.com' } }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'browser', 'slack'], deps);

      expect(logs).toContain("Done. Stored credentials for account 'user@example.com'.");
    });

    it('forwards `auth browser-prepare` and reports `Already prepared.` when the gateway says so', async () => {
      makeFetchMock(
        new Response(JSON.stringify({ result: { alreadyPrepared: true } }), { status: 200 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['auth', 'browser-prepare', 'slack'], deps);

      expect(logs).toContain('Already prepared.');
    });

    it('forwards `prepare` to the gateway /latchkey endpoint', async () => {
      const fetchMock = makeFetchMock(
        new Response(
          JSON.stringify({ result: { serviceName: 'google-gmail', credentialType: 'oauth' } }),
          { status: 200 }
        )
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(
        ['auth', 'prepare', 'google-gmail', '{"clientId":"cid","clientSecret":"csecret"}'],
        deps
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${GATEWAY_URL}/latchkey`);
      expect(JSON.parse(init.body as string) as unknown).toEqual({
        command: 'auth prepare',
        params: {
          serviceName: 'google-gmail',
          json: '{"clientId":"cid","clientSecret":"csecret"}',
        },
      });
      expect(logs).toContain('Done');
    });

    it.each([
      ['services list', ['services', 'list']],
      ['services info', ['services', 'info', 'foo']],
      ['auth list', ['auth', 'list']],
      ['auth browser', ['auth', 'browser', 'slack']],
      ['auth browser-prepare', ['auth', 'browser-prepare', 'slack']],
      ['auth prepare', ['auth', 'prepare', 'foo', '{}']],
    ])('reports gateway errors on stderr (not stdout) for `%s`', async (_name, argv) => {
      makeFetchMock(
        new Response(JSON.stringify({ error: 'Unknown service: foo.' }), { status: 400 })
      );
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(argv, deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('Unknown service: foo.'))).toBe(true);
      // The error message must never be printed to stdout — that would
      // interleave into JSON output consumed by callers.
      expect(logs.join('\n')).not.toContain('Unknown service: foo.');
      expect(logs).toEqual([]);
    });

    it('rewrites the curl target URL to the gateway /gateway endpoint', async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['curl', '-X', 'GET', 'https://slack.com/api/auth.test'], deps);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(capturedArgs).toEqual([
        '-X',
        'GET',
        `${GATEWAY_URL}/gateway/https://slack.com/api/auth.test`,
      ]);
    });

    it('rewrites latchkey-self.invalid curl targets directly onto the gateway base URL', async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(
        ['curl', '-X', 'GET', 'https://latchkey-self.invalid/extensions/myorg/hello'],
        deps
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(capturedArgs).toEqual(['-X', 'GET', `${GATEWAY_URL}/extensions/myorg/hello`]);
    });

    it('errors when `latchkey curl` has no URL to rewrite', async () => {
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(['curl', '-X', 'GET'], deps);

      expect(exitCode).toBe(1);
      expect(capturedArgs).toEqual([]);
    });

    it.each([
      [
        'services register',
        ['services', 'register', 'my-gitlab', '--base-api-url', 'https://gitlab.example.com'],
      ],
      ['services deregister', ['services', 'deregister', 'my-gitlab']],
      ['auth clear', ['auth', 'clear', 'slack']],
      ['auth set', ['auth', 'set', 'slack', '-H', 'Authorization: Bearer xoxb-test']],
      ['auth set-nocurl', ['auth', 'set-nocurl', 'slack', 'x']],
      ['gateway', ['gateway']],
      ['ensure-browser', ['ensure-browser']],
      ['auth re-encrypt', ['auth', 're-encrypt', '/tmp/does-not-matter-dir']],
      ['auth import-chrome', ['auth', 'import-chrome']],
    ])('refuses to run `%s` in gateway mode', async (_name, argv) => {
      const deps = createMockDependencies({
        config: createMockConfig({ gatewayUrl: GATEWAY_URL }),
      });

      await runCommand(argv, deps);

      expect(exitCode).toBe(1);
      expect(errorLogs.some((message) => message.includes('LATCHKEY_GATEWAY'))).toBe(true);
    });
  });
});

describe('registeredServiceStore', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-store-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should save and load registered services', () => {
    const configPath = join(tempDir, 'config.json');

    saveRegisteredService(configPath, 'my-gitlab', {
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
    });

    const entries = loadRegisteredServices(configPath);
    expect(entries.size).toBe(1);
    expect(entries.get('my-gitlab')).toEqual({
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
    });
  });

  it('should return empty map for nonexistent config file', () => {
    const configPath = join(tempDir, 'nonexistent.json');
    const entries = loadRegisteredServices(configPath);
    expect(entries.size).toBe(0);
  });

  it('should preserve existing config data when saving', () => {
    const configPath = join(tempDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ browser: { executablePath: '/usr/bin/chrome' } }));

    saveRegisteredService(configPath, 'my-gitlab', {
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
    });

    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    expect(content.browser).toEqual({ executablePath: '/usr/bin/chrome' });
    expect(content.registeredServices).toBeDefined();
  });

  it('should load registered services into registry', () => {
    const configPath = join(tempDir, 'config.json');
    saveRegisteredService(configPath, 'my-gitlab', {
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
    });

    const registry = new ServiceRegistry([GITLAB]);
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);

    const service = registry.getByName('my-gitlab');
    expect(service).not.toBeNull();
    expect(service!.baseApiUrls).toEqual(['https://gitlab.mycompany.com/api/']);
  });

  it('should load registered service with loginUrl into registry', () => {
    const configPath = join(tempDir, 'config.json');
    saveRegisteredService(configPath, 'my-gitlab', {
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
      loginUrl: 'https://gitlab.mycompany.com/users/sign_in',
    });

    const registry = new ServiceRegistry([GITLAB]);
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);

    const service = registry.getByName('my-gitlab');
    expect(service).not.toBeNull();
    expect(service!.loginUrl).toBe('https://gitlab.mycompany.com/users/sign_in');
  });

  it('should load registered service without family into registry', () => {
    const configPath = join(tempDir, 'config.json');
    saveRegisteredService(configPath, 'my-api', {
      baseApiUrl: 'https://api.example.com/',
    });

    const registry = new ServiceRegistry([GITLAB]);
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);

    const service = registry.getByName('my-api');
    expect(service).not.toBeNull();
    expect(service!.baseApiUrls).toEqual(['https://api.example.com/']);
    expect(service!.getSession).toBeUndefined(); // eslint-disable-line @typescript-eslint/unbound-method
    expect(service!.loginUrl).toBe('');
  });

  it('should load registered service with a login flow into registry', () => {
    const configPath = join(tempDir, 'config.json');
    saveRegisteredService(configPath, 'my-api', {
      baseApiUrl: 'https://api.example.com/',
      loginUrl: 'https://example.com/login',
      loginFlow: { name: 'cookie-capture', params: { cookieKeys: ['session_id'] } },
    });

    const registry = new ServiceRegistry([GITLAB]);
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);

    const service = registry.getByName('my-api');
    expect(service).not.toBeNull();
    expect(service!.getSession).toBeDefined(); // eslint-disable-line @typescript-eslint/unbound-method
    expect(service!.loginUrl).toBe('https://example.com/login');
  });

  it('should keep a service whose stored login flow no longer resolves', () => {
    const configPath = join(tempDir, 'config.json');
    saveRegisteredService(configPath, 'my-api', {
      baseApiUrl: 'https://api.example.com/',
      loginUrl: 'https://example.com/login',
      // Written by a newer Latchkey, or hand-edited: the service stays usable
      // with `auth set`, it just loses the browser login.
      loginFlow: { name: 'flow-from-the-future', params: { anything: true } },
    });

    const registry = new ServiceRegistry([GITLAB]);
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);

    const service = registry.getByName('my-api');
    expect(service).not.toBeNull();
    expect(service!.getSession).toBeUndefined(); // eslint-disable-line @typescript-eslint/unbound-method
  });

  it('should skip registered services with unknown family', () => {
    const configPath = join(tempDir, 'config.json');
    saveRegisteredService(configPath, 'my-unknown', {
      baseApiUrl: 'https://unknown.example.com/api/',
      serviceFamily: 'nonexistent',
    });

    const registry = new ServiceRegistry([GITLAB]);
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);

    expect(registry.getByName('my-unknown')).toBeNull();
  });

  it('should delete a registered service from config', () => {
    const configPath = join(tempDir, 'config.json');

    saveRegisteredService(configPath, 'my-gitlab', {
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
    });
    saveRegisteredService(configPath, 'my-github', {
      baseApiUrl: 'https://github.mycompany.com/api/',
      serviceFamily: 'github',
    });

    deleteRegisteredService(configPath, 'my-gitlab');

    const entries = loadRegisteredServices(configPath);
    expect(entries.get('my-gitlab')).toBeUndefined();
    expect(entries.get('my-github')).toBeDefined();
  });

  it('should preserve other config data when deleting', () => {
    const configPath = join(tempDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ browser: { executablePath: '/usr/bin/chrome' } }));

    saveRegisteredService(configPath, 'my-gitlab', {
      baseApiUrl: 'https://gitlab.mycompany.com/api/',
      serviceFamily: 'gitlab',
    });

    deleteRegisteredService(configPath, 'my-gitlab');

    const content = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    expect(content.browser).toEqual({ executablePath: '/usr/bin/chrome' });
  });
});

// Integration tests that run the actual CLI binary.
// Only tests that exercise behavior not covered by the DI unit tests above.
describe.skipIf(!cliPath)('CLI integration tests (subprocess)', () => {
  let tempDir: string;
  let testEnv: TestEnv;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'latchkey-cli-test-'));
    testEnv = {
      LATCHKEY_DIRECTORY: tempDir,
    };
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should return non-zero exit code for unknown service URL', () => {
    const result = runCli(['curl', 'https://unknown-api.example.com'], testEnv);
    expect(result.exitCode).toBe(1);
  });

  it('should return error when browser is disabled via LATCHKEY_DISABLE_BROWSER', () => {
    const result = runCli(['auth', 'browser', 'slack'], {
      ...testEnv,
      LATCHKEY_DISABLE_BROWSER: '1',
    });
    expect(result.exitCode).toBe(1);
  });

  it('should return error for auth browser when no graphical environment is available on linux', () => {
    // This test only makes sense on Linux where the check is active
    if (process.platform !== 'linux') {
      return;
    }
    const result = runCli(['auth', 'browser', 'slack'], testEnv, {
      removeEnvVars: ['DISPLAY', 'WAYLAND_DISPLAY'],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No graphical environment detected');
  });

  it('should list services as JSON', () => {
    const result = runCli(['services', 'list'], testEnv);
    expect(result.exitCode).toBe(0);

    const services = JSON.parse(result.stdout.trim()) as string[];
    expect(services).toContain('slack');
    expect(services).toContain('github');
  });
});
