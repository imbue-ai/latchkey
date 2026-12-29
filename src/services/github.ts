/**
 * GitHub service implementation.
 */

import type { Response, BrowserContext } from 'playwright';
import { z } from 'zod';
import {
  ApiCredentials,
  ApiCredentialsUsageError,
  AuthorizationBearer,
  OAuthCredentials,
  RawCurlCredentials,
} from '../apiCredentials/base.js';
import {
  DEFAULT_ACCOUNT,
  fetchAccountFromEndpoint,
  tryParseJson,
} from '../apiCredentials/account.js';
import { CurlParseError, parseCurlArgs } from '../curl.js';
import type { EncryptedStorage } from '../encryptedStorage.js';
import {
  buildLoopbackRedirectUri,
  exchangeCodeForTokens,
  generateCodeChallenge,
  generateCodeVerifier,
  readRedirectUriOverride,
  readStatePayload,
  refreshAccessToken,
  startOAuthCallbackServer,
  DEFAULT_OAUTH_CALLBACK_PATH,
} from '../oauthUtils.js';
import { typeLikeHuman, type BrowserLaunchOptions } from '../playwrightUtils.js';
import {
  Service,
  BrowserFollowupServiceSession,
  FollowupWork,
  LoginFailedError,
  LoginScopesNotSupportedError,
  ScopesNotGrantedError,
  RedirectUriOverrideSchema,
  StatePayloadSchema,
  SystemBrowserLoginNotSupportedError,
  buildPreparedCredentials,
  type LoginOptions,
  type LoginResult,
  type ManualCredentialForm,
} from './core/base.js';
import { withOAuthLoginBrowser } from './core/oauthLoginBrowser.js';

const DEFAULT_TIMEOUT_MS = 8000;

// URL for creating a new personal access token (also used as login URL to trigger sudo)
const GITHUB_NEW_TOKEN_URL = 'https://github.com/settings/tokens/new';

// What tells the two kinds of app apart, and only once a login is through:
// the user access tokens of a GitHub app start with this, those of an OAuth
// app with `gho_`.
const GITHUB_APP_USER_TOKEN_PREFIX = 'ghu_';

// The login leaves the token form's expiration at GitHub's default of 30 days.
const GITHUB_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Matches the GitHub smart-HTTP endpoints used by git over HTTPS, as opposed to
 * the REST API or a regular website page. The git client only ever talks to
 * `<owner>/<repo>[.git]/info/refs`, `.../git-upload-pack` and
 * `.../git-receive-pack`, so matching those endpoints reliably distinguishes
 * actual git operations from ordinary repository web pages (which should not be
 * authenticated as git).
 */
const GITHUB_GIT_OPERATION_URL_PATTERN =
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:info\/refs|git-upload-pack|git-receive-pack)(?:[/?]|$)/;

// The web application flow GitHub apps and OAuth apps share, used instead of
// creating a personal access token when an app was prepared in advance.
const GITHUB_AUTHORIZE_ENDPOINT = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';

/**
 * JSON accepted by `latchkey auth prepare github`: the GitHub app or OAuth app
 * whose user access tokens a login is to obtain, instead of creating a
 * personal access token. The secret is needed even with PKCE, GitHub insists on it. A redirect
 * URI is only for an app that does not list the loopback callback
 * (`http://localhost/oauth2callback`) among its callback URLs. A repository
 * id restricts the tokens of a GitHub app to that one repository. `.strict()`
 * rejects unknown keys so typos are reported instead of silently ignored.
 */
export const GithubAppPrepareInputSchema = z
  .object({
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    redirectUri: RedirectUriOverrideSchema.optional(),
    statePayload: StatePayloadSchema.optional(),
    repositoryId: z.number().int().positive().optional(),
  })
  .strict();

function expiryFromSecondsFromNow(seconds: number | undefined): string | undefined {
  return seconds === undefined ? undefined : new Date(Date.now() + seconds * 1000).toISOString();
}

const GITHUB_API_USER_URL = 'https://api.github.com/user';

/** GitHub accepts both schemes for its tokens. */
const TOKEN_AUTHORIZATION_PATTERN = /^(?:bearer|token)\s+(\S+)$/i;
const BASIC_AUTHORIZATION_PATTERN = /^basic\s/i;

/** The Authorization header that credentials given to `latchkey auth set` make curl send. */
function readAuthorizationHeader(credentials: RawCurlCredentials): string | undefined {
  try {
    const request = parseCurlArgs([...credentials.curlArguments, GITHUB_API_USER_URL]);
    return request.headers.get('authorization') ?? undefined;
  } catch (error) {
    if (error instanceof CurlParseError) {
      return undefined;
    }
    throw error;
  }
}

/** The token to authenticate git operations with, however it was stored. */
function readGithubToken(apiCredentials: ApiCredentials): string | undefined {
  if (apiCredentials instanceof AuthorizationBearer) {
    return apiCredentials.token;
  }
  if (apiCredentials instanceof OAuthCredentials) {
    return apiCredentials.accessToken;
  }
  if (apiCredentials instanceof RawCurlCredentials) {
    return TOKEN_AUTHORIZATION_PATTERN.exec(readAuthorizationHeader(apiCredentials) ?? '')?.[1];
  }
  return undefined;
}

function isBasicAuth(apiCredentials: ApiCredentials): boolean {
  return (
    apiCredentials instanceof RawCurlCredentials &&
    BASIC_AUTHORIZATION_PATTERN.test(readAuthorizationHeader(apiCredentials) ?? '')
  );
}

export class UnexpectedGithubCredentialsError extends ApiCredentialsUsageError {
  constructor() {
    super(
      'The stored GitHub credentials cannot be used for repository access. Expected a token ' +
        '(-H "Authorization: Bearer <token>"), a username and a token (-u <username>:<token>), ' +
        'or a login through a GitHub app or OAuth app.'
    );
    this.name = 'UnexpectedGithubCredentialsError';
  }
}

/**
 * GitHub token credentials injected via curl's `-u` flag, suitable for git
 * operations over HTTPS (the smart HTTP protocol uses HTTP basic auth). This
 * credential form is produced on the fly from a stored bearer token and is
 * never persisted.
 */
export class GithubTokenBasicAuth implements ApiCredentials {
  readonly objectType = 'githubTokenBasicAuth' as const;
  readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  injectIntoCurlCall(curlArguments: readonly string[]): Promise<readonly string[]> {
    return Promise.resolve(['-u', `x-access-token:${this.token}`, ...curlArguments]);
  }

  isExpired(): boolean | undefined {
    return undefined;
  }
}

// GitHub personal access token scopes to enable
const DEFAULT_SCOPES = [
  'repo',
  'workflow',
  'write:packages',
  'delete:packages',
  'gist',
  'notifications',
  'admin:org',
  'admin:repo_hook',
  'admin:org_hook',
  'user',
  'delete_repo',
  'write:discussion',
  'admin:enterprise',
  'read:audit_log',
  'codespace',
  'copilot',
  'write:network_configurations',
  'project',
] as const;

// Narrower scopes the token page also offers, each a part of one of the scopes
// above. Not enabled by default, where the broader scope already covers them.
const ADDITIONAL_SCOPES = [
  'repo:status',
  'repo_deployment',
  'public_repo',
  'repo:invite',
  'security_events',
  'read:packages',
  'write:org',
  'read:org',
  'read:repo_hook',
  'write:repo_hook',
  'read:user',
  'user:email',
  'user:follow',
  'read:discussion',
  'read:project',
] as const;

// The broader scope each of the additional scopes is a part of. GitHub reports
// granted scopes normalized, i.e. without the ones a broader one covers.
const BROADER_SCOPES: Readonly<Record<string, string>> = {
  'repo:status': 'repo',
  repo_deployment: 'repo',
  public_repo: 'repo',
  'repo:invite': 'repo',
  security_events: 'repo',
  'read:packages': 'write:packages',
  'write:org': 'admin:org',
  'read:org': 'write:org',
  'read:repo_hook': 'write:repo_hook',
  'write:repo_hook': 'admin:repo_hook',
  'read:user': 'user',
  'user:email': 'user',
  'user:follow': 'user',
  'read:discussion': 'write:discussion',
  'read:project': 'project',
};

function isScopeGranted(scope: string, grantedScopes: readonly string[]): boolean {
  if (grantedScopes.includes(scope)) {
    return true;
  }
  const broaderScope = BROADER_SCOPES[scope];
  return broaderScope !== undefined && isScopeGranted(broaderScope, grantedScopes);
}

/** GitHub separates the scopes of a token response with commas, not spaces. */
function parseGrantedScopes(scopeField: string | undefined): readonly string[] | undefined {
  return scopeField?.split(/[\s,]+/).filter((scope) => scope !== '');
}

class GithubServiceSession extends BrowserFollowupServiceSession {
  protected readonly followupWork = FollowupWork.CreateApiToken;
  override readonly manualCredentialForm: ManualCredentialForm = {
    instructions:
      `To finish by hand, open ${GITHUB_NEW_TOKEN_URL} in the other tab of this window, ` +
      'give the token a name, tick the appropriate scopes ("repo" and "user" ' +
      'are the usual minimum), and click "Generate token".',
    fields: [
      {
        name: 'token',
        label: 'Personal access token',
        hint: 'Starts with "ghp_" (classic) or "github_pat_" (fine-grained).',
      },
    ],
    buildCredentials: (values) => new AuthorizationBearer(values.get('token')),
  };
  override readonly defaultScopes = DEFAULT_SCOPES;
  override readonly additionalScopes = ADDITIONAL_SCOPES;
  // Only the login through a prepared app is a plain OAuth redirect;
  // creating a personal access token needs a browser Latchkey drives.
  override readonly supportsSystemBrowser = 'sometimes';
  private isLoggedIn = false;

  /**
   * Log in through the GitHub app or OAuth app prepared with `latchkey auth
   * prepare github`, when there is one (or when the account being logged into again
   * got its credentials from one). Otherwise create a personal access token,
   * as ever.
   */
  override async login(
    encryptedStorage: EncryptedStorage,
    launchOptions: BrowserLaunchOptions = {},
    oldCredentials?: ApiCredentials,
    loginOptions: LoginOptions = {}
  ): Promise<LoginResult> {
    if (oldCredentials instanceof OAuthCredentials) {
      return await this.loginWithApp(encryptedStorage, launchOptions, oldCredentials, loginOptions);
    }
    if (loginOptions.systemBrowser === true) {
      throw new SystemBrowserLoginNotSupportedError(
        this.service.name,
        `Run 'latchkey auth browser ${this.service.name}' without --system instead, or ` +
          `prepare a GitHub app or OAuth app with 'latchkey auth prepare ${this.service.name}' first.`
      );
    }
    return await super.login(encryptedStorage, launchOptions, oldCredentials, loginOptions);
  }

  private async loginWithApp(
    encryptedStorage: EncryptedStorage,
    launchOptions: BrowserLaunchOptions,
    app: OAuthCredentials,
    loginOptions: LoginOptions
  ): Promise<LoginResult> {
    // Nothing in the preparation says which kind of app it is, so the scopes
    // are sent regardless: an OAuth app gets its permissions from them, and a
    // GitHub app ignores them.
    const requestedScopes = loginOptions.scopes ?? this.defaultScopes;

    return await withOAuthLoginBrowser(
      encryptedStorage,
      launchOptions,
      loginOptions,
      async (browser) => {
        const { port, codePromise, state } = await startOAuthCallbackServer(
          browser.closeSignal,
          DEFAULT_OAUTH_CALLBACK_PATH,
          { validateState: true, statePayload: readStatePayload(app) }
        );
        // A prepared redirect URI wins over the loopback one; the page it serves
        // has to forward the authorization result to the loopback callback.
        const redirectUriOverride = readRedirectUriOverride(app);
        const redirectUri = redirectUriOverride ?? buildLoopbackRedirectUri(port);

        const codeVerifier = generateCodeVerifier();
        const authorizeUrl = new URL(GITHUB_AUTHORIZE_ENDPOINT);
        authorizeUrl.searchParams.set('client_id', app.clientId);
        authorizeUrl.searchParams.set('redirect_uri', redirectUri);
        authorizeUrl.searchParams.set('scope', requestedScopes.join(' '));
        authorizeUrl.searchParams.set('state', state);
        authorizeUrl.searchParams.set('code_challenge', generateCodeChallenge(codeVerifier));
        authorizeUrl.searchParams.set('code_challenge_method', 'S256');
        // Offer the account picker even when an account is already signed in,
        // so that a different one can be chosen.
        authorizeUrl.searchParams.set('prompt', 'select_account');

        await browser.open(authorizeUrl.toString());
        const code = await codePromise;

        // An app with token expiration switched off hands out a token that
        // lasts, and no refresh token to go with it.
        const tokens = await exchangeCodeForTokens(
          GITHUB_TOKEN_ENDPOINT,
          code,
          app.clientId,
          app.clientSecret,
          redirectUri,
          codeVerifier,
          // GitHub's own `repository_id`, when one was prepared.
          app.tokenExchangeParameters,
          { refreshTokenRequired: false }
        );

        const grantedScopes = this.resolveGrantedScopes(
          tokens.access_token,
          parseGrantedScopes(tokens.scope) ?? requestedScopes,
          requestedScopes,
          loginOptions
        );

        const credentials = new OAuthCredentials(
          app.clientId,
          app.clientSecret,
          tokens.access_token,
          tokens.refresh_token,
          expiryFromSecondsFromNow(tokens.expires_in),
          expiryFromSecondsFromNow(tokens.refresh_token_expires_in),
          // Carried over so that a re-login reuses the prepared redirect URI.
          redirectUriOverride,
          grantedScopes,
          app.tokenExchangeParameters,
          readStatePayload(app)
        );
        const account = (await this.service.getAccount?.(credentials)) ?? DEFAULT_ACCOUNT;
        return { credentials, account };
      }
    );
  }

  /**
   * The scopes to record on the credentials of an app login, or undefined
   * when they have none. Throws when the login did not get what was asked of
   * it; nothing is stored then.
   */
  private resolveGrantedScopes(
    accessToken: string,
    grantedScopes: readonly string[],
    requestedScopes: readonly string[],
    loginOptions: LoginOptions
  ): readonly string[] | undefined {
    // What the token of a GitHub app may do is decided by the app's
    // permissions and by where it is installed. A choice of scopes cannot be
    // honoured then, and telling so only now beats ignoring it silently.
    if (accessToken.startsWith(GITHUB_APP_USER_TOKEN_PREFIX)) {
      if (loginOptions.scopes !== undefined) {
        throw new LoginScopesNotSupportedError(
          this.service.name,
          `Service '${this.service.name}' is set up to log in through a GitHub app ` +
            `(see 'latchkey auth prepare'), where there are no scopes to choose: the app's ` +
            'permissions and installations decide what its tokens may do.'
        );
      }
      return undefined;
    }

    const scopesNotGranted = requestedScopes.filter(
      (scope) => !isScopeGranted(scope, grantedScopes)
    );
    if (loginOptions.strict === true && scopesNotGranted.length > 0) {
      throw new ScopesNotGrantedError(this.service.displayName, scopesNotGranted);
    }
    return grantedScopes.length > 0 ? grantedScopes : undefined;
  }

  onResponse(response: Response): void {
    if (this.isLoggedIn) {
      return;
    }

    const request = response.request();
    // Detect login (and github's sudo) by seeing if github allows us to access the new token page.
    if (request.url() != GITHUB_NEW_TOKEN_URL) {
      return;
    }
    if (response.status() != 200) {
      return;
    }
    // Make sure the content returned is actually the correct page, not just the sudo page.
    void response.text().then((text) => {
      if (text.includes('<p id="settings_user_tokens_note">')) {
        this.isLoggedIn = true;
      }
    });
  }

  protected isLoginComplete(): boolean {
    return this.isLoggedIn;
  }

  protected async performBrowserFollowup(
    context: BrowserContext,
    _oldCredentials?: ApiCredentials,
    loginOptions: LoginOptions = {}
  ): Promise<ApiCredentials | null> {
    const page = context.pages()[0];
    if (!page) {
      throw new LoginFailedError('No page available in browser context.');
    }

    await page.goto(GITHUB_NEW_TOKEN_URL, { waitUntil: 'domcontentloaded' });

    // Add a note for the token
    const noteInput = page.locator('//*[@id="oauth_access_description"]');
    await noteInput.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
    await typeLikeHuman(page, noteInput, this.generateAppName());

    // Enable the requested scopes (all of them by default). Not every account
    // is offered every scope, so the ones actually enabled are kept track of.
    const enabledScopes: string[] = [];
    for (const scope of loginOptions.scopes ?? this.defaultScopes) {
      const checkbox = page.locator(`input[name="oauth_access[scopes][]"][value="${scope}"]`);
      if (await checkbox.isVisible()) {
        await checkbox.check();
        enabledScopes.push(scope);
      }
    }

    // Click the Generate Token button
    // Get me button with type="submit" that's somewhere under a form with id="new_oauth_access".
    const generateButton = page.locator('form#new_oauth_access button[type="submit"]');
    await generateButton.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
    const createdAt = Date.now();
    await generateButton.click();

    // Wait for the page to load and retrieve the generated token
    const tokenElement = page.locator('//*[@id="new-oauth-token"]');
    await tokenElement.waitFor({ timeout: DEFAULT_TIMEOUT_MS });

    const token = await tokenElement.textContent();
    if (token === null || token === '') {
      throw new LoginFailedError('Failed to extract token from GitHub.');
    }

    await page.close();

    const validUntil = new Date(createdAt + GITHUB_TOKEN_LIFETIME_MS).toISOString();
    return new AuthorizationBearer(token, validUntil, enabledScopes);
  }
}

export class Github extends Service {
  readonly name = 'github';
  readonly displayName = 'GitHub';
  readonly baseApiUrls = [
    'https://api.github.com/',
    'https://uploads.github.com/',
    GITHUB_GIT_OPERATION_URL_PATTERN,
  ] as const;
  readonly loginUrl = GITHUB_NEW_TOKEN_URL;
  readonly info =
    'https://docs.github.com/en/rest. ' +
    'A personal access token with broad permissions is created during login. ' +
    'To log in through a GitHub app or OAuth app instead (which also allows --system), prepare it first: ' +
    'latchkey auth prepare github \'{"clientId":"<id>","clientSecret":"<secret>"}\'. ' +
    'Unless the preparation also names a "redirectUri", the app has to list ' +
    'http://localhost/oauth2callback among its callback URLs. ' +
    'A "statePayload" in the preparation is passed along to the redirect URI in the OAuth state. ' +
    'A "repositoryId" in the preparation restricts the tokens of a GitHub app to that repository. ' +
    'The tokens of a GitHub app only reach the accounts it is installed on ' +
    '(see GET /user/installations).';

  readonly credentialCheckCurlArguments = [GITHUB_API_USER_URL] as const;

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`;
  }

  override adjustCredentials(apiCredentials: ApiCredentials, url: string): ApiCredentials {
    if (!GITHUB_GIT_OPERATION_URL_PATTERN.test(url) || isBasicAuth(apiCredentials)) {
      return apiCredentials;
    }
    const token = readGithubToken(apiCredentials);
    if (token === undefined) {
      throw new UnexpectedGithubCredentialsError();
    }
    return new GithubTokenBasicAuth(token);
  }

  override prepareFromJson(parsedJson: unknown): ApiCredentials {
    return buildPreparedCredentials(
      this.name,
      GithubAppPrepareInputSchema,
      parsedJson,
      ({ clientId, clientSecret, redirectUri, statePayload, repositoryId }) =>
        new OAuthCredentials(
          clientId,
          clientSecret,
          undefined,
          undefined,
          undefined,
          undefined,
          redirectUri,
          undefined,
          repositoryId === undefined ? undefined : { repository_id: repositoryId.toString() },
          statePayload
        )
    );
  }

  /**
   * The user access tokens of a GitHub app expire after hours; its refresh
   * tokens rotate. Those of an OAuth app last and have nothing to refresh.
   */
  override async refreshCredentials(
    apiCredentials: ApiCredentials
  ): Promise<ApiCredentials | null> {
    if (
      !(apiCredentials instanceof OAuthCredentials) ||
      apiCredentials.refreshToken === undefined
    ) {
      return null;
    }
    const tokens = await refreshAccessToken(
      GITHUB_TOKEN_ENDPOINT,
      apiCredentials.refreshToken,
      apiCredentials.clientId,
      apiCredentials.clientSecret
    );
    if (tokens === null) {
      return null;
    }
    return new OAuthCredentials(
      apiCredentials.clientId,
      apiCredentials.clientSecret,
      tokens.access_token,
      tokens.refresh_token ?? apiCredentials.refreshToken,
      expiryFromSecondsFromNow(tokens.expires_in),
      expiryFromSecondsFromNow(tokens.refresh_token_expires_in) ??
        apiCredentials.refreshTokenExpiresAt,
      apiCredentials.redirectUri,
      undefined,
      apiCredentials.tokenExchangeParameters,
      apiCredentials.statePayload
    );
  }

  override getSession(appNamePrefix: string): GithubServiceSession {
    return new GithubServiceSession(this, appNamePrefix);
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      this.credentialCheckCurlArguments,
      (responseBody) => {
        // The login is the stable GitHub handle; the e-mail is null unless the
        // user makes it public, so keying on it would be unreliable.
        const data = tryParseJson(responseBody) as { login?: string } | null;
        return data?.login ?? null;
      }
    );
  }
}

export const GITHUB = new Github();
