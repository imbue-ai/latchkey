/**
 * Shared operation functions used by both the CLI and the HTTP endpoint.
 *
 * These functions contain the core business logic for most latchkey commands.
 * They accept explicit dependencies, return data, and throw dedicated errors
 * rather than writing to stdout or calling process.exit.
 */

import { DEFAULT_ACCOUNT, formatAccount } from './apiCredentials/account.js';
import { ApiCredentialStatus, type ApiCredentials } from './apiCredentials/base.js';
import type { ApiCredentialStore } from './apiCredentials/store.js';
import { getCredentialStatus, maybeRefreshCredentials } from './apiCredentials/utils.js';
import type { Config } from './config.js';
import { CredentialsExpiredError, NoCredentialsForServiceError } from './curlInjection.js';
import { loadBrowserConfig } from './configDataStore.js';
import type { EncryptedStorage } from './encryptedStorage.js';
import { CodedError, ErrorCodes } from './errorMessages.js';
import { buildMcpPermissionSchemas } from './permissions.js';
import {
  BrowserDisabledError,
  BrowserFlowsNotSupportedError,
  type BrowserLaunchOptions,
  GraphicalEnvironmentNotFoundError,
  hasGraphicalEnvironment,
} from './playwrightUtils.js';
import type { ServiceRegistry } from './serviceRegistry.js';
import {
  isBrowserClosedError,
  LoginCancelledError,
  type LoginOptions,
  LoginScopesNotSupportedError,
  PrepareInputInvalidError,
  PrepareNotSupportedError,
  type ServiceSession,
  SystemBrowserLoginNotSupportedError,
} from './services/core/base.js';
import { fetchMcpTools } from './services/core/mcpTools.js';
import { RegisteredService } from './services/core/registered.js';
import type { Service } from './services/index.js';

// Error classes

export { LoginScopesNotSupportedError, SystemBrowserLoginNotSupportedError };

export class UnknownServiceError extends Error {
  constructor(serviceName: string) {
    super(
      `Unknown service: ${serviceName}. Use 'latchkey services list' to see available services.`
    );
    this.name = 'UnknownServiceError';
  }
}

export class NotAnMcpServiceError extends Error {
  constructor(serviceName: string) {
    super(
      `Service '${serviceName}' is not an MCP server, so no permission schemas can be generated for it.`
    );
    this.name = 'NotAnMcpServiceError';
  }
}

export class BrowserNotConfiguredError extends Error {
  constructor() {
    super("No browser configured. Run 'latchkey ensure-browser' first.");
    this.name = 'BrowserNotConfiguredError';
  }
}

/**
 * Thrown when `auth browser --system` runs with the ephemeral browser setting
 * on. Ephemeral means "start from a clean browser state", which Latchkey can
 * only arrange in the browser it controls; silently logging in with whatever
 * state the system browser holds would be the opposite of what was asked.
 */
export class SystemBrowserCannotBeEphemeralError extends CodedError {
  constructor() {
    super(
      ErrorCodes.systemBrowserCannotBeEphemeral,
      'The system browser cannot be ephemeral: LATCHKEY_EPHEMERAL_BROWSER (or browserEphemeral ' +
        'in the settings) is set, but --system logs in through your own browser, whose state ' +
        'Latchkey does not control. Unset it, or log in without --system.'
    );
    this.name = 'SystemBrowserCannotBeEphemeralError';
  }
}

export class InvalidLoginScopesError extends CodedError {
  constructor(
    serviceName: string,
    unknownScopes: readonly string[],
    availableScopes: readonly string[]
  ) {
    const problem =
      unknownScopes.length === 0
        ? 'No scopes were given.'
        : `Unknown scopes for service '${serviceName}': ${unknownScopes.join(', ')}.`;
    super(
      ErrorCodes.invalidLoginScopes,
      `${problem} Available scopes: ${availableScopes.join(', ')}.`
    );
    this.name = 'InvalidLoginScopesError';
  }
}

export class PreparationRequiredError extends Error {
  constructor(serviceName: string) {
    super(
      `Service ${serviceName} requires preparation first. ` +
        `Run 'latchkey auth browser-prepare ${serviceName}' before logging in, ` +
        `or pass --account to reuse the client stored with an existing account's credentials.`
    );
    this.name = 'PreparationRequiredError';
  }
}

/**
 * Explain a rejected `--account` on `auth browser`: what the service actually
 * has, what the option does here, and what to run instead. A service with
 * nothing stored yet needs a different closing suggestion from one where the
 * user simply named the wrong account.
 */
function buildAccountNotFoundMessage(
  serviceName: string,
  account: string,
  storedAccounts: readonly string[]
): string {
  const stored =
    storedAccounts.length === 0
      ? `No accounts are stored for '${serviceName}' yet.`
      : `Stored accounts: ${storedAccounts.map(formatAccount).join(', ')}.`;
  const suggestion =
    storedAccounts.length === 0
      ? `run 'latchkey auth browser ${serviceName}' without --account to log in. `
      : `run 'latchkey auth browser ${serviceName}' without ` +
        '--account and sign in as that account. ';
  return (
    `Service '${serviceName}' has no credentials stored for account '${account}'. ` +
    `${stored} ` +
    'If you intend to log in to a new account rather than finalizing or refreshing an existing one, ' +
    suggestion +
    `'${serviceName}' works out which account a browser login belongs to on its own.`
  );
}

/**
 * Thrown when `auth browser` is pointed at an account that has no stored
 * credentials to take an OAuth client from.
 *
 * The message spells out what `--account` does here, because the short version
 * ("no credentials stored for account X") read to users and agents as an
 * instruction to go and create that account — which is the one thing that
 * cannot help, since a service that detects the login account assigns it after
 * the login rather than being told one up front.
 */
export class AccountNotFoundError extends Error {
  constructor(serviceName: string, account: string, storedAccounts: readonly string[]) {
    super(buildAccountNotFoundMessage(serviceName, account, storedAccounts));
    this.name = 'AccountNotFoundError';
  }
}

// Helpers

function lookupService(registry: ServiceRegistry, serviceName: string): Service {
  const service = registry.getByName(serviceName);
  if (service === null) {
    throw new UnknownServiceError(serviceName);
  }
  return service;
}

function getBrowserLaunchOptions(
  config: Config,
  loginOptions: LoginOptions = {}
): BrowserLaunchOptions {
  if (config.browserDisabled) {
    throw new BrowserDisabledError();
  }
  if (!hasGraphicalEnvironment()) {
    throw new GraphicalEnvironmentNotFoundError();
  }
  // The system browser is whatever the OS opens URLs with: nothing to
  // configure, and no browser state of Latchkey's to load or persist — which
  // also means it cannot be made ephemeral.
  if (loginOptions.systemBrowser === true) {
    if (config.browserEphemeral) {
      throw new SystemBrowserCannotBeEphemeralError();
    }
    return {};
  }
  const browserConfig = loadBrowserConfig(config.configPath);
  if (!browserConfig) {
    throw new BrowserNotConfiguredError();
  }
  // In ephemeral mode we omit the state path entirely, so browser flows neither
  // load previously stored state nor persist their state anywhere.
  return {
    browserStatePath: config.browserEphemeral ? undefined : config.browserStatePath,
    executablePath: browserConfig.executablePath,
  };
}

// Operations

export function servicesList(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  config: Config,
  options: { builtin?: boolean; viable?: boolean }
): readonly string[] {
  let services = [...registry.services];

  if (options.builtin === true) {
    services = services.filter((service) => !(service instanceof RegisteredService));
  }

  if (options.viable === true) {
    const allCredentials = apiCredentialStore.getAll();
    services = services.filter((service) => {
      if (allCredentials.has(service.name)) {
        return true;
      }
      const supportsBrowser =
        service.getSession !== undefined && !config.browserDisabled && hasGraphicalEnvironment();
      return supportsBrowser;
    });
  }

  return services.map((service) => service.name).sort();
}

/**
 * Status of a single stored credential, keyed by account in the various
 * listings. Shared between `auth list` and `services info`.
 */
export interface CredentialStatusEntry {
  readonly credentialType: string;
  readonly credentialStatus: ApiCredentialStatus;
  /**
   * The ISO 8601 timestamp after which the credentials stop working for good,
   * when known. Credentials that latchkey refreshes by itself do not report
   * one, since they are renewed before their expiry matters.
   */
  readonly validUntil?: string;
  /**
   * The permission scopes the credentials carry, when known: browser logins
   * that ask for scopes record them, credentials set by hand have none.
   */
  readonly scopes?: readonly string[];
}

/**
 * A service's stored credentials keyed by account. The default account is
 * keyed by the empty string.
 */
export type AccountCredentialStatuses = Record<string, CredentialStatusEntry>;

/** Scope lists are shown sorted, so that they are easy to scan and compare. */
function sortScopes(scopes: readonly string[]): readonly string[] {
  return [...scopes].sort();
}

async function computeAccountStatuses(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  config: Config,
  serviceName: string,
  accountMap: ReadonlyMap<string, ApiCredentials> | undefined,
  offline: boolean
): Promise<AccountCredentialStatuses> {
  const service = registry.getByName(serviceName);
  const entries = await Promise.all(
    Array.from(accountMap ?? [], async ([account, credentials]) => {
      const credentialStatus =
        service !== null
          ? await getCredentialStatus(
              service,
              credentials,
              apiCredentialStore,
              config.credentialsRefreshDisabled,
              offline,
              account
            )
          : ApiCredentialStatus.Valid;
      const validUntil = credentials.validUntil;
      const scopes = credentials.scopes;
      return [
        account,
        {
          credentialType: credentials.objectType,
          credentialStatus,
          ...(validUntil === undefined ? {} : { validUntil }),
          ...(scopes === undefined ? {} : { scopes: sortScopes(scopes) }),
        },
      ] as const;
    })
  );
  return Object.fromEntries(entries);
}

/**
 * Render one entry of a service's `baseApiUrls` for display.
 *
 * A service may match by literal prefix or by pattern, and a `RegExp` has no
 * useful JSON form — it serializes as `{}`, which told a reader nothing about
 * which hosts the service covers. Patterns are rendered in `/.../` literal
 * form so they stay distinguishable from a plain prefix.
 */
function formatBaseApiUrl(baseApiUrl: string | RegExp): string {
  return typeof baseApiUrl === 'string' ? baseApiUrl : String(baseApiUrl);
}

/** Per-service traits that callers may need to adapt to. */
export interface ServiceCapabilities {
  /**
   * Whether a browser login can tell which account the fresh credentials
   * belong to. When false, the user names the account with `--account`.
   */
  readonly detectsLoginAccount: boolean;
  /**
   * Whether `auth browser --system` works for this service: its browser login
   * is a plain OAuth redirect that can run in the system browser instead of
   * the browser Latchkey controls. False when there is no browser login at all.
   */
  readonly systemBrowserLogin: boolean;
  /**
   * The scopes `auth browser --scopes` accepts: the ones a login asks for by
   * default, plus any the service offers besides (e.g. read-only variants).
   * Empty when the service's browser login has no choice of scopes to offer,
   * or when there is no browser login at all.
   */
  readonly scopes: readonly string[];
}

export interface ServicesInfoResult {
  readonly type: 'built-in' | 'user-registered';
  readonly baseApiUrls: readonly string[];
  readonly authOptions: readonly string[];
  readonly capabilities: ServiceCapabilities;
  readonly credentials: AccountCredentialStatuses;
  readonly setCredentialsExample: string;
  readonly developerNotes: string;
}

// A service that implements getAccount detects who a browser login signed in
// as, and that is where the credentials go. A service that does not has no
// identity to report, so the user names the account with --account — which is
// what lets such a service hold more than one set of credentials.
function detectsLoginAccount(service: Service): boolean {
  return service.getAccount !== undefined;
}

// The session, not the service, knows how its login drives the browser: a
// registered service's session comes from whichever login flow it was
// registered with. Creating one is cheap, so the capability is read off a
// fresh session. A session that only sometimes supports the system browser
// counts as not supporting it: a caller could not rely on it.
function supportsSystemBrowserLogin(service: Service, appNamePrefix: string): boolean {
  return service.getSession?.(appNamePrefix).supportsSystemBrowser === true;
}

function buildCapabilities(service: Service, config: Config): ServiceCapabilities {
  const session = service.getSession?.(config.appNamePrefix);
  return {
    detectsLoginAccount: detectsLoginAccount(service),
    systemBrowserLogin: supportsSystemBrowserLogin(service, config.appNamePrefix),
    scopes: session === undefined ? [] : sortScopes(listAvailableLoginScopes(session) ?? []),
  };
}

/** Everything `--scopes` may name, or undefined when the login offers no choice. */
function listAvailableLoginScopes(session: ServiceSession): readonly string[] | undefined {
  if (session.defaultScopes === undefined) {
    return undefined;
  }
  return [...session.defaultScopes, ...(session.additionalScopes ?? [])];
}

function validateLoginScopes(
  serviceName: string,
  session: ServiceSession,
  requestedScopes: readonly string[]
): void {
  const availableScopes = listAvailableLoginScopes(session);
  if (availableScopes === undefined) {
    throw new LoginScopesNotSupportedError(serviceName);
  }
  const unknownScopes = requestedScopes.filter((scope) => !availableScopes.includes(scope));
  if (requestedScopes.length === 0 || unknownScopes.length > 0) {
    throw new InvalidLoginScopesError(serviceName, unknownScopes, availableScopes);
  }
}

export async function servicesInfo(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  config: Config,
  serviceName: string,
  offline = false
): Promise<ServicesInfoResult> {
  const service = lookupService(registry, serviceName);

  const supportsBrowser = service.getSession !== undefined && !config.browserDisabled;
  const authOptions = supportsBrowser ? ['browser', 'set'] : ['set'];

  const accountMap = apiCredentialStore.getAll().get(serviceName);
  const credentials = await computeAccountStatuses(
    registry,
    apiCredentialStore,
    config,
    serviceName,
    accountMap,
    offline
  );

  const serviceType = service instanceof RegisteredService ? 'user-registered' : 'built-in';

  return {
    type: serviceType,
    baseApiUrls: service.baseApiUrls.map(formatBaseApiUrl),
    authOptions,
    capabilities: buildCapabilities(service, config),
    credentials,
    setCredentialsExample: service.setCredentialsExample(serviceName),
    developerNotes: service.info,
  };
}

/** A permissions config holding the generated schemas, ready to be included by another one. */
export interface ServicesPermissionSchemasResult {
  readonly schemas: Record<string, object>;
}

/**
 * Generate permission schemas for an MCP service from the tools its server
 * lists, using the stored credentials of the given account.
 */
export async function servicesPermissionSchemas(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  config: Config,
  serviceName: string,
  account?: string
): Promise<ServicesPermissionSchemasResult> {
  const service = lookupService(registry, serviceName);
  const mcpEndpoint = service.mcpEndpoint;
  if (mcpEndpoint === undefined) {
    throw new NotAnMcpServiceError(serviceName);
  }
  const storedCredentials = apiCredentialStore.get(serviceName, account);
  if (storedCredentials === null) {
    throw new NoCredentialsForServiceError(serviceName, account);
  }
  const apiCredentials = await maybeRefreshCredentials(
    service,
    storedCredentials,
    apiCredentialStore,
    config.credentialsRefreshDisabled,
    account
  );
  if (apiCredentials.isExpired() === true) {
    throw new CredentialsExpiredError(serviceName, account);
  }
  const tools = await fetchMcpTools(
    service.adjustCredentials?.(apiCredentials, mcpEndpoint) ?? apiCredentials,
    mcpEndpoint
  );
  return { schemas: buildMcpPermissionSchemas(serviceName, mcpEndpoint, tools) };
}

export async function authList(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  config: Config,
  offline = false
): Promise<Record<string, AccountCredentialStatuses>> {
  const allCredentials = apiCredentialStore.getAll();

  const entries = await Promise.all(
    Array.from(allCredentials)
      .filter(([serviceName]) => registry.getByName(serviceName) !== null)
      .map(async ([serviceName, accountMap]) => {
        const statuses = await computeAccountStatuses(
          registry,
          apiCredentialStore,
          config,
          serviceName,
          accountMap,
          offline
        );
        return [serviceName, statuses] as const;
      })
  );

  return Object.fromEntries(entries);
}

export interface AuthBrowserResult {
  readonly account: string;
}

export interface AuthBrowserOptions extends LoginOptions {
  /**
   * Whether a service that can tell which account a login belongs to gets to
   * decide where the login is stored. When false, such a service is treated
   * like one that cannot: the given account names where the credentials go
   * (the default account when none is given), whoever actually signed in.
   */
  readonly detectAccount?: boolean;
  /**
   * JSON-encoded preparation (in the format `latchkey auth prepare` accepts)
   * to log in with instead of whatever the stored preparation or the stored
   * credentials of the account would have provided. It applies to this login
   * only and is not stored as the service's preparation.
   */
  readonly withPreparation?: string;
}

export async function authBrowser(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  encryptedStorage: EncryptedStorage,
  config: Config,
  serviceName: string,
  account?: string,
  options: AuthBrowserOptions = {}
): Promise<AuthBrowserResult> {
  const { detectAccount = true, withPreparation, ...loginOptions } = options;
  const service = lookupService(registry, serviceName);
  const givenPreparation =
    withPreparation === undefined ? null : buildPreparationFromJson(service, withPreparation);

  const session = service.getSession?.(config.appNamePrefix);
  if (!session) {
    throw new BrowserFlowsNotSupportedError(serviceName);
  }
  // A session that supports the system browser only sometimes finds out in
  // login(), and refuses there.
  if (loginOptions.systemBrowser === true && session.supportsSystemBrowser === false) {
    throw new SystemBrowserLoginNotSupportedError(serviceName);
  }
  if (loginOptions.scopes !== undefined) {
    validateLoginScopes(serviceName, session, loginOptions.scopes);
  }

  const serviceDetectsLoginAccount = detectAccount && detectsLoginAccount(service);

  // Login reuses previously stored credentials only for service-level
  // artifacts (e.g. an OAuth client), which all of a service's accounts can
  // share. By default the service's preparation (created by `auth prepare` or
  // `auth browser-prepare`) is used; with an explicit account, that account's
  // stored credentials carry the client instead.
  // A given preparation replaces all of that, so the account's stored
  // credentials are not even looked up then.
  let oldCredentials: ApiCredentials | null = givenPreparation;
  if (account !== undefined && givenPreparation === null) {
    oldCredentials = apiCredentialStore.get(service.name, account);
    // When the user names the account, naming one that does not exist yet is
    // how a second account is created, so the client falls back to the
    // preparation below instead of being an error.
    if (oldCredentials === null && serviceDetectsLoginAccount) {
      throw new AccountNotFoundError(
        serviceName,
        account,
        apiCredentialStore.listAccounts(service.name)
      );
    }
  }
  // Stored credentials of another kind than the preparation (a personal
  // access token next to a prepared OAuth app, say) carry nothing of what the
  // preparation holds, so they do not stand in for it.
  const preparation = apiCredentialStore.getPreparation(service.name);
  if (
    givenPreparation === null &&
    (oldCredentials === null ||
      (preparation !== null && preparation.objectType !== oldCredentials.objectType))
  ) {
    oldCredentials = preparation;
  }
  if (session.prepare && oldCredentials === null) {
    throw new PreparationRequiredError(serviceName);
  }

  const launchOptions = getBrowserLaunchOptions(config, loginOptions);

  const { credentials, account: loggedInAccount } = await session.login(
    encryptedStorage,
    launchOptions,
    oldCredentials ?? undefined,
    loginOptions
  );
  // A service that detects the login account decides where the login goes,
  // unless the user turned the detection off. For one that does not, the
  // account the login reported means nothing: a
  // registered service built on a family runs the family's session, so the
  // name comes from the family's own public API host rather than from the
  // instance that was actually logged into. So the user's --account decides,
  // and without one the credentials go to the default account.
  const targetAccount = serviceDetectsLoginAccount ? loggedInAccount : (account ?? DEFAULT_ACCOUNT);
  apiCredentialStore.save(service.name, credentials, targetAccount);
  return { account: targetAccount };
}

export interface AuthBrowserPrepareResult {
  readonly alreadyPrepared: boolean;
}

export async function authBrowserPrepare(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  encryptedStorage: EncryptedStorage,
  config: Config,
  serviceName: string
): Promise<AuthBrowserPrepareResult> {
  const service = lookupService(registry, serviceName);

  const session = service.getSession?.(config.appNamePrefix);
  if (!session?.prepare) {
    return { alreadyPrepared: true };
  }

  // A preparation may already exist, but we still run the flow again: the
  // multi-account flow relies on people being able to prepare repeatedly to
  // create different OAuth clients. The new preparation overwrites the old one.
  const launchOptions = getBrowserLaunchOptions(config);

  let credentials: ApiCredentials;
  try {
    credentials = await session.prepare(encryptedStorage, launchOptions);
  } catch (error: unknown) {
    // Closing the browser window during preparation should be reported to
    // the user as a clean cancellation rather than a stack trace. Doing
    // this here means every service's prepare() gets the same treatment
    // without having to repeat the wrapping in each implementation.
    if (error instanceof Error && isBrowserClosedError(error)) {
      throw new LoginCancelledError();
    }
    throw error;
  }
  apiCredentialStore.savePreparation(service.name, credentials);
  return { alreadyPrepared: false };
}

export interface PrepareServiceResult {
  readonly serviceName: string;
  readonly credentialType: string;
}

/**
 * Build a preparation from a JSON payload in the service's prepare format.
 * Throws if the JSON is malformed, fails the service's schema, or the service
 * does not support prepare.
 */
function buildPreparationFromJson(service: Service, json: string): ApiCredentials {
  // Services opt in to prepare by implementing prepareFromJson; absence is the
  // default "not supported" state.
  if (service.prepareFromJson === undefined) {
    throw new PrepareNotSupportedError(service.name);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(json);
  } catch (error: unknown) {
    throw new PrepareInputInvalidError(
      service.name,
      `not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  // prepareFromJson validates against the service's schema and throws
  // PrepareInputInvalidError on any mismatch.
  return service.prepareFromJson(parsedJson);
}

/**
 * Store a service's preparation from a validated JSON payload
 * (`latchkey auth prepare <service> <json>`), overwriting any previous
 * preparation. The whole operation is rejected — and nothing is stored — if
 * the JSON is malformed, fails the service's schema, or the service does not
 * support prepare.
 */
export function prepareService(
  registry: ServiceRegistry,
  apiCredentialStore: ApiCredentialStore,
  serviceName: string,
  json: string
): PrepareServiceResult {
  const service = lookupService(registry, serviceName);
  const credentials = buildPreparationFromJson(service, json);
  apiCredentialStore.savePreparation(service.name, credentials);
  return { serviceName: service.name, credentialType: credentials.objectType };
}
