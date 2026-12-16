/**
 * Shared implementation for services that are remote MCP servers.
 *
 * A remote MCP server (Streamable HTTP transport) is, from latchkey's point of
 * view, just a JSON-RPC-over-HTTP API protected by OAuth 2.1: the client
 * registers itself dynamically (RFC 7591), sends the user through the
 * authorization code flow with PKCE and then calls the endpoint with a bearer
 * token. Every such server is described by the same handful of URLs, so one
 * implementation serves them all; the first of them was Notion's, whose
 * connector this generalizes.
 */

import type { Browser, BrowserContext, Response } from 'playwright';
import { type ApiCredentials, OAuthCredentials } from '../../apiCredentials/base.js';
import {
  DEFAULT_ACCOUNT,
  fetchAccountFromEndpoint,
  tryParseJson,
} from '../../apiCredentials/account.js';
import { runCapturedAsync } from '../../curl.js';
import type { EncryptedStorage } from '../../encryptedStorage.js';
import {
  buildLoopbackRedirectUri,
  exchangeCodeForTokens,
  generateCodeChallenge,
  generateCodeVerifier,
  readRedirectUriOverride,
  readStatePayload,
  refreshAccessToken,
  startOAuthCallbackServer,
  type OAuthTokenResponse,
  resolveGrantedScopes,
} from '../../oauthUtils.js';
import type { BrowserLaunchOptions } from '../../playwrightUtils.js';
import {
  Service,
  ServiceSession,
  type LoginOptions,
  type LoginResult,
  LoginFailedError,
  DynamicClientPrepareInputSchema,
  buildDynamicClientPreparation,
  buildPreparedCredentials,
} from './base.js';
import { withOAuthLoginBrowser } from './oauthLoginBrowser.js';

/**
 * The OAuth 2.1 authorization server in front of an MCP server, as published
 * in its `/.well-known/oauth-authorization-server` metadata (RFC 8414). The
 * MCP server names that authorization server in its own protected resource
 * metadata (RFC 9728, `/.well-known/oauth-protected-resource`).
 */
export interface RemoteMcpOAuthEndpoints {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  /**
   * Dynamic client registration (RFC 7591). Absent for a server that has
   * none, whose login then needs a client id prepared in advance: a Client ID
   * Metadata Document URL, or the id of a client registered by hand.
   */
  readonly registrationEndpoint?: string;
}

/**
 * A remote MCP server and how to obtain a token for it: everything the login
 * and the refresh need, and nothing that only a service has (a name, notes).
 * Shared by the built-in services and the `mcp` login flow of
 * user-registered ones.
 */
export interface RemoteMcpConnection {
  /** The Streamable HTTP endpoint JSON-RPC messages are POSTed to. */
  readonly mcpEndpoint: string;
  readonly oauth: RemoteMcpOAuthEndpoints;
  /**
   * The scopes to ask for. Left empty for the many servers that have none and
   * grant whatever the user consents to; set for those whose metadata lists
   * `scopes_supported` or whose 401 challenge names a `scope`.
   */
  readonly scopes?: readonly string[];
  /**
   * Whether the token endpoint hands out a refresh token alongside the access
   * token. Left at the default for the usual case; false for a server that is
   * known to issue access tokens only, whose login would otherwise be
   * refused for want of a refresh token.
   */
  readonly issuesRefreshTokens?: boolean;
}

export interface RemoteMcpServiceDefinition extends RemoteMcpConnection {
  readonly name: string;
  readonly displayName: string;
  /** Developer notes, see {@link Service.info}. */
  readonly info: string;
  /**
   * URL prefixes (or patterns) of the API besides the MCP endpoint's own
   * origin, e.g. the regional hosts of a server that is deployed per region.
   * Login always goes through `mcpEndpoint`; a token obtained elsewhere (or
   * stored by hand) is injected into calls to any of these.
   */
  readonly additionalBaseApiUrls?: readonly (string | RegExp)[];
}

/** The base API URL an MCP endpoint implies: its origin, as a prefix. */
export function baseApiUrlOfMcpEndpoint(mcpEndpoint: string): string {
  return `${new URL(mcpEndpoint).origin}/`;
}

// `buildAuthorizationState` lives in `oauthUtils.ts` so non-MCP OAuth services
// (e.g. Dropbox) can share the same loopback-port-in-state bounce contract.
// Re-exported here for existing callers.
export { buildAuthorizationState } from '../../oauthUtils.js';

/**
 * The RFC 7591 registration request for a public client (no secret, PKCE
 * instead) that receives authorization codes at `redirectUri`.
 */
export function buildClientRegistrationBody(
  redirectUri: string,
  clientName: string,
  scopes: readonly string[]
): Record<string, unknown> {
  return {
    client_name: clientName,
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(scopes.length > 0 ? { scope: scopes.join(' ') } : {}),
  };
}

export interface AuthorizationRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly scopes: readonly string[];
  /** The MCP endpoint the token is for (RFC 8707 `resource`). */
  readonly resource: string;
}

/**
 * The authorization URL to send the user to. The `resource` parameter names
 * the MCP server the token is meant for, as the MCP authorization spec
 * requires of clients; servers that do not pin tokens to an audience ignore
 * it, as RFC 6749 §3.1 tells them to.
 */
export function buildAuthorizationUrl(
  authorizationEndpoint: string,
  request: AuthorizationRequest
): string {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set('client_id', request.clientId);
  url.searchParams.set('redirect_uri', request.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('code_challenge', request.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', request.state);
  url.searchParams.set('resource', request.resource);
  if (request.scopes.length > 0) {
    url.searchParams.set('scope', request.scopes.join(' '));
  }
  return url.toString();
}

/**
 * Curl arguments for a single JSON-RPC request to an MCP endpoint. MCP
 * Streamable HTTP requires clients to advertise both JSON and SSE acceptance
 * (spec 2025-06-18 §Sending Messages, item 2); servers answer HTTP 406
 * otherwise.
 */
export function buildMcpRequestCurlArguments(
  mcpEndpoint: string,
  message: Record<string, unknown>
): readonly string[] {
  return [
    '-X',
    'POST',
    '-H',
    'Content-Type: application/json',
    '-H',
    'Accept: application/json, text/event-stream',
    '-d',
    JSON.stringify(message),
    mcpEndpoint,
  ];
}

/**
 * The `initialize` request, which every MCP server answers and which needs no
 * session, so it doubles as the credential check: the server rejects it with
 * HTTP 401 when the bearer token is missing or stale.
 */
export function buildMcpInitializeCurlArguments(mcpEndpoint: string): readonly string[] {
  return buildMcpRequestCurlArguments(mcpEndpoint, {
    jsonrpc: '2.0',
    method: 'initialize',
    id: 1,
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'latchkey', version: '1' },
    },
  });
}

/**
 * Parse an MCP Streamable HTTP response body: either a plain JSON-RPC message
 * or an SSE stream whose `data:` lines carry JSON-RPC messages (the last
 * parseable one wins, which is the response to our request).
 */
export function parseMcpResponseBody(body: string): unknown {
  const trimmed = body.trim();
  if (trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':')) {
    let lastParsedMessage: unknown = null;
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('data:')) {
        const parsed = tryParseJson(line.slice('data:'.length).trim());
        if (parsed !== null) {
          lastParsedMessage = parsed;
        }
      }
    }
    return lastParsedMessage;
  }
  return tryParseJson(trimmed);
}

/**
 * The text content parts of a `tools/call` result, in order. Empty when the
 * body is not a successful tool result (an error, an SSE stream without one,
 * garbage).
 */
export function extractMcpToolResultTexts(responseBody: string): readonly string[] {
  const message = parseMcpResponseBody(responseBody) as {
    result?: { content?: readonly { type?: string; text?: string }[] };
  } | null;
  const content = message?.result?.content;
  if (!Array.isArray(content)) {
    return [];
  }
  return (content as readonly { type?: string; text?: string }[]).flatMap((part) =>
    part.type === 'text' && typeof part.text === 'string' ? [part.text] : []
  );
}

/**
 * Determine the account behind the credentials by calling an identity-revealing
 * MCP tool: a single stateless `tools/call` (no `initialize` handshake, which
 * the servers this is used with do not insist on) whose text results are
 * handed to `parseAccount` one by one until one yields an account. The shared
 * implementation behind the remote MCP services' `getAccount()`.
 */
export function fetchAccountFromMcpTool(
  apiCredentials: ApiCredentials,
  mcpEndpoint: string,
  toolName: string,
  toolArguments: Record<string, unknown>,
  parseAccount: (toolResultText: string) => string | null
): Promise<string | null> {
  return fetchAccountFromEndpoint(
    apiCredentials,
    buildMcpRequestCurlArguments(mcpEndpoint, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: toolArguments },
    }),
    (responseBody) => {
      for (const text of extractMcpToolResultTexts(responseBody)) {
        const account = parseAccount(text);
        if (account !== null) {
          return account;
        }
      }
      return null;
    }
  );
}

export interface ClientRegistrationResponse {
  client_id: string;
  /**
   * Some servers hand a secret even to a client that registered as public
   * (`token_endpoint_auth_method: none`) and then expect it at the token
   * endpoint. It is kept and sent back when present; the usual public client
   * has none.
   */
  client_secret: string;
}

const MAXIMUM_REPORTED_RESPONSE_BODY_LENGTH = 500;

/**
 * The authorization server refused to register latchkey as an OAuth client
 * (RFC 7591): it answered HTTP 401 or 403, or with an RFC 7591 error body.
 * Some servers publish a registration endpoint but only accept the clients on
 * an allowlist of their own. Running the login again fails the same way, which
 * is what sets this apart from a {@link ClientRegistrationFailedError}.
 *
 * The message always starts with `OAuth client registration was refused by`,
 * for callers that only see the command's output.
 */
export class ClientRegistrationRefusedError extends LoginFailedError {
  readonly registrationEndpoint: string;
  readonly httpStatusCode: number;

  constructor(registrationEndpoint: string, httpStatusCode: number, detail: string) {
    super(
      `OAuth client registration was refused by ${registrationEndpoint} ` +
        `(HTTP ${httpStatusCode.toString()}): ${detail}`
    );
    this.name = 'ClientRegistrationRefusedError';
    this.registrationEndpoint = registrationEndpoint;
    this.httpStatusCode = httpStatusCode;
  }
}

/**
 * The client registration request was answered with an HTTP error that is not
 * a refusal (a server error, rate limiting, an error page), so trying again
 * later may well succeed.
 *
 * The message always starts with `OAuth client registration failed at`, for
 * callers that only see the command's output.
 */
export class ClientRegistrationFailedError extends LoginFailedError {
  readonly registrationEndpoint: string;
  readonly httpStatusCode: number;

  constructor(registrationEndpoint: string, httpStatusCode: number, detail: string) {
    super(
      `OAuth client registration failed at ${registrationEndpoint} ` +
        `(HTTP ${httpStatusCode.toString()}): ${detail}`
    );
    this.name = 'ClientRegistrationFailedError';
    this.registrationEndpoint = registrationEndpoint;
    this.httpStatusCode = httpStatusCode;
  }
}

function describeRegistrationResponseBody(body: string): string {
  const trimmed = body.trim();
  if (trimmed === '') {
    return '(empty response)';
  }
  return trimmed.length > MAXIMUM_REPORTED_RESPONSE_BODY_LENGTH
    ? `${trimmed.slice(0, MAXIMUM_REPORTED_RESPONSE_BODY_LENGTH)}...`
    : trimmed;
}

/**
 * Interpret the authorization server's answer to a client registration
 * request, telling a refusal apart from a failure worth retrying.
 */
export function parseClientRegistrationResponse(
  registrationEndpoint: string,
  httpStatusCode: number,
  body: string
): ClientRegistrationResponse {
  const parsed = tryParseJson(body);
  const response: Partial<ClientRegistrationResponse> & {
    error?: unknown;
    error_description?: unknown;
  } = parsed !== null && typeof parsed === 'object' ? parsed : {};
  const isSuccess = httpStatusCode >= 200 && httpStatusCode < 300;

  if (isSuccess && typeof response.client_id === 'string' && response.client_id !== '') {
    return {
      client_id: response.client_id,
      client_secret: typeof response.client_secret === 'string' ? response.client_secret : '',
    };
  }

  // A server error or rate limiting is not a verdict on the client, whatever
  // the body says.
  const isTransient = httpStatusCode >= 500 || httpStatusCode === 429;
  const errorCode = typeof response.error === 'string' ? response.error : null;
  if (!isTransient && (errorCode !== null || httpStatusCode === 401 || httpStatusCode === 403)) {
    const errorDescription =
      typeof response.error_description === 'string' ? response.error_description : null;
    const detail =
      errorCode === null
        ? describeRegistrationResponseBody(body)
        : [errorCode, errorDescription].filter((part) => part !== null).join(': ');
    throw new ClientRegistrationRefusedError(registrationEndpoint, httpStatusCode, detail);
  }
  if (!isSuccess) {
    throw new ClientRegistrationFailedError(
      registrationEndpoint,
      httpStatusCode,
      describeRegistrationResponseBody(body)
    );
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new LoginFailedError(
      `Failed to parse client registration response: ${describeRegistrationResponseBody(body)}`
    );
  }
  throw new LoginFailedError(
    `Client registration response missing client_id: ${describeRegistrationResponseBody(body)}`
  );
}

interface ResolvedClient {
  readonly client: ClientRegistrationResponse;
  readonly isDynamicallyRegistered: boolean;
}

async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  clientName: string,
  scopes: readonly string[]
): Promise<ClientRegistrationResponse> {
  const result = await runCapturedAsync(
    [
      '-s',
      '-w',
      '\n%{http_code}',
      '-X',
      'POST',
      '-H',
      'Content-Type: application/json',
      '-d',
      JSON.stringify(buildClientRegistrationBody(redirectUri, clientName, scopes)),
      registrationEndpoint,
    ],
    30
  );

  if (result.returncode !== 0) {
    throw new LoginFailedError(`Failed to register OAuth client: ${result.stderr}`);
  }

  // The `-w '\n%{http_code}'` above appends the status code as the final
  // line, so the body is everything before the last newline.
  const separatorIndex = result.stdout.lastIndexOf('\n');
  const httpStatusCode = Number(result.stdout.slice(separatorIndex + 1).trim());
  const body = separatorIndex === -1 ? '' : result.stdout.slice(0, separatorIndex);
  return parseClientRegistrationResponse(registrationEndpoint, httpStatusCode, body);
}

/**
 * Browser login session for a remote MCP server: dynamic client registration,
 * then the OAuth authorization code flow with PKCE, in whichever browser
 * `withOAuthLoginBrowser` provides. `login()` is overridden wholesale, as the
 * base template's static loginUrl + response-watching model does not fit a
 * per-session authorize URL with a loopback callback.
 *
 * The session is told where to connect rather than asking its service, so that
 * a user-registered service (which knows nothing about MCP itself) can run one
 * through the `mcp` login flow.
 */
export class RemoteMcpSession extends ServiceSession {
  private readonly connection: RemoteMcpConnection;
  private readonly accountFromTokenResponse: (tokens: OAuthTokenResponse) => string;

  constructor(
    service: Service,
    appNamePrefix: string,
    connection: RemoteMcpConnection,
    accountFromTokenResponse: (tokens: OAuthTokenResponse) => string
  ) {
    super(service, appNamePrefix);
    this.connection = connection;
    this.accountFromTokenResponse = accountFromTokenResponse;
  }

  onResponse(_response: Response): void {
    // Not used — login detection is via the OAuth callback, not response inspection.
  }

  protected isLoginComplete(): boolean {
    // Not used — login() is overridden entirely.
    return false;
  }

  protected finalizeCredentials(
    _browser: Browser,
    _context: BrowserContext,
    _oldCredentials?: ApiCredentials
  ): Promise<ApiCredentials | null> {
    // Not used — login() is overridden entirely.
    return Promise.resolve(null);
  }

  override readonly supportsSystemBrowser = true;

  /**
   * The client to log in with: a prepared one, the one an earlier login
   * registered when it still fits this login's redirect URI, or a newly
   * registered one.
   */
  private async resolveClient(
    oldCredentials: ApiCredentials | undefined,
    redirectUri: string
  ): Promise<ResolvedClient> {
    const { registrationEndpoint } = this.connection.oauth;
    if (oldCredentials instanceof OAuthCredentials && oldCredentials.clientId) {
      const isDynamicallyRegistered = oldCredentials.isClientDynamicallyRegistered === true;
      // Credentials only ever hold a redirect URI that was prepared; the
      // loopback one a login falls back to is not stored.
      const hasPreparedRedirectUri = oldCredentials.redirectUri !== undefined;
      // Without a prepared redirect URI, a login listens on a local port and
      // registers its client for that port. Each login gets a new port, and
      // some servers (e.g. Buildkite) refuse a client on another port. So a
      // client that an earlier login registered for its port is replaced. A
      // prepared client is the user's choice and is never replaced.
      const isRegisteredForAnotherPort = isDynamicallyRegistered && !hasPreparedRedirectUri;
      if (!isRegisteredForAnotherPort || registrationEndpoint === undefined) {
        return {
          client: {
            client_id: oldCredentials.clientId,
            client_secret: oldCredentials.clientSecret,
          },
          isDynamicallyRegistered,
        };
      }
    }
    if (registrationEndpoint === undefined) {
      throw new LoginFailedError(
        `Service '${this.service.name}' has no client registration endpoint, so it needs ` +
          `an OAuth client id prepared before logging in: latchkey auth prepare ` +
          `${this.service.name} '{"clientId": "<client id or metadata document URL>"}'`
      );
    }
    const client = await registerClient(
      registrationEndpoint,
      redirectUri,
      // Just the app name: `client_name` is a display label (RFC 7591
      // §2) that the consent screen shows to the user, and uniqueness
      // is the job of the `client_id` the server hands back.
      this.appNamePrefix,
      this.connection.scopes ?? []
    );
    return { client, isDynamicallyRegistered: true };
  }

  override async login(
    encryptedStorage: EncryptedStorage,
    launchOptions: BrowserLaunchOptions = {},
    oldCredentials?: ApiCredentials,
    loginOptions: LoginOptions = {}
  ): Promise<LoginResult> {
    const { mcpEndpoint, oauth, scopes, issuesRefreshTokens } = this.connection;

    return withOAuthLoginBrowser(encryptedStorage, launchOptions, loginOptions, async (browser) => {
      const { port, codePromise, state } = await startOAuthCallbackServer(
        browser.closeSignal,
        undefined,
        { validateState: true, statePayload: readStatePayload(oldCredentials) }
      );
      // A prepared redirect URI wins over the loopback one; the page it
      // serves forwards the authorization result (state included) to the
      // loopback callback, whose port it reads out of the state.
      const redirectUriOverride = readRedirectUriOverride(oldCredentials);
      const redirectUri = redirectUriOverride ?? buildLoopbackRedirectUri(port);

      const { client, isDynamicallyRegistered } = await this.resolveClient(
        oldCredentials,
        redirectUri
      );
      const clientId = client.client_id;

      const codeVerifier = generateCodeVerifier();
      const authorizationUrl = buildAuthorizationUrl(oauth.authorizationEndpoint, {
        clientId,
        redirectUri,
        codeChallenge: generateCodeChallenge(codeVerifier),
        state,
        scopes: scopes ?? [],
        resource: mcpEndpoint,
      });
      await browser.open(authorizationUrl);

      const code = await codePromise;

      const tokens = await exchangeCodeForTokens(
        oauth.tokenEndpoint,
        code,
        clientId,
        client.client_secret,
        redirectUri,
        codeVerifier,
        { resource: mcpEndpoint },
        { refreshTokenRequired: issuesRefreshTokens ?? true }
      );

      const credentials = new OAuthCredentials(
        clientId,
        client.client_secret,
        tokens.access_token,
        tokens.refresh_token,
        accessTokenExpiresAtFrom(tokens),
        undefined,
        // Carried over so that a re-login reuses the prepared redirect URI
        // alongside the prepared client id.
        redirectUriOverride,
        resolveGrantedScopes(scopes ?? [], tokens.scope),
        undefined,
        readStatePayload(oldCredentials),
        isDynamicallyRegistered
      );

      return {
        credentials,
        account:
          (await this.service.getAccount?.(credentials)) ?? this.accountFromTokenResponse(tokens),
      };
    });
  }
}

/**
 * Whether a client id is acceptable to prepare. One that is an http(s) URL is
 * a Client ID Metadata Document URL, which the authorization server fetches
 * and so has to be https, with a path, and without a fragment or credentials.
 * Anything else is the opaque id of a client registered by hand.
 */
export function isAcceptableClientId(clientId: string): boolean {
  if (!/^https?:\/\//i.test(clientId)) {
    return true;
  }
  if (!URL.canParse(clientId)) {
    return false;
  }
  const url = new URL(clientId);
  return (
    url.protocol === 'https:' &&
    url.pathname !== '/' &&
    url.hash === '' &&
    url.username === '' &&
    url.password === ''
  );
}

/**
 * The prepare schema of a remote MCP service. A client id is optional only
 * when login can register a client itself, which takes a registration
 * endpoint.
 */
function buildRemoteMcpClientPrepareInputSchema(registrationEndpoint: string | undefined) {
  return DynamicClientPrepareInputSchema.refine(
    (input) => input.clientId === undefined || isAcceptableClientId(input.clientId),
    {
      path: ['clientId'],
      message:
        'a client id that is a URL must be a Client ID Metadata Document URL: ' +
        'https://, with a path, and without a fragment or credentials',
    }
  ).refine((input) => input.clientId !== undefined || registrationEndpoint !== undefined, {
    path: ['clientId'],
    message: 'required, because the service has no client registration endpoint',
  });
}

/**
 * When the access token expires, as an ISO timestamp; unknown when the server
 * did not say (`expires_in` is optional in RFC 6749 §5.1).
 */
function accessTokenExpiresAtFrom(tokens: OAuthTokenResponse): string | undefined {
  // The typed field is required, but the response is parsed from arbitrary
  // JSON and the field is in fact optional in the protocol.
  const expiresIn = (tokens as { expires_in?: unknown }).expires_in;
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) {
    return undefined;
  }
  return new Date(Date.now() + expiresIn * 1000).toISOString();
}

/**
 * Refresh the access token at the connection's token endpoint. Null when the
 * credentials carry no refresh token, or when the server refuses the refresh.
 *
 * Takes only the part of a connection a refresh needs: the `mcp` login
 * flow learns the authorization endpoint from its service at login time, and
 * refreshes without it.
 */
export async function refreshRemoteMcpCredentials(
  connection: {
    readonly mcpEndpoint: string;
    readonly oauth: Pick<RemoteMcpOAuthEndpoints, 'tokenEndpoint'>;
  },
  apiCredentials: ApiCredentials
): Promise<ApiCredentials | null> {
  if (!(apiCredentials instanceof OAuthCredentials) || !apiCredentials.refreshToken) {
    return null;
  }

  const tokens = await refreshAccessToken(
    connection.oauth.tokenEndpoint,
    apiCredentials.refreshToken,
    apiCredentials.clientId,
    apiCredentials.clientSecret,
    { resource: connection.mcpEndpoint }
  );
  if (tokens === null) {
    return null;
  }

  return new OAuthCredentials(
    apiCredentials.clientId,
    apiCredentials.clientSecret,
    tokens.access_token,
    tokens.refresh_token ?? apiCredentials.refreshToken,
    accessTokenExpiresAtFrom(tokens),
    apiCredentials.refreshTokenExpiresAt,
    apiCredentials.redirectUri,
    apiCredentials.scopes,
    apiCredentials.tokenExchangeParameters,
    apiCredentials.statePayload,
    apiCredentials.isClientDynamicallyRegistered
  );
}

/**
 * Accepts an OAuth client id to reuse instead of registering a new client,
 * and/or the redirect URI to use — prepared in advance via `latchkey auth
 * prepare` and stored as token-less OAuth credentials until login (see
 * `DynamicClientPrepareInputSchema`). The client id may be a Client ID
 * Metadata Document URL, and is required of a service without a registration
 * endpoint.
 */
export function prepareRemoteMcpClient(
  serviceName: string,
  parsedJson: unknown,
  registrationEndpoint: string | undefined
): ApiCredentials {
  return buildPreparedCredentials(
    serviceName,
    buildRemoteMcpClientPrepareInputSchema(registrationEndpoint),
    parsedJson,
    buildDynamicClientPreparation
  );
}

/**
 * A service that is a remote MCP server behind OAuth 2.1 with dynamic client
 * registration. Instantiated directly from a definition for the common case;
 * subclassed by servers that can tell which account a token belongs to.
 */
export class RemoteMcpService extends Service {
  readonly definition: RemoteMcpServiceDefinition;
  readonly name: string;
  readonly displayName: string;
  readonly baseApiUrls: readonly (string | RegExp)[];
  readonly loginUrl: string;
  readonly info: string;
  readonly credentialCheckCurlArguments: readonly string[];

  constructor(definition: RemoteMcpServiceDefinition) {
    super();
    this.definition = definition;
    this.name = definition.name;
    this.displayName = definition.displayName;
    this.baseApiUrls = [
      baseApiUrlOfMcpEndpoint(definition.mcpEndpoint),
      ...(definition.additionalBaseApiUrls ?? []),
    ];
    this.loginUrl = definition.oauth.authorizationEndpoint;
    this.info = definition.info;
    this.credentialCheckCurlArguments = buildMcpInitializeCurlArguments(definition.mcpEndpoint);
  }

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`;
  }

  override prepareFromJson(parsedJson: unknown): ApiCredentials {
    return prepareRemoteMcpClient(
      this.name,
      parsedJson,
      this.definition.oauth.registrationEndpoint
    );
  }

  /**
   * The account to store a fresh login under when `getAccount` has nothing to
   * say, derived from whatever identity the token response happens to carry.
   * Most servers carry none, hence the default account.
   */
  accountFromTokenResponse(_tokens: OAuthTokenResponse): string {
    return DEFAULT_ACCOUNT;
  }

  override getSession(appNamePrefix: string): RemoteMcpSession {
    return new RemoteMcpSession(this, appNamePrefix, this.definition, (tokens) =>
      this.accountFromTokenResponse(tokens)
    );
  }

  override refreshCredentials(apiCredentials: ApiCredentials): Promise<ApiCredentials | null> {
    return refreshRemoteMcpCredentials(this.definition, apiCredentials);
  }
}
