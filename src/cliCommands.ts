/**
 * CLI command implementations with dependency injection for testability.
 */

import { Command } from 'commander';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AmbiguousAccountError,
  ApiCredentialStore,
  ApiCredentialStoreError,
} from './apiCredentials/store.js';
import {
  ApiCredentials,
  ApiCredentialsType,
  ApiCredentialsUsageError,
  RawCurlCredentials,
} from './apiCredentials/base.js';
import { BUILTIN_API_CREDENTIALS_TYPES } from './apiCredentials/serialization.js';
import {
  buildCurlDryRunReport,
  CredentialsExpiredError,
  NoCredentialsForServiceError,
  NoServiceForUrlError,
  prepareCurlInvocation,
  type CurlInvocationPreparation,
  RequestNotPermittedError,
  UrlExtractionFailedError,
} from './curlInjection.js';
import {
  BROWSER_SOURCES,
  BrowserNotFoundError,
  DEFAULT_BROWSER_SOURCES,
  ensureBrowser,
  type BrowserSource,
} from './browserConfig.js';
import {
  ChromeNotFoundError,
  ChromeProfileNotFoundError,
  ChromeProfileTooLargeError,
  collectLoginOrigins,
  importChromeBrowserState,
  InvalidBrowserStateError,
} from './browserStateImport.js';
import { Config, getConfig } from './config.js';
import { deleteRegisteredService, saveRegisteredService } from './configDataStore.js';
import {
  BrowserDisabledError,
  BrowserFlowsNotSupportedError,
  GraphicalEnvironmentNotFoundError,
} from './playwrightUtils.js';
import { BrowserFeaturesUnavailableError, loadPlaywright } from './playwrightLoader.js';
import type { CurlResult } from './curl.js';
import { EncryptedStorage, EncryptedStorageError } from './encryptedStorage.js';
import { encrypt, EncryptionError, resolveEncryptionKey } from './encryption.js';
import {
  BUILTIN_SERVICES,
  createServiceRegistry,
  DuplicateServiceNameError,
  InvalidServiceNameError,
  ServiceRegistry,
  canonicalizeServiceName,
} from './serviceRegistry.js';
import { buildRegisteredServiceOptions, RegisteredService } from './services/core/registered.js';
import {
  combineWithPluginApiCredentialsTypes,
  combineWithPluginServices,
  loadPlugins,
} from './plugins.js';
import { createLatchkeySdk } from './pluginSdk.js';
import {
  LOGIN_FLOWS,
  LoginCancelledError,
  LoginFailedError,
  LoginFlowParamsInvalidError,
  NoCurlCredentialsNotSupportedError,
  PrepareInputInvalidError,
  PrepareNotSupportedError,
  resolveLoginFlow,
  Service,
  UnknownLoginFlowError,
  formatLoginFlowsHelp,
  type LoginFlow,
} from './services/index.js';
import {
  CurlParseError,
  extractUrlFromCurlArguments,
  run as curlRun,
  runStreaming as curlRunStreaming,
} from './curl.js';
import {
  checkPermission,
  PermissionCheckError,
  type PermissionCheckMetadata,
} from './permissions.js';
import { CodedError, ErrorMessages, formatCodedErrorAsJson } from './errorMessages.js';
import {
  LATEST_VERSION,
  MigrationError,
  readDataFormatVersionOfDirectory,
  writeDataFormatVersionOfDirectory,
} from './migrations.js';
import { getSkillMdContent } from './skillMd.js';
import { DEFAULT_GATEWAY_MAX_BODY_SIZE } from './gateway/gatewayEndpoint.js';
import { startGateway } from './gateway/server.js';
import {
  buildCurlDryRunRequest,
  callLatchkeyEndpoint,
  CurlDryRunBodyUnavailableError,
  GatewayCommandNotSupportedError,
  GatewayCurlRewriteError,
  GatewayRequestError,
  rewriteCurlArgumentsForGateway,
} from './gateway/client.js';
import type { LatchkeyRequest } from './gateway/latchkeyEndpoint.js';
import {
  createPermissionsOverrideJwt,
  derivePermissionsOverrideSigningKey,
  InvalidPermissionsOverrideError,
} from './gateway/permissionsOverride.js';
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
  BrowserNotConfiguredError,
  NotAnMcpServiceError,
  PreparationRequiredError,
} from './sharedOperations.js';
import {
  McpToolListError,
  McpToolMarksInsufficientError,
} from './services/core/mcpPermissionSchemas.js';
import { VERSION } from './version.js';

/**
 * Exit code used when a request is rejected by permission rules.
 * Uses the Unix convention for "command not permitted" (126).
 * Curl itself does not use this exit code.
 */
export const PERMISSION_DENIED_EXIT_CODE = 126;

/**
 * Dependencies that can be injected for testing.
 */
export interface CliDependencies {
  readonly registry: ServiceRegistry;
  /**
   * The services latchkey ships with plus those its plugins contribute, which
   * is what a registry is built on top of before config.json is applied to it.
   * The gateway rebuilds a registry from these on every request, so it needs
   * them separately from `registry`, which has already had config.json applied
   * and the hidden services removed.
   */
  readonly baseServices: readonly Service[];
  /**
   * Every credentials type that can be stored: the ones latchkey ships with
   * plus those its plugins define.
   */
  readonly apiCredentialsTypes: readonly ApiCredentialsType[];
  readonly config: Config;
  readonly runCurl: (args: readonly string[]) => CurlResult;
  readonly runCurlStreaming: typeof curlRunStreaming;
  readonly checkPermission: (
    request: Request,
    configPath: string,
    doNotUseBuiltinSchemas: boolean,
    metadata?: PermissionCheckMetadata
  ) => Promise<boolean>;
  readonly confirm: (message: string) => Promise<boolean>;
  readonly readStdin: () => Promise<string>;
  readonly exit: (code: number) => never;
  readonly log: (message: string) => void;
  readonly errorLog: (message: string) => void;
  readonly version: string;
}

/**
 * Default implementation of CLI dependencies. Loads the plugins, which is why
 * it is asynchronous; throws `PluginLoadError` when one of them is broken.
 */
export async function createDefaultDependencies(): Promise<CliDependencies> {
  const config = getConfig();
  const plugins = await loadPlugins(config.pluginsDirectoryPath, createLatchkeySdk(VERSION));
  const baseServices = combineWithPluginServices(BUILTIN_SERVICES, plugins);
  return {
    // Pointed at a remote gateway, the CLI forwards commands rather than
    // resolving services itself, so it leaves the registered ones to the
    // gateway.
    registry: createServiceRegistry(
      baseServices,
      config.gatewayUrl === null ? config.configPath : null,
      config.hideBuiltinServices
    ),
    baseServices,
    apiCredentialsTypes: combineWithPluginApiCredentialsTypes(
      BUILTIN_API_CREDENTIALS_TYPES,
      plugins
    ),
    config,
    runCurl: curlRun,
    runCurlStreaming: curlRunStreaming,
    checkPermission: checkPermission,
    confirm: defaultConfirm,
    readStdin: defaultReadStdin,
    exit: (code: number) => process.exit(code),
    log: (message: string) => {
      console.log(message);
    },
    errorLog: (message: string) => {
      console.error(message);
    },
    version: VERSION,
  };
}

/**
 * Forward a request to the gateway's `/latchkey/` endpoint. On transport or
 * protocol errors the CLI exits with status 1 after logging the error message.
 */
async function forwardToGateway(deps: CliDependencies, request: LatchkeyRequest): Promise<unknown> {
  const gatewayUrl = deps.config.gatewayUrl;
  if (gatewayUrl === null) {
    throw new GatewayCommandNotSupportedError(request.command);
  }
  try {
    return await callLatchkeyEndpoint(
      gatewayUrl,
      request,
      deps.config.gatewayPassword,
      deps.config.gatewayPermissionsOverride
    );
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      deps.errorLog(`Error: ${error.message}`);
      deps.exit(1);
    }
    throw error;
  }
}

/**
 * If the CLI is running in gateway mode, log an error and exit. Used for
 * commands that manage local state and cannot be meaningfully delegated.
 */
function refuseInGatewayMode(deps: CliDependencies, commandName: string): void {
  if (deps.config.gatewayUrl !== null) {
    const error = new GatewayCommandNotSupportedError(commandName);
    deps.errorLog(`Error: ${error.message}`);
    deps.exit(1);
  }
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function defaultConfirm(message: string): Promise<boolean> {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    readline.question(`${message} (y/N) `, (answer) => {
      readline.close();
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
}

/**
 * How a registered service can be given a browser login. Kept next to the
 * command rather than in the README, since it is what someone reaching for
 * `--help` is trying to decide between.
 */
const REGISTRATION_MODES_HELP = [
  'Browser login:',
  '  `latchkey auth set` always works for a registered service. To also give it',
  '  `latchkey auth browser`, use one of:',
  '',
  '  1. --service-family: the login of a built-in service, for a self-hosted',
  '     instance of it. --login-url is the page the browser opens.',
  '',
  '       $ latchkey services register my-github --service-family=github \\',
  '           --base-api-url="https://github.example.com/api/v3/" \\',
  '           --login-url="https://github.example.com/login"',
  '',
  '  2. --login-flow: one of the generic login flows below, configured by the',
  '     JSON object in --login-flow-params.',
].join('\n');

/** The login flow chosen at registration time, with the JSON it was configured from. */
interface ChosenLoginFlow {
  readonly flow: LoginFlow;
  readonly params: Record<string, unknown> | undefined;
}

/**
 * Parse `--login-flow-params` and resolve the named flow against it, reporting
 * anything unusable and exiting. Returns the parameters alongside the flow so
 * they can be stored exactly as validated.
 */
function resolveLoginFlowOrExit(
  deps: CliDependencies,
  flowName: string,
  paramsJson: string | undefined
): ChosenLoginFlow {
  let params: Record<string, unknown> | undefined;
  if (paramsJson !== undefined) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(paramsJson);
    } catch {
      deps.errorLog('Error: --login-flow-params must be valid JSON.');
      deps.exit(1);
    }
    if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
      deps.errorLog('Error: --login-flow-params must be a JSON object.');
      deps.exit(1);
    }
    params = parsedJson as Record<string, unknown>;
  }

  try {
    return { flow: resolveLoginFlow(flowName, params), params };
  } catch (error) {
    if (error instanceof UnknownLoginFlowError) {
      deps.errorLog(`Error: ${error.message}`);
      for (const availableFlow of LOGIN_FLOWS) {
        deps.errorLog(`  ${availableFlow.flowName}: ${availableFlow.summary}`);
      }
      deps.exit(1);
    }
    if (error instanceof LoginFlowParamsInvalidError) {
      deps.errorLog(`Error: ${error.message}`);
      deps.exit(1);
    }
    throw error;
  }
}

async function clearAll(deps: CliDependencies, yes: boolean): Promise<void> {
  const latchkeyStore = deps.config.credentialStorePath;
  const browserState = deps.config.browserStatePath;

  const filesToDelete: string[] = [];
  if (existsSync(latchkeyStore)) {
    filesToDelete.push(latchkeyStore);
  }
  if (existsSync(browserState)) {
    filesToDelete.push(browserState);
  }

  if (filesToDelete.length === 0) {
    deps.log('No files to delete.');
    return;
  }

  if (!yes) {
    deps.log('This will delete the following files:');
    for (const filePath of filesToDelete) {
      deps.log(`  ${filePath}`);
    }

    const confirmed = await deps.confirm('Are you sure you want to continue?');
    if (!confirmed) {
      deps.log('Aborted.');
      deps.exit(1);
    }
  }

  for (const filePath of filesToDelete) {
    unlinkSync(filePath);
    if (filePath === latchkeyStore) {
      deps.log(`Deleted credentials store: ${filePath}`);
    } else {
      deps.log(`Deleted browser state: ${filePath}`);
    }
  }
}

export async function resolveEncryptionKeyFromConfig(config: Config): Promise<string> {
  const hasEncryptedData =
    existsSync(config.credentialStorePath) || existsSync(config.browserStatePath);
  return resolveEncryptionKey({
    encryptionKeyOverride: config.encryptionKeyOverride,
    serviceName: config.serviceName,
    accountName: config.accountName,
    allowKeyGeneration: !hasEncryptedData,
  });
}

async function createEncryptedStorageFromConfig(config: Config): Promise<EncryptedStorage> {
  const key = await resolveEncryptionKeyFromConfig(config);
  return new EncryptedStorage(key);
}

export function createApiCredentialStore(
  deps: CliDependencies,
  encryptedStorage: EncryptedStorage
): ApiCredentialStore {
  return new ApiCredentialStore(
    deps.config.credentialStorePath,
    encryptedStorage,
    deps.apiCredentialsTypes
  );
}

async function clearService(
  deps: CliDependencies,
  serviceName: string,
  account: string | undefined,
  all: boolean
): Promise<void> {
  const service = deps.registry.getByName(serviceName);
  if (service === null) {
    deps.errorLog(`Error: Unknown service: ${serviceName}`);
    deps.errorLog("Use 'latchkey services list' to see available services.");
    deps.exit(1);
  }

  const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
  const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);

  let deleted: boolean;
  try {
    deleted = all
      ? apiCredentialStore.deleteAll(serviceName)
      : apiCredentialStore.delete(serviceName, account);
  } catch (error) {
    if (error instanceof AmbiguousAccountError) {
      deps.errorLog(`Error: ${error.message}`);
      deps.exit(1);
    }
    throw error;
  }

  if (deleted) {
    deps.log(`API credentials for ${serviceName} have been cleared.`);
  } else {
    deps.log(`No API credentials found for ${serviceName}.`);
  }
}

/**
 * Build the "Done" message for a completed browser flow, naming the account the
 * credentials were stored under when it is not the default (unnamed) account.
 */
/** Split a comma-separated `--scopes` value, tolerating spaces and repeats. */
function parseScopeList(value: string): readonly string[] {
  const scopes = value
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope !== '');
  return [...new Set(scopes)];
}

function loginDoneMessage(account: string | undefined): string {
  return account !== undefined && account !== ''
    ? `Done. Stored credentials for account '${account}'.`
    : 'Done';
}

/**
 * Build the space-separated command path (e.g. "auth set") for a command,
 * excluding the root program name.
 */
function fullCommandPath(command: Command): string {
  const parts: string[] = [];
  let current: Command = command;
  while (current.parent) {
    parts.unshift(current.name());
    current = current.parent;
  }
  return parts.join(' ');
}

/**
 * Build the `latchkey` command-line program on top of `program`. Settings
 * that subcommands inherit, such as `exitOverride()`, have to be applied to
 * `program` beforehand, because commander copies them when a subcommand is
 * created.
 */
export function createProgram(deps: CliDependencies, program: Command = new Command()): Command {
  program
    .name('latchkey')
    .description(
      'A command-line tool that injects API credentials to curl requests to known public APIs.'
    )
    .version(VERSION);
  registerCommands(program, deps);
  return program;
}

/**
 * Register all CLI commands on the given program.
 */
export function registerCommands(program: Command, deps: CliDependencies): void {
  program.option(
    '--account <account>',
    "Account (e.g. an e-mail) whose credentials to use. Supported by 'curl', " +
      "'services permission-schemas', 'auth set', 'auth set-nocurl', 'auth clear', " +
      "'auth browser', and 'auth re-encrypt'. Required when a service has more than " +
      'one stored account.'
  );

  program.option(
    '--dry-run',
    "Do not send the request; print diagnostics as JSON instead. Supported by 'curl'."
  );

  // Both are global options; commander exposes them on the root program
  // regardless of which subcommand is invoked.
  const getAccount = (): string | undefined => program.opts<{ account?: string }>().account;
  const isDryRun = (): boolean => program.opts<{ dryRun?: boolean }>().dryRun === true;

  // Only these commands act on a specific account. Every other command must
  // reject --account rather than silently ignore it, so users are never misled
  // into thinking it took effect. The same holds for --dry-run, which for now
  // only 'curl' knows how to honor.
  const accountAwareCommands = new Set([
    'curl',
    'services permission-schemas',
    'auth set',
    'auth set-nocurl',
    'auth clear',
    'auth browser',
    'auth re-encrypt',
  ]);
  const dryRunAwareCommands = new Set(['curl']);
  program.hook('preAction', (_thisCommand, actionCommand) => {
    const commandPath = fullCommandPath(actionCommand);
    if (getAccount() !== undefined && !accountAwareCommands.has(commandPath)) {
      deps.errorLog(`Error: The --account option is not supported by 'latchkey ${commandPath}'.`);
      deps.exit(1);
    }
    if (isDryRun() && !dryRunAwareCommands.has(commandPath)) {
      deps.errorLog(`Error: The --dry-run option is not supported by 'latchkey ${commandPath}'.`);
      deps.exit(1);
    }
  });

  const servicesCommand = program
    .command('services')
    .description('Manage and inspect supported services.');

  servicesCommand
    .command('list')
    .description('List all supported services.')
    .option('--builtin', 'Only list built-in services (exclude registered services)')
    .option(
      '--viable',
      'Only list services that either have stored credentials or can be authenticated via a browser.'
    )
    .action(async (options: { builtin?: boolean; viable?: boolean }) => {
      if (deps.config.gatewayUrl !== null) {
        const result = await forwardToGateway(deps, {
          command: 'services list',
          params: options,
        });
        deps.log(JSON.stringify(result, null, 2));
        return;
      }
      const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
      const result = servicesList(deps.registry, apiCredentialStore, deps.config, options);
      deps.log(JSON.stringify(result, null, 2));
    });

  servicesCommand
    .command('info')
    .description('Show information about a service.')
    .argument('<service_name>', 'Name of the service to get info for')
    .option(
      '--offline',
      'Do not send a request to validate credentials; report them as only "missing" or "unknown".'
    )
    .action(async (serviceName: string, options: { offline?: boolean }) => {
      if (deps.config.gatewayUrl !== null) {
        const info = await forwardToGateway(deps, {
          command: 'services info',
          params: { serviceName, offline: options.offline },
        });
        deps.log(JSON.stringify(info, null, 2));
        return;
      }
      try {
        const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
        const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
        const info = await servicesInfo(
          deps.registry,
          apiCredentialStore,
          deps.config,
          serviceName,
          options.offline ?? false
        );
        deps.log(JSON.stringify(info, null, 2));
      } catch (error) {
        if (error instanceof UnknownServiceError || error instanceof AmbiguousAccountError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        throw error;
      }
    });

  servicesCommand
    .command('register')
    .description('Register a service that is not built in, such as a self-hosted instance.')
    .argument('<service_name>', 'Name for the new service')
    .option(
      '--base-api-url <url>',
      'Base API URL of the service. Required unless the login flow determines it.'
    )
    .option(
      '--service-family <name>',
      'Built-in service to use as a template, if any (e.g. gitlab)'
    )
    .option('--login-url <url>', 'Page the browser opens for `latchkey auth browser`, if any')
    .option(
      '--login-flow <name>',
      `Generic browser login, instead of a service family: ${LOGIN_FLOWS.map((flow) => flow.flowName).join(', ')}`
    )
    .option('--login-flow-params <json>', 'JSON object with the parameters of --login-flow')
    .addHelpText('after', `\n${REGISTRATION_MODES_HELP}\n\n${formatLoginFlowsHelp()}`)
    .action(
      (
        rawServiceName: string,
        options: {
          baseApiUrl?: string;
          serviceFamily?: string;
          loginUrl?: string;
          loginFlow?: string;
          loginFlowParams?: string;
        }
      ) => {
        refuseInGatewayMode(deps, 'services register');
        let serviceName: string;
        try {
          serviceName = canonicalizeServiceName(rawServiceName);
        } catch (error) {
          if (error instanceof InvalidServiceNameError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          throw error;
        }

        let familyService: Service | undefined;
        if (options.serviceFamily !== undefined) {
          familyService = deps.registry.getByName(options.serviceFamily) ?? undefined;
          if (familyService === undefined) {
            deps.errorLog(`Error: Unknown service family: ${options.serviceFamily}`);
            deps.errorLog(
              "Use 'latchkey services list --builtin' to see available service families."
            );
            deps.exit(1);
          }
        }

        if (options.loginFlowParams !== undefined && options.loginFlow === undefined) {
          deps.errorLog('Error: --login-flow-params requires --login-flow.');
          deps.exit(1);
        }

        let chosenLoginFlow: ChosenLoginFlow | undefined;
        if (options.loginFlow !== undefined) {
          if (options.serviceFamily !== undefined) {
            deps.errorLog('Error: --login-flow cannot be combined with --service-family.');
            deps.exit(1);
          }
          if (options.loginUrl === undefined) {
            deps.errorLog('Error: --login-flow requires --login-url.');
            deps.exit(1);
          }
          chosenLoginFlow = resolveLoginFlowOrExit(
            deps,
            options.loginFlow,
            options.loginFlowParams
          );
        } else if (options.loginUrl !== undefined) {
          if (familyService === undefined) {
            deps.errorLog(
              'Error: --login-url requires either a --service-family that supports browser login, or --login-flow.'
            );
            deps.exit(1);
          } else if (familyService.getSession === undefined) {
            deps.errorLog(
              `Error: Service family '${options.serviceFamily!}' does not support browser login, so --login-url is not applicable.`
            );
            deps.exit(1);
          }
        } else if (familyService?.getSession !== undefined) {
          deps.errorLog(
            `Error: Service family '${options.serviceFamily!}' supports browser login, so --login-url is required.`
          );
          deps.exit(1);
        }

        // A flow that determines the base API URL from its parameters fills it
        // in when the flag was left out; the flag still wins when given.
        const baseApiUrl = options.baseApiUrl ?? chosenLoginFlow?.flow.baseApiUrl;
        if (baseApiUrl === undefined) {
          deps.errorLog('Error: --base-api-url is required.');
          deps.exit(1);
        }

        const registeredService = new RegisteredService(
          serviceName,
          baseApiUrl,
          buildRegisteredServiceOptions(familyService, options.loginUrl, chosenLoginFlow?.flow)
        );

        try {
          deps.registry.addService(registeredService);
        } catch (error) {
          if (error instanceof DuplicateServiceNameError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          throw error;
        }

        saveRegisteredService(deps.config.configPath, serviceName, {
          baseApiUrl,
          serviceFamily: options.serviceFamily,
          loginUrl: options.loginUrl,
          loginFlow:
            options.loginFlow === undefined
              ? undefined
              : { name: options.loginFlow, params: chosenLoginFlow?.params },
        });

        deps.log(`Service '${serviceName}' registered.`);
      }
    );

  servicesCommand
    .command('deregister')
    .description('Deregister a previously registered service instance.')
    .argument('<service_name>', 'Name of the registered service to remove')
    .action(async (serviceName: string) => {
      refuseInGatewayMode(deps, 'services deregister');
      const service = deps.registry.getByName(serviceName);
      if (service === null) {
        deps.errorLog(`Error: Unknown service: ${serviceName}`);
        deps.exit(1);
      }

      if (!(service instanceof RegisteredService)) {
        deps.errorLog(
          `Error: Service '${serviceName}' is a built-in service and cannot be deregistered.`
        );
        deps.exit(1);
      }

      const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
      if (
        apiCredentialStore.listAccounts(serviceName).length > 0 ||
        apiCredentialStore.getPreparation(serviceName) !== null
      ) {
        deps.errorLog(
          `Error: Credentials or a preparation still exist for '${serviceName}'. ` +
            `Run 'latchkey auth clear ${serviceName} --all' before deregistering.`
        );
        deps.exit(1);
      }

      deleteRegisteredService(deps.config.configPath, serviceName);

      deps.log(`Service '${serviceName}' deregistered.`);
    });

  servicesCommand
    .command('permission-schemas')
    .description(
      'Generate permission schemas for an MCP service from the read-only marks of its tools.'
    )
    .argument('<service_name>', 'Name of the MCP service')
    .addHelpText(
      'after',
      [
        '',
        "Asks the service's MCP server for its tools, with the stored credentials, and",
        'prints a permissions config that defines four schemas:',
        '',
        '  <service_name>-api        Any request to its endpoint. For use as a rule key.',
        '  <service_name>-session    The MCP session messages.',
        '  <service_name>-read-all   The tools the server marks as read-only.',
        '  <service_name>-write-all  All other tools.',
        '',
        'For services that have no built-in permission schemas. For one that does, the',
        'generated schemas replace the built-in ones of the same name.',
        '',
        "The marks are the server's own (`readOnlyHint`) and are not verified. Nothing",
        'is generated unless the server marks every tool. The schemas cover the tools',
        'listed at the time; a tool added later is refused until they are generated again.',
        '',
        'Example (the file is only replaced when the schemas could be generated):',
        '  $ latchkey services permission-schemas my-mcp > my-mcp.json.new &&',
        '      mv my-mcp.json.new ~/.latchkey/my-mcp.json',
        '',
        '  Then, in ~/.latchkey/permissions.json:',
        '    {"include": ["my-mcp.json"], "rules": [{"my-mcp-api": ["my-mcp-read-all"]}]}',
      ].join('\n')
    )
    .action(async (serviceName: string) => {
      refuseInGatewayMode(deps, 'services permission-schemas');
      try {
        const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
        const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
        const result = await servicesPermissionSchemas(
          deps.registry,
          apiCredentialStore,
          deps.config,
          serviceName,
          getAccount()
        );
        deps.log(JSON.stringify(result, null, 2));
      } catch (error) {
        // The messages of these two already start with "Error:".
        if (
          error instanceof NoCredentialsForServiceError ||
          error instanceof CredentialsExpiredError
        ) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        if (
          error instanceof UnknownServiceError ||
          error instanceof NotAnMcpServiceError ||
          error instanceof AmbiguousAccountError ||
          error instanceof ApiCredentialsUsageError ||
          error instanceof McpToolListError ||
          error instanceof McpToolMarksInsufficientError
        ) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        throw error;
      }
    });

  const authCommand = program.command('auth').description('Manage authentication credentials.');

  authCommand
    .command('clear')
    .description('Clear stored API credentials.')
    .argument('[service_name]', 'Name of the service to clear API credentials for')
    .option('-y, --yes', 'Skip confirmation prompt when clearing all data')
    .option('--all', "Clear all of the service's accounts")
    .action(async (serviceName: string | undefined, options: { yes?: boolean; all?: boolean }) => {
      refuseInGatewayMode(deps, 'auth clear');
      const all = options.all ?? false;
      if (all && serviceName === undefined) {
        deps.errorLog('Error: --all requires a service name.');
        deps.exit(1);
      }
      if (all && getAccount() !== undefined) {
        deps.errorLog('Error: --all cannot be combined with --account.');
        deps.exit(1);
      }
      if (serviceName === undefined) {
        await clearAll(deps, options.yes ?? false);
      } else {
        await clearService(deps, serviceName, getAccount(), all);
      }
    });

  authCommand
    .command('list')
    .description('List all stored credentials and their status.')
    .option(
      '--offline',
      'Do not send a request to validate credentials; report them as only "missing" or "unknown".'
    )
    .action(async (options: { offline?: boolean }) => {
      if (deps.config.gatewayUrl !== null) {
        const entries = await forwardToGateway(deps, {
          command: 'auth list',
          ...(options.offline ? { params: { offline: true } } : {}),
        });
        deps.log(JSON.stringify(entries, null, 2));
        return;
      }
      const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
      const entries = await authList(
        deps.registry,
        apiCredentialStore,
        deps.config,
        options.offline ?? false
      );
      deps.log(JSON.stringify(entries, null, 2));
    });

  authCommand
    .command('set')
    .description('Store credentials for a service in the form of arbitrary curl arguments.')
    .argument('<service_name>', 'Name of the service to store credentials for')
    .addHelpText(
      'after',
      `\nExample:\n  $ latchkey auth set slack -H "Authorization: Bearer xoxb-your-token"`
    )
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (_serviceName: string, _options: unknown, command: { args: string[] }) => {
      refuseInGatewayMode(deps, 'auth set');
      const [serviceName, ...curlArguments] = command.args;
      if (serviceName === undefined) {
        deps.errorLog('Error: Service name is required.');
        deps.exit(1);
      }

      const service = deps.registry.getByName(serviceName);
      if (service === null) {
        deps.errorLog(`Error: Unknown service: ${serviceName}`);
        deps.errorLog("Use 'latchkey services list' to see available services.");
        deps.exit(1);
      }

      if (!curlArguments.some((argument) => argument.startsWith('-'))) {
        deps.errorLog(
          "Error: Arguments don't look like valid curl options (expected at least one switch starting with '-')."
        );
        deps.errorLog(
          `Example: latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`
        );
        deps.exit(1);
      }

      const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);

      const credentials = new RawCurlCredentials(curlArguments);
      try {
        apiCredentialStore.save(serviceName, credentials, getAccount());
      } catch (error) {
        if (error instanceof AmbiguousAccountError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        throw error;
      }
      deps.log('Credentials stored.');
    });

  authCommand
    .command('set-nocurl')
    .description(
      'Store credentials using service-specific arguments (not curl). ' +
        'Useful for services that cannot express their credentials ' +
        'as static curl arguments. Arguments are passed to the service ' +
        'implementation to modify latchkey curl requests on the fly.'
    )
    .argument('<service_name>', 'Name of the service to store credentials for')
    .addHelpText(
      'after',
      `\nExample:\n  $ latchkey auth set-nocurl aws <access-key-id> <secret-access-key>`
    )
    .allowExcessArguments()
    .action(async (_serviceName: string, _options: unknown, command: { args: string[] }) => {
      refuseInGatewayMode(deps, 'auth set-nocurl');
      const [serviceName, ...noCurlArguments] = command.args;
      if (serviceName === undefined) {
        deps.errorLog('Error: Service name is required.');
        deps.exit(1);
      }

      const service = deps.registry.getByName(serviceName);
      if (service === null) {
        deps.errorLog(`Error: Unknown service: ${serviceName}`);
        deps.errorLog("Use 'latchkey services list' to see available services.");
        deps.exit(1);
      }

      const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);

      let credentials: ApiCredentials;
      try {
        credentials = service.getCredentialsNoCurl(noCurlArguments);
      } catch (error) {
        if (error instanceof NoCurlCredentialsNotSupportedError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        throw error;
      }

      try {
        apiCredentialStore.save(serviceName, credentials, getAccount());
      } catch (error) {
        if (error instanceof AmbiguousAccountError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        throw error;
      }
      deps.log('Credentials stored.');
    });

  authCommand
    .command('browser')
    .description('Login to a service via the browser and store the API credentials.')
    .argument('<service_name>', 'Name of the service to login to')
    .option(
      '--strict',
      'Fail the login if the user grants fewer permissions than requested (e.g. leaves some ' +
        'of the Google consent checkboxes unticked), instead of storing the partial credentials. ' +
        'Only services that can tell what was granted enforce this. From the built-in services, ' +
        'only Google supports this option.'
    )
    .option(
      '--system',
      'Log in with the system browser. Only works for services whose ' +
        "'systemBrowserLogin' capability is true in 'latchkey services info'. " +
        'Latchkey cannot tell when the system browser is closed, so an abandoned login ends ' +
        'only when it times out, after 15 minutes. Cannot be combined with ' +
        'LATCHKEY_EPHEMERAL_BROWSER.'
    )
    .option(
      '--scopes <scopes>',
      'Comma-separated list of scopes to request, instead of the generous default set. ' +
        "Only accepts the scopes listed as 'scopes' in the capabilities shown by " +
        "'latchkey services info'; services that list none do not support this option."
    )
    .option(
      '--no-detect-account',
      'Do not let the service decide which account the login is stored under. The login is ' +
        'stored under the account given with --account instead (the default account when ' +
        'there is none), whoever actually signs in in the browser. Makes no difference for ' +
        "services whose 'detectsLoginAccount' capability is false in 'latchkey services info'."
    )
    .option(
      '--with-preparation <json>',
      "Log in with the given preparation (JSON in the format 'latchkey auth prepare' accepts) " +
        'instead of the stored preparation. Applies to this login only: the stored preparation ' +
        'is left as it is.'
    )
    .action(
      async (
        serviceName: string,
        options: {
          strict?: boolean;
          system?: boolean;
          scopes?: string;
          detectAccount: boolean;
          withPreparation?: string;
        }
      ) => {
        const withPreparation = options.withPreparation;
        const detectAccount = options.detectAccount;
        const strict = options.strict === true;
        const systemBrowser = options.system === true;
        const scopes = options.scopes === undefined ? undefined : parseScopeList(options.scopes);
        if (deps.config.gatewayUrl !== null) {
          const result = (await forwardToGateway(deps, {
            command: 'auth browser',
            params: {
              serviceName,
              account: getAccount(),
              strict: strict ? true : undefined,
              systemBrowser: systemBrowser ? true : undefined,
              scopes,
              detectAccount: detectAccount ? undefined : false,
              withPreparation,
            },
          })) as { account?: string } | null;
          deps.log(loginDoneMessage(result?.account));
          return;
        }
        try {
          const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
          const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
          const { account } = await authBrowser(
            deps.registry,
            apiCredentialStore,
            encryptedStorage,
            deps.config,
            serviceName,
            getAccount(),
            { strict, systemBrowser, scopes, detectAccount, withPreparation }
          );
          deps.log(loginDoneMessage(account));
        } catch (error) {
          if (error instanceof CodedError) {
            deps.errorLog(formatCodedErrorAsJson(error));
            deps.exit(1);
          }
          if (error instanceof UnknownServiceError || error instanceof AccountNotFoundError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          if (error instanceof BrowserFlowsNotSupportedError) {
            deps.errorLog(error.message);
            deps.exit(1);
          }
          if (
            error instanceof PreparationRequiredError ||
            error instanceof PrepareNotSupportedError ||
            error instanceof PrepareInputInvalidError
          ) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          if (error instanceof BrowserDisabledError) {
            deps.errorLog(error.message);
            deps.exit(1);
          }
          if (error instanceof GraphicalEnvironmentNotFoundError) {
            deps.errorLog(error.message);
            deps.exit(1);
          }
          if (error instanceof BrowserNotConfiguredError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          if (error instanceof LoginCancelledError) {
            deps.errorLog('Login cancelled.');
            deps.exit(1);
          }
          if (error instanceof LoginFailedError) {
            deps.errorLog(error.message);
            deps.exit(1);
          }
          if (error instanceof BrowserFeaturesUnavailableError) {
            deps.errorLog(error.message);
            deps.exit(1);
          }
          throw error;
        }
      }
    );

  authCommand
    .command('browser-prepare')
    .description('Prepare a service to be used with the browser command.')
    .argument('<service_name>', 'Name of the service to prepare')
    .action(async (serviceName: string) => {
      if (deps.config.gatewayUrl !== null) {
        const result = (await forwardToGateway(deps, {
          command: 'auth browser-prepare',
          params: { serviceName },
        })) as { alreadyPrepared?: boolean } | null;
        if (result !== null && result.alreadyPrepared === true) {
          deps.log('Already prepared.');
        } else {
          deps.log('Done');
        }
        return;
      }
      try {
        const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
        const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
        const result = await authBrowserPrepare(
          deps.registry,
          apiCredentialStore,
          encryptedStorage,
          deps.config,
          serviceName
        );
        if (result.alreadyPrepared) {
          deps.log('Already prepared.');
        } else {
          deps.log('Done');
        }
      } catch (error) {
        if (error instanceof UnknownServiceError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        if (error instanceof BrowserDisabledError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        if (error instanceof GraphicalEnvironmentNotFoundError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        if (error instanceof BrowserNotConfiguredError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        if (error instanceof LoginCancelledError) {
          deps.errorLog('Preparation cancelled.');
          deps.exit(1);
        }
        if (error instanceof LoginFailedError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        if (error instanceof BrowserFeaturesUnavailableError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        throw error;
      }
    });

  authCommand
    .command('prepare')
    .description(
      "Register a service's client details (e.g. an OAuth client id/secret) from a JSON payload, for use during login."
    )
    .argument('<service_name>', 'Name of the service to prepare')
    .argument(
      '<json>',
      'Service-specific registration JSON, e.g. \'{"clientId":"...","clientSecret":"..."}\''
    )
    .addHelpText(
      'after',
      `\nExample:\n  $ latchkey auth prepare google-gmail '{"clientId":"<id>","clientSecret":"<secret>"}'`
    )
    .action(async (serviceName: string, json: string) => {
      if (deps.config.gatewayUrl !== null) {
        await forwardToGateway(deps, {
          command: 'auth prepare',
          params: { serviceName, json },
        });
        deps.log(`Done`);
        return;
      }
      try {
        const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
        const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);
        prepareService(deps.registry, apiCredentialStore, serviceName, json);
        deps.log(`Done`);
      } catch (error) {
        if (
          error instanceof UnknownServiceError ||
          error instanceof PrepareNotSupportedError ||
          error instanceof PrepareInputInvalidError
        ) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        throw error;
      }
    });

  authCommand
    .command('import-chrome')
    .description(
      'Import cookies, and the localStorage of the login pages of known services, from your ' +
        "default Google Chrome profile into Latchkey's browser state, so that browser logins " +
        'can reuse your existing sessions.'
    )
    .action(async () => {
      refuseInGatewayMode(deps, 'auth import-chrome');
      if (deps.config.browserDisabled) {
        deps.errorLog(new BrowserDisabledError().message);
        deps.exit(1);
      }
      try {
        const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
        const { importedCookieCount, importedLocalStorageOrigins } = await importChromeBrowserState(
          encryptedStorage,
          deps.config.browserStatePath,
          collectLoginOrigins(deps.registry.services)
        );
        deps.log(
          `Imported ${String(importedCookieCount)} cookie(s) and the localStorage of ` +
            `${String(importedLocalStorageOrigins.length)} origin(s) into ${deps.config.browserStatePath}.`
        );
        for (const origin of importedLocalStorageOrigins) {
          deps.log(`  ${origin}`);
        }
      } catch (error) {
        if (error instanceof CodedError) {
          deps.errorLog(formatCodedErrorAsJson(error));
          deps.exit(1);
        }
        if (
          error instanceof ChromeNotFoundError ||
          error instanceof ChromeProfileNotFoundError ||
          error instanceof ChromeProfileTooLargeError ||
          error instanceof InvalidBrowserStateError ||
          error instanceof EncryptedStorageError
        ) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        if (error instanceof BrowserFeaturesUnavailableError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        throw error;
      }
    });

  program
    .command('curl')
    .description('Run curl with API credential injection.')
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (_options: unknown, command: { args: string[] }) => {
      const curlArguments = command.args;
      const dryRun = isDryRun();

      if (deps.config.gatewayUrl !== null) {
        let targetUrl: string | null;
        try {
          targetUrl = extractUrlFromCurlArguments(curlArguments);
        } catch (error) {
          if (error instanceof CurlParseError) {
            if (error.message) {
              deps.errorLog(`${ErrorMessages.couldNotExtractUrlBrief} ${error.message}`);
            } else {
              deps.errorLog(`${ErrorMessages.couldNotExtractUrl} ${error.message}`);
            }
            deps.exit(1);
          }
          throw error;
        }
        if (targetUrl === null) {
          deps.errorLog(ErrorMessages.couldNotExtractUrl);
          deps.exit(1);
        }
        // In gateway mode the credentials are injected by the remote gateway,
        // so only it can tell which service (if any) would provide them. The
        // dry run is asked over the RPC endpoint rather than the proxy, so a
        // gateway that does not know the command rejects it instead of
        // sending the request for real.
        if (dryRun) {
          let dryRunRequest: LatchkeyRequest;
          try {
            dryRunRequest = await buildCurlDryRunRequest(curlArguments, getAccount());
          } catch (error) {
            if (error instanceof CurlDryRunBodyUnavailableError) {
              deps.errorLog(`Error: ${error.message}`);
              deps.exit(1);
            }
            throw error;
          }
          try {
            const report = await callLatchkeyEndpoint(
              deps.config.gatewayUrl,
              dryRunRequest,
              deps.config.gatewayPassword,
              deps.config.gatewayPermissionsOverride
            );
            deps.log(JSON.stringify(report, null, 2));
            deps.exit(0);
          } catch (error) {
            if (error instanceof GatewayRequestError) {
              deps.errorLog(`Error: ${error.message}`);
              deps.exit(error.statusCode === 403 ? PERMISSION_DENIED_EXIT_CODE : 1);
            }
            throw error;
          }
        }
        let rewritten: readonly string[];
        try {
          rewritten = rewriteCurlArgumentsForGateway(
            curlArguments,
            targetUrl,
            deps.config.gatewayUrl,
            deps.config.gatewayPassword,
            deps.config.gatewayPermissionsOverride,
            getAccount() ?? null
          );
        } catch (error) {
          if (error instanceof GatewayCurlRewriteError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          throw error;
        }
        const result = deps.runCurl(rewritten);
        deps.exit(result.returncode);
      }

      const encryptedStorage = await createEncryptedStorageFromConfig(deps.config);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);

      let preparation: CurlInvocationPreparation;
      try {
        preparation = await prepareCurlInvocation(curlArguments, apiCredentialStore, {
          registry: deps.registry,
          checkPermission: deps.checkPermission,
          permissionsConfigPath: deps.config.permissionsConfigPath,
          permissionsDoNotUseBuiltinSchemas: deps.config.permissionsDoNotUseBuiltinSchemas,
          passthroughUnknown: deps.config.passthroughUnknown,
          credentialsRefreshDisabled: deps.config.credentialsRefreshDisabled,
          diagnosticHeaders: deps.config.diagnosticHeaders,
          account: getAccount(),
        });
      } catch (error) {
        if (error instanceof RequestNotPermittedError) {
          deps.errorLog(error.message);
          deps.exit(PERMISSION_DENIED_EXIT_CODE);
        }
        if (error instanceof PermissionCheckError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(PERMISSION_DENIED_EXIT_CODE);
        }
        if (
          error instanceof UrlExtractionFailedError ||
          error instanceof NoServiceForUrlError ||
          error instanceof NoCredentialsForServiceError ||
          error instanceof CredentialsExpiredError ||
          error instanceof AmbiguousAccountError ||
          error instanceof ApiCredentialsUsageError
        ) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        throw error;
      }

      if (dryRun) {
        deps.log(JSON.stringify(buildCurlDryRunReport(preparation), null, 2));
        deps.exit(0);
      }

      const result = deps.runCurl(preparation.curlArguments);
      deps.exit(result.returncode);
    });

  const gatewayCommand = program
    .command('gateway')
    .description('Start a local HTTP gateway that proxies requests with credential injection.')
    .option(
      '--port <number>',
      `Port to listen on (default: ${deps.config.gatewayListenPort.toString()}, configurable via config.json key 'gatewayListenPort')`
    )
    .option(
      '--host <address>',
      `Address to bind to (default: ${deps.config.gatewayListenHost}, configurable via config.json key 'gatewayListenHost')`
    )
    .option(
      '--max-body-size <bytes>',
      'Maximum request body size in bytes',
      String(DEFAULT_GATEWAY_MAX_BODY_SIZE)
    )
    .action(async (options: { port?: string; host?: string; maxBodySize: string }) => {
      refuseInGatewayMode(deps, 'gateway');
      const portString = options.port ?? deps.config.gatewayListenPort.toString();
      const port = parseInt(portString, 10);
      if (isNaN(port) || port < 0 || port > 65535) {
        deps.errorLog(`Error: Invalid port number: ${portString}`);
        deps.exit(1);
      }

      const maxBodySize = parseInt(options.maxBodySize, 10);
      if (isNaN(maxBodySize) || maxBodySize <= 0) {
        deps.errorLog(`Error: Invalid max body size: ${options.maxBodySize}`);
        deps.exit(1);
      }

      const encryptionKey = await resolveEncryptionKeyFromConfig(deps.config);
      const encryptedStorage = new EncryptedStorage(encryptionKey);
      const apiCredentialStore = createApiCredentialStore(deps, encryptedStorage);

      const gateway = await startGateway(deps, apiCredentialStore, encryptedStorage, {
        port,
        host: options.host ?? deps.config.gatewayListenHost,
        maxBodySize,
        password: deps.config.gatewayListenPassword,
        permissionsOverrideSigningKey: derivePermissionsOverrideSigningKey(encryptionKey),
      });

      const shutdown = async () => {
        await gateway.close();
        deps.exit(0);
      };

      process.on('SIGINT', () => void shutdown());
      process.on('SIGTERM', () => void shutdown());
    });

  gatewayCommand
    .command('create-jwt')
    .description(
      'Create a permissions-override JWT for the X-Latchkey-Gateway-Permissions-Override header. ' +
        'When the gateway receives a valid JWT, it uses the referenced permissions.json ' +
        'instead of the default one for that single request.'
    )
    .argument('<permissions_config_path>', 'Absolute path to a permissions.json file')
    .argument(
      '[additional_claims]',
      'Optional JSON object whose fields are merged into the JWT payload alongside the default ' +
        'claims. Must be a JSON-encoded object whose keys do not collide with the claims this ' +
        'command adds itself.'
    )
    .option(
      '--no-validate',
      'Skip checking that the path exists; only validate that it is absolute'
    )
    .action(
      async (
        permissionsConfigPath: string,
        additionalClaimsJson: string | undefined,
        options: { validate: boolean }
      ) => {
        refuseInGatewayMode(deps, 'gateway create-jwt');
        if (options.validate) {
          if (!existsSync(permissionsConfigPath)) {
            deps.errorLog(`Error: File does not exist: ${permissionsConfigPath}`);
            deps.errorLog('Pass --no-validate to skip this check.');
            deps.exit(1);
          }
        }
        let additionalClaims: Record<string, unknown> = {};
        if (additionalClaimsJson !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(additionalClaimsJson);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            deps.errorLog(`Error: Additional claims must be valid JSON: ${detail}`);
            deps.exit(1);
          }
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            deps.errorLog('Error: Additional claims must be a JSON object.');
            deps.exit(1);
          }
          additionalClaims = parsed as Record<string, unknown>;
        }
        const encryptionKey = await resolveEncryptionKeyFromConfig(deps.config);
        try {
          const jwt = createPermissionsOverrideJwt(
            permissionsConfigPath,
            derivePermissionsOverrideSigningKey(encryptionKey),
            additionalClaims
          );
          deps.log(jwt);
        } catch (error) {
          if (error instanceof InvalidPermissionsOverrideError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          throw error;
        }
      }
    );

  authCommand
    .command('re-encrypt')
    .description(
      'Re-encrypt stored credentials with a new key and write them into a ' +
        'destination directory, using the same filename Latchkey itself expects. ' +
        'An existing credential store in the destination directory is kept and ' +
        'the re-encrypted services are added into it, overwriting services with ' +
        'the same name (or, with --account, only the credentials of that account). ' +
        'The new key is read from stdin so that it does not appear in the process ' +
        'arguments or shell history. When stdin is empty, the existing encryption ' +
        'key is reused.'
    )
    .argument(
      '<destination_directory>',
      'Directory to write the re-encrypted credential store into'
    )
    .option(
      '--services <services...>',
      'Only include these services in the new encrypted store (default: all stored services)'
    )
    .option(
      '--browser-state',
      'Also re-encrypt the browser state file into the destination directory'
    )
    .addHelpText(
      'after',
      `\nExamples:\n  $ openssl rand -base64 32 | latchkey auth re-encrypt ~/latchkey-export` +
        `\n  $ echo "" | latchkey auth re-encrypt ~/latchkey-export --services gitlab slack` +
        `\n  $ echo "" | latchkey auth re-encrypt ~/latchkey-export --browser-state` +
        `\n  $ echo "" | latchkey auth re-encrypt ~/latchkey-export --account me@example.com`
    )
    .action(
      async (
        destinationDirectory: string,
        options: { services?: string[]; browserState?: boolean }
      ) => {
        refuseInGatewayMode(deps, 'auth re-encrypt');

        // When an account is given, only its credentials are exported; the
        // preparations of the selected services are carried over regardless,
        // since they are not account-specific.
        const account = getAccount();

        if (existsSync(destinationDirectory) && !statSync(destinationDirectory).isDirectory()) {
          deps.errorLog(`Error: Destination is not a directory: ${destinationDirectory}`);
          deps.exit(1);
        }

        const destination = join(destinationDirectory, basename(deps.config.credentialStorePath));

        const sourceKey = await resolveEncryptionKeyFromConfig(deps.config);

        // An empty stdin means "reuse the existing encryption key".
        const stdinKey = (await deps.readStdin()).trim();
        const destinationKey = stdinKey === '' ? sourceKey : stdinKey;
        // Validate the key up front using the encryption routine itself, rather
        // than duplicating its key-format checks.
        try {
          encrypt('', destinationKey);
        } catch (error) {
          if (error instanceof EncryptionError) {
            deps.errorLog(`Error: ${error.message}. Generate a key with: openssl rand -base64 32`);
            deps.exit(1);
          }
          throw error;
        }

        const sourceStorage = new EncryptedStorage(sourceKey);
        const sourceStore = createApiCredentialStore(deps, sourceStorage);

        let allCredentials: ReadonlyMap<string, ReadonlyMap<string, ApiCredentials>>;
        let preparedServiceNames: readonly string[];
        try {
          allCredentials = sourceStore.getAll();
          preparedServiceNames = sourceStore.listPreparedServiceNames();
        } catch (error) {
          if (error instanceof ApiCredentialStoreError || error instanceof EncryptedStorageError) {
            deps.errorLog(`Error: ${error.message}`);
            deps.exit(1);
          }
          throw error;
        }

        const sourceBrowserStatePath = deps.config.browserStatePath;
        let browserState: string | null = null;
        if (options.browserState === true) {
          try {
            browserState = sourceStorage.readFile(sourceBrowserStatePath);
          } catch (error) {
            if (error instanceof EncryptedStorageError) {
              deps.errorLog(`Error: ${error.message}`);
              deps.exit(1);
            }
            throw error;
          }
          if (browserState === null) {
            deps.errorLog(`Error: No browser state found at ${sourceBrowserStatePath}.`);
            deps.exit(1);
          }
        }

        // A service can have only a preparation and no credentials yet, so both
        // sections of the store contribute to what can be re-encrypted.
        const storedServiceNames = new Set([...allCredentials.keys(), ...preparedServiceNames]);

        let selectedServiceNames: string[];
        if (options.services !== undefined) {
          const missing = options.services.filter((name) => !storedServiceNames.has(name));
          if (missing.length > 0) {
            deps.errorLog(`Error: No stored credentials or preparation for: ${missing.join(', ')}`);
            deps.exit(1);
          }
          selectedServiceNames = options.services;
        } else {
          selectedServiceNames = [...storedServiceNames];
        }

        if (
          account !== undefined &&
          !selectedServiceNames.some((name) => allCredentials.get(name)?.has(account) === true)
        ) {
          deps.errorLog(`Error: No stored credentials for account: ${account}`);
          deps.exit(1);
        }

        if (selectedServiceNames.length === 0 && browserState === null) {
          deps.errorLog('Error: No stored credentials found to re-encrypt.');
          deps.exit(1);
        }

        const destinationStorage = new EncryptedStorage(destinationKey);
        const destinationStore = new ApiCredentialStore(
          destination,
          destinationStorage,
          deps.apiCredentialsTypes
        );
        // Reading the destination store validates that it can be decrypted with
        // the destination key before anything is written into it.
        if (existsSync(destination)) {
          // An existing store in an older data format would be migrated (and
          // thereby mangled) by the next Latchkey run, so refuse to add to it.
          let destinationVersion: number;
          try {
            destinationVersion = readDataFormatVersionOfDirectory(destinationDirectory);
          } catch (error) {
            if (error instanceof MigrationError) {
              deps.errorLog(`Error: ${error.message}`);
              deps.exit(1);
            }
            throw error;
          }
          if (destinationVersion !== LATEST_VERSION) {
            deps.errorLog(
              `Error: The existing credential store at ${destination} is in data format ` +
                `version ${String(destinationVersion)}, but ${String(LATEST_VERSION)} is required.`
            );
            deps.errorLog(
              'Point Latchkey at that directory to migrate it first, or choose an empty destination.'
            );
            deps.exit(1);
          }

          try {
            destinationStore.getAll();
          } catch (error) {
            if (
              error instanceof ApiCredentialStoreError ||
              error instanceof EncryptedStorageError
            ) {
              deps.errorLog(
                `Error: Cannot read the existing credential store at ${destination}: ${error.message}`
              );
              deps.errorLog('It must be readable with the new key to be added to.');
              deps.exit(1);
            }
            throw error;
          }
        }

        for (const serviceName of selectedServiceNames) {
          // Without an account filter the whole service is replaced. With one,
          // only the exported account is overwritten (by saving it below), so
          // that accounts the source does not have stay untouched.
          if (account === undefined) {
            destinationStore.deleteAll(serviceName);
          }
          const accountMap = allCredentials.get(serviceName);
          if (accountMap !== undefined) {
            for (const [storedAccount, credentials] of accountMap) {
              if (account !== undefined && storedAccount !== account) {
                continue;
              }
              destinationStore.save(serviceName, credentials, storedAccount);
            }
          }
          const preparation = sourceStore.getPreparation(serviceName);
          if (preparation !== null) {
            destinationStore.savePreparation(serviceName, preparation);
          }
        }

        if (selectedServiceNames.length > 0) {
          deps.log(
            `Re-encrypted ${String(selectedServiceNames.length)} service(s) to ${destination}.`
          );
        }

        if (browserState !== null) {
          const browserStateDestination = join(
            destinationDirectory,
            basename(sourceBrowserStatePath)
          );
          destinationStorage.writeFile(browserStateDestination, browserState);
          deps.log(`Re-encrypted browser state to ${browserStateDestination}.`);
        }

        // Stamp the data format version so that Latchkey does not mistake the
        // exported directory for one in the oldest format and "migrate" it.
        writeDataFormatVersionOfDirectory(destinationDirectory, LATEST_VERSION);
      }
    );

  program
    .command('skill-md')
    .description('Print the SKILL.md file for AI agent integration.')
    .action(async () => {
      deps.log(await getSkillMdContent());
    });

  program
    .command('ensure-browser')
    .description('Ensure a Chrome/Chromium browser is available for Latchkey to use.')
    .option(
      '--source <sources>',
      `Comma-separated list of sources to try in order: ${BROWSER_SOURCES.join(', ')}`,
      DEFAULT_BROWSER_SOURCES.join(',')
    )
    .action(async (options: { source: string }) => {
      refuseInGatewayMode(deps, 'ensure-browser');
      const configPath = deps.config.configPath;

      // Parse and validate sources
      const sourceList = options.source.split(',').map((s) => s.trim());
      const invalidSources = sourceList.filter(
        (s) => !BROWSER_SOURCES.includes(s as BrowserSource)
      );
      if (invalidSources.length > 0) {
        deps.errorLog(`Error: Invalid source(s): ${invalidSources.join(', ')}`);
        deps.errorLog(`Valid sources: ${BROWSER_SOURCES.join(', ')}`);
        deps.exit(1);
      }
      const sources = sourceList as BrowserSource[];

      // In the standalone binary, playwright is not available at runtime.
      // Refuse `ensure-browser` up front rather than silently succeeding via
      // a stale `existing-config` source that points to a browser we could
      // never actually launch anyway.
      try {
        await loadPlaywright();
      } catch (error) {
        if (error instanceof BrowserFeaturesUnavailableError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        throw error;
      }

      deps.log(`Discovering browser using sources: ${sources.join(', ')}`);

      try {
        const { config, source } = await ensureBrowser(configPath, sources);
        deps.log('');
        deps.log('Browser configured successfully:');
        deps.log(`  Path: ${config.executablePath}`);
        deps.log(`  Found via: ${source}`);
        if (source !== 'existing-config') {
          deps.log(`  Config saved to: ${configPath}`);
        }
      } catch (error) {
        if (error instanceof BrowserNotFoundError) {
          deps.errorLog(`Error: ${error.message}`);
          deps.exit(1);
        }
        if (error instanceof BrowserFeaturesUnavailableError) {
          deps.errorLog(error.message);
          deps.exit(1);
        }
        throw error;
      }
    });
}
