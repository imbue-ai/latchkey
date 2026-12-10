/**
 * Base classes and interfaces for service implementations.
 */

import type { Browser, BrowserContext, Page, Response } from 'playwright';
import { z, type ZodError } from 'zod';
import {
  ApiCredentialStatus,
  ApiCredentials,
  ApiCredentialsUsageError,
  OAuthCredentials,
} from '../../apiCredentials/base.js';
import { DEFAULT_ACCOUNT } from '../../apiCredentials/account.js';
import { runCapturedAsync } from '../../curl.js';
import { EncryptedStorage } from '../../encryptedStorage.js';
import { CodedError, ErrorCodes } from '../../errorMessages.js';
import {
  generateLatchkeyAppName,
  requestCredentialsFromUser,
  showSpinnerPage,
  withTempBrowserContext,
  type BrowserLaunchOptions,
  type CredentialFormDecision,
  type CredentialFormField,
  type CredentialFormValues,
} from '../../playwrightUtils.js';

/**
 * Way out of a failed automation: the values the user can produce by hand and
 * paste back, and how to turn them into credentials.
 *
 * The build step only shapes the values; whether they actually work is decided
 * by the service's credential check, which runs before they are accepted.
 */
export interface ManualCredentialForm {
  /**
   * What the user can do by hand, e.g. "create a token in Settings →
   * Developer". Shown above the fields, so it should read as instructions
   * rather than as a description. Don't forget that the breakage might have
   * occurred in the middle of the process (not necessarily at the start).
   */
  readonly instructions: string;
  readonly fields: readonly CredentialFormField[];
  buildCredentials(values: CredentialFormValues): ApiCredentials;
}

export class NoCurlCredentialsNotSupportedError extends Error {
  constructor(serviceName: string) {
    super(`Service '${serviceName}' does not support set-nocurl credentials.`);
    this.name = 'NoCurlCredentialsNotSupportedError';
  }
}

export class LoginCancelledError extends Error {
  constructor(message = 'Login was cancelled because the browser was closed.') {
    super(message);
    this.name = 'LoginCancelledError';
  }
}

export class LoginFailedError extends Error {
  constructor(message = 'Login failed: no credentials were extracted.') {
    super(message);
    this.name = 'LoginFailedError';
  }
}

/**
 * The user granted fewer permissions than the login asked for (e.g. left some
 * of the consent screen's checkboxes unticked) and the login was strict about
 * it. Running the login again lets them grant the rest.
 */
export class ScopesNotGrantedError extends LoginFailedError {
  readonly scopesNotGranted: readonly string[];

  constructor(serviceDisplayName: string, scopesNotGranted: readonly string[]) {
    super(
      `Error: ${serviceDisplayName} login did not grant all the permissions it asked for. ` +
        `Not granted: ${scopesNotGranted.join(', ')}. ` +
        'Run the login again and allow every permission it requests.'
    );
    this.name = 'ScopesNotGrantedError';
    this.scopesNotGranted = scopesNotGranted;
  }
}

/**
 * A login failure the user cannot work around by finishing the flow by hand,
 * e.g. because their account lacks the privilege the credentials require. It
 * is reported straight away instead of being followed by the manual
 * credential form, whose instructions the user could not carry out anyway.
 */
export class UnrecoverableLoginFailedError extends LoginFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'UnrecoverableLoginFailedError';
  }
}

/**
 * Thrown when `auth browser --system` names a service whose login cannot run
 * in the system browser. Deliberately not a fallback to Latchkey's own
 * browser: a user passing `--system` may well have no other browser set up,
 * and an application wrapping Latchkey needs to be told rather than guess.
 *
 * The `remedy` replaces the default advice, for a session whose login can run
 * in the system browser under conditions the user is able to bring about.
 */
export class SystemBrowserLoginNotSupportedError extends CodedError {
  constructor(serviceName: string, remedy?: string) {
    super(
      ErrorCodes.systemBrowserLoginNotSupported,
      `Service '${serviceName}' does not support logging in with the system browser: ` +
        "its login needs the browser Latchkey controls (see 'latchkey ensure-browser'). " +
        (remedy ?? `Run 'latchkey auth browser ${serviceName}' without --system instead.`)
    );
    this.name = 'SystemBrowserLoginNotSupportedError';
  }
}

/**
 * Thrown when `auth browser --scopes` names a service whose login has no fixed
 * list of scopes to choose from. Not a fallback to the usual login: the user
 * asked for limited permissions and would get whatever the service hands out.
 *
 * The `explanation` replaces the default one, for a session where only one of
 * its logins has no scopes to choose from.
 */
export class LoginScopesNotSupportedError extends CodedError {
  constructor(serviceName: string, explanation?: string) {
    super(
      ErrorCodes.loginScopesNotSupported,
      (explanation ??
        `Service '${serviceName}' does not support choosing the scopes of its browser login.`) +
        ` Run 'latchkey auth browser ${serviceName}' without --scopes instead.`
    );
    this.name = 'LoginScopesNotSupportedError';
  }
}

/**
 * Thrown when `latchkey auth prepare` is run for a service that does not declare a
 * prepare schema (the base default — services opt in by setting one).
 */
export class PrepareNotSupportedError extends Error {
  constructor(serviceName: string) {
    super(
      `Service '${serviceName}' does not support 'latchkey auth prepare'. ` +
        `Use 'latchkey services info ${serviceName}' to see how to authenticate.`
    );
    this.name = 'PrepareNotSupportedError';
  }
}

/**
 * Thrown when the JSON passed to `latchkey auth prepare` is malformed or does not
 * match the service's prepare schema. The whole command is rejected and
 * nothing is stored.
 */
export class PrepareInputInvalidError extends Error {
  constructor(serviceName: string, detail: string) {
    super(`Invalid prepare input for '${serviceName}': ${detail}`);
    this.name = 'PrepareInputInvalidError';
  }
}

function isHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

/**
 * A redirect URI handed to `latchkey auth prepare` by an application that
 * embeds latchkey, for OAuth clients that only permit a pre-registered one
 * (see `OAuthCredentials.redirectUri`). It has to be an absolute http(s) URL:
 * the authorization server must be able to send the user there, and the page
 * it serves must be able to forward the result to latchkey's loopback
 * callback.
 */
export const RedirectUriOverrideSchema = z.string().refine(isHttpUrl, {
  message: 'must be an absolute http:// or https:// URL',
});

/**
 * Data handed to `latchkey auth prepare` for login to pass along in the
 * `state` parameter (see `OAuthCredentials.statePayload`).
 */
export const StatePayloadSchema = z.string().min(1);

/**
 * JSON accepted by `latchkey auth prepare` for services that register their
 * OAuth client dynamically (RFC 7591) at login: an existing client id to reuse
 * instead of registering, the redirect URI the client is (or is to be)
 * registered with, and a state payload. All of them are optional, because
 * login can make up for whatever is missing: without a client id it registers
 * a fresh client, and without a redirect URI it uses the loopback one. Such
 * clients are public, so no secret is accepted. `.strict()` rejects unknown
 * keys so typos are reported instead of silently ignored.
 */
export const DynamicClientPrepareInputSchema = z
  .object({
    clientId: z.string().min(1).optional(),
    redirectUri: RedirectUriOverrideSchema.optional(),
    statePayload: StatePayloadSchema.optional(),
  })
  .strict();

export type DynamicClientPrepareInput = z.infer<typeof DynamicClientPrepareInputSchema>;

/**
 * The preparation for a dynamically registered client: token-less OAuth
 * credentials whose client id is empty when login is to register one itself.
 */
export function buildDynamicClientPreparation({
  clientId,
  redirectUri,
  statePayload,
}: DynamicClientPrepareInput): OAuthCredentials {
  return OAuthCredentials.prepared(clientId ?? '', '', redirectUri, statePayload);
}

/**
 * Validate a parsed JSON value against a service's prepare schema and build the
 * resulting credentials. Centralizes validation so each service's
 * `prepareFromJson` only expresses its schema and build step. Throws
 * `PrepareInputInvalidError` (with the failing fields) on any schema mismatch;
 * nothing is built unless the input fully validates.
 */
export function buildPreparedCredentials<Schema extends z.ZodType>(
  serviceName: string,
  schema: Schema,
  parsedJson: unknown,
  build: (validatedInput: z.infer<Schema>) => ApiCredentials
): ApiCredentials {
  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    throw new PrepareInputInvalidError(serviceName, describeSchemaIssues(result.error));
  }
  return build(result.data);
}

/**
 * Render the failing fields of a schema mismatch as a single line, so every
 * command that validates JSON input reports problems the same way.
 */
export function describeSchemaIssues(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

/**
 * The outcome of a browser login or preparation flow: the extracted
 * credentials together with the account they belong to.
 *
 * The account is a string that uniquely identifies the account behind the
 * credentials (typically an e-mail, sometimes an opaque id). Because the
 * account is only known once the user has logged in, browser flows report it
 * here rather than accepting it up front. Services that cannot (yet) determine
 * the account use the default account (the empty string).
 */
export interface LoginOptions {
  /**
   * Fail the login when the user grants fewer permissions than it asked for,
   * instead of storing the partial credentials. Only sessions that can tell
   * what was granted (e.g. OAuth logins whose token response reports the
   * granted scopes) honour it; the rest log in as usual.
   */
  readonly strict?: boolean;
  /**
   * Open the login in the system browser (whatever the OS opens URLs with)
   * instead of the browser Latchkey drives through Playwright. Only sessions
   * that declare `supportsSystemBrowser` can honour it; callers check that
   * first rather than letting a session silently fall back. A session that
   * declares `'sometimes'` does the checking itself.
   */
  readonly systemBrowser?: boolean;
  /**
   * Ask for these permission scopes only, instead of the generous set the
   * session asks for by default. Callers validate them against the session's
   * default and additional login scopes first, so a session can take them as
   * given.
   */
  readonly scopes?: readonly string[];
}

/** See {@link ServiceSession.supportsSystemBrowser}. */
export type SystemBrowserSupport = boolean | 'sometimes';

export interface LoginResult {
  readonly credentials: ApiCredentials;
  readonly account: string;
}

/** How often the login phase checks whether it is complete. */
const LOGIN_POLL_INTERVAL_MS = 100;

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/** Whether the user has left: the browser is gone, or every page in it is closed. */
function isBrowserGone(context: BrowserContext): boolean {
  return context.browser()?.isConnected() === false || context.pages().length === 0;
}

/**
 * The page a login is best followed on: the one it started on while that is
 * open, otherwise the most recently opened page still in the browser.
 */
function pageToWatch(initialPage: Page): Page {
  if (!initialPage.isClosed()) {
    return initialPage;
  }
  return initialPage.context().pages().at(-1) ?? initialPage;
}

export function isBrowserClosedError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes('target closed') ||
    message.includes('browser closed') ||
    message.includes('browser has been closed') ||
    message.includes('context has been closed') ||
    message.includes('page has been closed') ||
    message.includes('net::err_aborted')
  );
}

/**
 * Detects the Playwright/CDP error raised when a response body can no longer be
 * retrieved (`Network.getResponseBody` reports "No resource with given
 * identifier found"). This happens for responses that retain no readable body —
 * redirects, evicted or cached resources, or bodies fetched after the page has
 * navigated onward. Callers that read response bodies opportunistically should
 * treat this as inconclusive rather than fatal.
 */
export function isResponseBodyUnavailableError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes('no resource with given identifier') ||
    message.includes('network.getresponsebody')
  );
}

export function isTimeoutError(error: Error): boolean {
  return error.name === 'TimeoutError';
}

/**
 * Whether a credential check ended without the service saying anything about
 * the credentials: curl got no HTTP response at all (it reports `000` when it
 * cannot connect, and nothing when the timeout kills it), the service asked to
 * retry later (429), or it failed on its own side (5xx). None of these mean the
 * credentials are bad, so the check reports them as unknown rather than invalid.
 */
export function isCredentialCheckInconclusive(httpStatusCode: string): boolean {
  const statusCode = Number(httpStatusCode);
  return (
    !Number.isInteger(statusCode) || statusCode < 100 || statusCode === 429 || statusCode >= 500
  );
}

/**
 * Abstract base class for services that latchkey can authenticate with.
 */
export abstract class Service {
  abstract readonly name: string;
  abstract readonly displayName: string;
  abstract readonly baseApiUrls: readonly (string | RegExp)[];
  abstract readonly loginUrl: string;

  /**
   * Developer notes about this service for agents and users.
   */
  abstract readonly info: string;

  /**
   * Return curl arguments for checking credentials (excluding auth headers).
   */
  abstract readonly credentialCheckCurlArguments: readonly string[];

  /**
   * Optionally transform the stored credentials before they are injected into a
   * curl call, based on the request URL. Services can override this to use a
   * different credential form for different kinds of URLs (e.g. API access vs.
   * repository access). Implementations should throw if the stored credentials
   * are not of the expected type.
   */
  adjustCredentials?(apiCredentials: ApiCredentials, url: string): ApiCredentials;

  /**
   * Check if the given API credentials are valid for this service.
   *
   * The check is a single request whose response decides validity via
   * {@link isCredentialCheckResponseValid}; services whose check endpoint
   * reports auth failures inside the body customize that hook rather than
   * this method. A request the service never answered, or answered with a
   * temporary failure, says nothing about the credentials and yields unknown
   * (see {@link isCredentialCheckInconclusive}).
   */
  async checkApiCredentials(apiCredentials: ApiCredentials): Promise<ApiCredentialStatus> {
    let allCurlArgs: readonly string[];
    try {
      allCurlArgs = await apiCredentials.injectIntoCurlCall([
        '-s',
        '-w',
        '\n%{http_code}',
        ...this.credentialCheckCurlArguments,
      ]);
    } catch (error) {
      if (error instanceof ApiCredentialsUsageError) {
        return ApiCredentialStatus.Missing;
      }
      throw error;
    }

    const result = await runCapturedAsync(allCurlArgs, 10);

    // The `-w '\n%{http_code}'` above appends the status code as the final
    // line, so the body is everything before the last newline.
    const separatorIndex = result.stdout.lastIndexOf('\n');
    const httpStatusCode = result.stdout.slice(separatorIndex + 1).trim();
    const responseBody = separatorIndex === -1 ? '' : result.stdout.slice(0, separatorIndex);

    if (isCredentialCheckInconclusive(httpStatusCode)) {
      return ApiCredentialStatus.Unknown;
    }
    if (!this.isCredentialCheckResponseValid(httpStatusCode, responseBody)) {
      return ApiCredentialStatus.Invalid;
    }
    return ApiCredentialStatus.Valid;
  }

  /**
   * Decide whether a credential-check response indicates valid credentials.
   * The default accepts HTTP 200. Services whose check endpoint reports auth
   * failures inside the body (e.g. Slack's `ok: false`) override this.
   */
  protected isCredentialCheckResponseValid(httpStatusCode: string, _responseBody: string): boolean {
    return httpStatusCode === '200';
  }

  /**
   * Determine which account the given credentials belong to: an e-mail when
   * available, otherwise a human-readable handle, otherwise an opaque id.
   * Returns null when the account cannot be determined this time.
   *
   * Best-effort and entirely separate from the credential check: services
   * typically implement it via `fetchAccountFromEndpoint()`, asking an
   * identity-revealing endpoint and parsing the account from its body.
   *
   * Optional, and the two ways of not naming an account mean different things.
   * A service that implements this owns its accounts: `auth browser` stores a
   * login under whatever this reports, and null merely means this particular
   * lookup came up empty. A service that leaves it unimplemented has no
   * concept of identity at all (app-scoped API keys, a self-hosted instance of
   * an unknown API), and the user names the account instead — `latchkey
   * --account <name> auth browser <service>` stores the login under `<name>`,
   * which is what lets such a service hold more than one set of credentials.
   * Without a `--account`, such a login goes to the default account.
   */
  getAccount?(apiCredentials: ApiCredentials): Promise<string | null>;

  /**
   * Return an example showing how to set credentials for this service via the CLI.
   * The service name is passed as a parameter (not baked in) so the same example
   * can be reused for aliased services in the future.
   */
  abstract setCredentialsExample(serviceName: string): string;

  /**
   * Set credentials from arbitrary (non-curl) arguments.
   * Services that support this should override to validate and return typed credentials.
   */
  getCredentialsNoCurl(_arguments: readonly string[]): ApiCredentials {
    throw new NoCurlCredentialsNotSupportedError(this.name);
  }

  /**
   * Build credentials from a parsed JSON payload for `latchkey auth prepare`.
   *
   * Optional, like `getSession`/`refreshCredentials`: services opt in by
   * implementing it (typically via `buildPreparedCredentials` with a Zod
   * schema). When a service does not implement it, prepare is "not supported"
   * — the default that lets every service stay closed until it declares a
   * schema. Implementations validate `parsedJson` and throw
   * `PrepareInputInvalidError` on mismatch.
   */
  prepareFromJson?(parsedJson: unknown): ApiCredentials;

  /**
   * Get a new session for the login flow.
   * Services that don't support browser login should not implement this method.
   * @param appNamePrefix - Prefix to use for app/project/token names created during login.
   */
  getSession?(appNamePrefix: string): ServiceSession;

  /**
   * Optional method to refresh expired credentials.
   * Services can implement this to refresh access tokens without user interaction.
   * @param apiCredentials - The expired credentials
   * @returns New credentials if refresh succeeded, null otherwise
   */
  refreshCredentials?(apiCredentials: ApiCredentials): Promise<ApiCredentials | null>;
}

/**
 * Base class for service sessions that handle browser-based interactions.
 * This includes login, preparation steps, and any other browser automation.
 */
export abstract class ServiceSession {
  readonly service: Service;
  protected readonly appNamePrefix: string;

  constructor(service: Service, appNamePrefix: string) {
    this.service = service;
    this.appNamePrefix = appNamePrefix;
  }

  /**
   * Whether {@link login} can run in the system browser (`LoginOptions.systemBrowser`).
   *
   * True for a login that needs nothing of the browser but to show the user
   * an authorization URL: the OAuth code comes back to a loopback server
   * Latchkey runs itself and the tokens are fetched with curl, so any browser
   * will do. False here and by default, since the base login watches the
   * page's responses and a session may read cookies or drive pages, none of
   * which is possible in a browser Latchkey does not control.
   *
   * `'sometimes'` is for a session with both kinds of login, where which one
   * runs is only known once {@link login} sees the stored credentials. Such a
   * session throws `SystemBrowserLoginNotSupportedError` itself when asked for
   * the system browser in a login that cannot use it. To the outside it counts
   * as not supporting the system browser, since nobody can rely on it.
   */
  readonly supportsSystemBrowser: SystemBrowserSupport = false;

  /**
   * The permission scopes {@link login} asks for when it is not told which
   * (`LoginOptions.scopes`), for sessions that can be told. Undefined for the
   * sessions that cannot, which is the default.
   *
   * Scopes a session cannot work without (e.g. the one its credential check
   * relies on) are requested regardless and do not belong here.
   */
  readonly defaultScopes?: readonly string[];

  /**
   * Scopes a login can be told to ask for on top of the default ones: narrower
   * alternatives to them (e.g. read-only variants), mostly. Only meaningful
   * next to {@link defaultScopes}.
   */
  readonly additionalScopes?: readonly string[];

  /**
   * Generate a random, unique app name using the session's configured prefix.
   */
  protected generateAppName(suffix?: string): string {
    return generateLatchkeyAppName(this.appNamePrefix, suffix);
  }

  /**
   * Handle a response during the headful login phase.
   *
   * Sessions that do asynchronous work here return a promise, so that a caller
   * driving responses in on its own — replaying a recording, say — can wait for
   * one to be processed before sending the next. The login itself does not
   * wait: it polls {@link isLoginComplete} instead.
   */
  abstract onResponse(response: Response): void | Promise<void>;

  /**
   * Check if the login phase is complete.
   */
  protected abstract isLoginComplete(): boolean;

  /**
   * Finalize credentials after the headful login phase.
   * Receives the browser and context from the login phase, which are still open.
   * @param browser - Browser instance
   * @param context - Browser context
   * @param oldCredentials - Optional existing credentials to reuse
   * @param loginOptions - How the login behaves, see {@link LoginOptions}
   */
  protected abstract finalizeCredentials(
    browser: Browser,
    context: BrowserContext,
    oldCredentials?: ApiCredentials,
    loginOptions?: LoginOptions
  ): Promise<ApiCredentials | null>;

  /**
   * Work the session does itself while the login phase is still going, run
   * between polls of {@link isLoginComplete}.
   *
   * The page is the one the login started on for as long as it is open, and
   * the most recently opened page in the browser after that: a login may move
   * to another tab, and a hook is better off with a live page than a dead one.
   *
   * The default does nothing, which is right for a session that only has to
   * react to what the browser does. A session whose credential the page never
   * hands over unprompted overrides this and goes and gets it.
   *
   * Implementations own their transient failures: anything thrown here aborts
   * the login, so a step that can fail and be retried on the next poll has to
   * swallow that itself.
   *
   * Public for the same reason {@link onResponse} is: it is one half of the
   * pair of hooks a login phase drives, and the tests drive it directly rather
   * than through a browser.
   */
  whileWaitingForLogin(_page: Page): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Wait until the browser login phase is complete.
   *
   * The wait is deliberately not tied to the page the login started on. A
   * login may carry on in another tab — an SSO flow commonly opens the signed-in
   * app in a new one and closes the first — and that is still a login in
   * progress. Only a browser with no page left means the user has given up.
   */
  private async waitForLoginComplete(initialPage: Page): Promise<void> {
    const context = initialPage.context();
    while (!this.isLoginComplete()) {
      await sleep(LOGIN_POLL_INTERVAL_MS);
      if (isBrowserGone(context)) {
        throw new LoginCancelledError();
      }
      await this.whileWaitingForLogin(pageToWatch(initialPage));
    }
  }

  /**
   * Optional preparation step before login.
   * Services can override this to perform setup (e.g., creating OAuth clients).
   *
   * Unlike {@link login}, this returns bare credentials without an account:
   * preparations are service-level artifacts shared by all of a service's
   * accounts, and usually happen before any user is signed in.
   */
  prepare?(
    encryptedStorage: EncryptedStorage,
    launchOptions?: BrowserLaunchOptions
  ): Promise<ApiCredentials>;

  /**
   * Perform the login flow and return the extracted credentials.
   * @param encryptedStorage - Storage for managing credentials
   * @param launchOptions - Browser launch options
   * @param oldCredentials - Optional existing credentials to reuse (e.g., client ID/secret)
   * @param loginOptions - How the login behaves, see {@link LoginOptions}
   */
  async login(
    encryptedStorage: EncryptedStorage,
    launchOptions: BrowserLaunchOptions = {},
    oldCredentials?: ApiCredentials,
    // Only handed on to finalizeCredentials: the base login captures whatever
    // the browser session yields and has no way to tell whether that is less
    // than it asked for.
    loginOptions?: LoginOptions
  ): Promise<LoginResult> {
    return withTempBrowserContext(encryptedStorage, launchOptions, async ({ browser, context }) => {
      const page = await context.newPage();

      context.on('response', (response) => {
        void this.onResponse(response);
      });

      try {
        await page.goto(this.service.loginUrl, { waitUntil: 'domcontentloaded' });
        await this.waitForLoginComplete(page);
      } catch (error: unknown) {
        if (error instanceof Error && isBrowserClosedError(error)) {
          throw new LoginCancelledError();
        }
        throw error;
      }

      let apiCredentials: ApiCredentials | null;
      try {
        apiCredentials = await this.finalizeCredentials(
          browser,
          context,
          oldCredentials,
          loginOptions
        );
      } catch (error: unknown) {
        if (error instanceof Error && isBrowserClosedError(error)) {
          throw new LoginCancelledError();
        }
        throw error;
      }

      if (apiCredentials === null) {
        throw new LoginFailedError();
      }

      // Ask the service which account the fresh credentials belong to, falling
      // back to the unnamed default account. This is what the service makes of
      // the login, not the last word on where the credentials are stored: a
      // caller whose service declares no identity of its own disregards it and
      // uses the account the user named.
      const account = (await this.service.getAccount?.(apiCredentials)) ?? DEFAULT_ACCOUNT;
      return { credentials: apiCredentials, account };
    });
  }
}

/**
 * Simple service session where credentials are extracted by observing requests during login.
 */
export abstract class SimpleServiceSession extends ServiceSession {
  protected apiCredentials: ApiCredentials | null = null;

  /**
   * What the session has extracted so far, or null while the login phase is
   * still going.
   *
   * Exists for the tests, and they are its only callers: a real login goes
   * through {@link login}, which returns the credentials once the phase
   * completes. It is public rather than protected because the alternative is
   * what the tests did before — casting past `protected` to read the field —
   * which typechecks forever and quietly stops meaning anything the moment the
   * internals change.
   */
  get capturedCredentials(): ApiCredentials | null {
    return this.apiCredentials;
  }

  /**
   * Extract API credentials from a response during the headful login phase.
   */
  protected abstract getApiCredentialsFromResponse(
    response: Response
  ): Promise<ApiCredentials | null>;

  onResponse(response: Response): Promise<void> {
    if (this.apiCredentials !== null) {
      return Promise.resolve();
    }
    return this.getApiCredentialsFromResponse(response)
      .then((credentials) => {
        // Another response may have produced credentials while this one was
        // being read.
        if (this.apiCredentials === null && credentials !== null) {
          this.apiCredentials = credentials;
        }
      })
      .catch(() => {
        // Ignore errors extracting credentials
      });
  }

  protected isLoginComplete(): boolean {
    return this.apiCredentials !== null;
  }

  protected finalizeCredentials(
    _browser: Browser,
    _context: BrowserContext,
    _oldCredentials?: ApiCredentials
  ): Promise<ApiCredentials | null> {
    return Promise.resolve(this.apiCredentials);
  }
}

/**
 * What the browser followup does in the user's account, phrased for users who
 * do not care about the underlying mechanism (e.g. "app" rather than "OAuth
 * client", which is also what service consoles like Dropbox's call it).
 *
 * Each value ends with the preposition that links it to "your <service>
 * account", since retrieval and creation need different ones.
 */
export enum FollowupWork {
  CreateApiToken = 'Creating an API token in',
  CreateApp = 'Creating an app in',
  RetrieveApiToken = 'Retrieving the API token from',
}

/**
 * Build the small print shown below the spinner headline: what the automation
 * is doing and how to recover when it fails.
 */
export function buildFollowupSpinnerDetails(
  displayName: string,
  followupWork: FollowupWork,
  durationSentence = 'This can take a while.'
): string {
  return `${followupWork} your ${displayName} account. ${durationSentence} `;
}

/**
 * The notice explains what to do, not what went wrong: the automation's error
 * message means nothing to the user, and it is reported on the command line
 * anyway.
 */
function buildFailureNoticeDetails(form: ManualCredentialForm): string {
  return [
    form.instructions,
    'Then paste the credentials into the form below.',
    'Closing this browser window gives up on the login.',
  ].join('\n\n');
}

/** How long the browser is left open for the user to finish a failed flow. */
const MANUAL_COMPLETION_LIMIT_MS = 30 * 60_000;

/**
 * Service session that requires a browser followup to finalize credentials.
 *
 * The login phase captures login state. After login completes,
 * the same browser session is reused to perform additional actions
 * (e.g., navigating to settings and creating an API key).
 */
export abstract class BrowserFollowupServiceSession extends ServiceSession {
  /** What the followup does in the user's account, shown on the spinner page. */
  protected abstract readonly followupWork: FollowupWork;

  /**
   * Page hiding the automation from the user, for sessions that show one, or
   * null while none is up (or when the spinner is disabled). It doubles as the
   * place where a failure is explained to the user.
   *
   * Subclasses that temporarily surface a real page to the user (e.g. to have
   * terms accepted) bring this page back to the front afterwards.
   */
  protected spinnerPage: Page | null = null;

  /**
   * Form shown on the failure notice for the user to paste the credentials they
   * created by hand into.
   *
   * Public so the fields and instructions can be inspected without running a
   * browser — which is how the tests check that every session that should offer
   * one does, and that its builder agrees with its field names.
   */
  readonly manualCredentialForm?: ManualCredentialForm;

  /**
   * Perform actions in the browser to finalize and extract API credentials.
   * This runs in the same browser session used for login.
   * @param context - Browser context
   * @param oldCredentials - Optional existing credentials to reuse
   * @param loginOptions - How the login behaves, see {@link LoginOptions}
   */
  protected abstract performBrowserFollowup(
    context: BrowserContext,
    oldCredentials?: ApiCredentials,
    loginOptions?: LoginOptions
  ): Promise<ApiCredentials | null>;

  protected override async finalizeCredentials(
    _browser: Browser,
    context: BrowserContext,
    oldCredentials?: ApiCredentials,
    loginOptions?: LoginOptions
  ): Promise<ApiCredentials | null> {
    this.spinnerPage = await showSpinnerPage(
      context,
      `Finalizing ${this.service.displayName} login...`,
      buildFollowupSpinnerDetails(this.service.displayName, this.followupWork)
    );
    try {
      return await this.performBrowserFollowup(context, oldCredentials, loginOptions);
    } catch (error: unknown) {
      // A browser the user closed is a cancellation, which login() reports;
      // everything else is the automation breaking, which the user may still be
      // able to work around.
      if (!(error instanceof Error) || isBrowserClosedError(error)) {
        throw error;
      }
      return await this.recoverFromFailedFollowup(context, error);
    }
  }

  /**
   * Turn a failed followup into an error the user can act on, without taking
   * the browser away from them.
   *
   * A broken automation usually means the service changed, which is precisely
   * the situation where the flow is still perfectly doable by hand: the browser
   * is signed in and sitting on the right page. So the spinner is replaced by
   * an explanation of what failed and what to do about it, and the window stays
   * open for a while, waiting for the user to paste the credentials in.
   *
   * This needs somewhere to put them, so sessions without a
   * {@link manualCredentialForm} report the failure straight away rather than
   * asking for work latchkey could not accept. So does a failure the user could
   * not fix by hand either (an {@link UnrecoverableLoginFailedError}).
   */
  private async recoverFromFailedFollowup(
    context: BrowserContext,
    error: Error
  ): Promise<ApiCredentials> {
    // A timeout says nothing beyond "the page did not do what we expected", so
    // it is reported as the login failure it is.
    const failure = isTimeoutError(error)
      ? new LoginFailedError(`Login failed: ${error.message}`)
      : error;

    const form = this.manualCredentialForm;
    if (form === undefined || failure instanceof UnrecoverableLoginFailedError) {
      throw failure;
    }

    console.error(
      `[latchkey] The ${this.service.displayName} login automation failed. The browser ` +
        'window is left open so the credentials can be provided by hand; close it to give up.'
    );

    let credentials: ApiCredentials | null;
    try {
      credentials = await requestCredentialsFromUser<ApiCredentials>({
        context,
        spinnerPage: this.spinnerPage,
        message: `${this.service.displayName} credentials could not be retrieved automatically.`,
        details: buildFailureNoticeDetails(form),
        fields: form.fields,
        decide: (values) => this.decideOnSubmittedCredentials(form, values),
        timeoutMs: MANUAL_COMPLETION_LIMIT_MS,
      });
    } catch {
      // The browser is gone; there is nobody left to ask.
      throw failure;
    }

    if (credentials !== null) {
      return credentials;
    }
    // Nothing came of the request, so the automation failure is what gets reported.
    throw failure;
  }

  /**
   * Turn submitted values into credentials, refusing them with a reason the form
   * can show if the service does not accept them.
   */
  private async decideOnSubmittedCredentials(
    form: ManualCredentialForm,
    values: CredentialFormValues
  ): Promise<CredentialFormDecision<ApiCredentials>> {
    // A build error is reported to the user as a problem with what they typed:
    // requestCredentialsFromUser turns it into one.
    const built = form.buildCredentials(values);

    // Some pasted values are not usable as they stand — Zoom's server-to-server
    // app credentials have to mint an access token first — so they get the same
    // refresh the stored ones would, or the check below would call a perfectly
    // good app "missing".
    const credentials =
      built.isExpired() === true && this.service.refreshCredentials
        ? ((await this.service.refreshCredentials(built)) ?? built)
        : built;

    // These were pasted by hand, so they are checked before being taken:
    // finding out now beats storing a typo and failing on the next request.
    const status = await this.service.checkApiCredentials(credentials);
    if (status === ApiCredentialStatus.Unknown) {
      // The service gave no verdict, so the values are not blamed for it.
      return {
        problem:
          `Latchkey could not check these credentials with ${this.service.displayName} right now. ` +
          'Please try again in a moment.',
      };
    }
    if (status !== ApiCredentialStatus.Valid) {
      return {
        problem:
          `${this.service.displayName} did not accept these credentials (${status}). ` +
          'Please check them and try again.',
      };
    }
    return { accepted: credentials };
  }
}
