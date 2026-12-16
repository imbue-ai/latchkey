/**
 * Tests for the `mcp` login flow of registered services: what it
 * derives from its parameters, and what it adds to the service beyond the
 * browser login (the credential check and the token refresh).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  AuthorizationBearer,
  ApiCredentialStatus,
  OAuthCredentials,
} from '../src/apiCredentials/base.js';
import { resetAsyncSubprocessRunner, setAsyncSubprocessRunner } from '../src/curl.js';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import * as oauthUtils from '../src/oauthUtils.js';
import { LoginFailedError, PrepareInputInvalidError } from '../src/services/core/base.js';
import { LoginFlowParamsInvalidError } from '../src/services/core/loginFlows/base.js';
import { LOGIN_FLOWS, resolveLoginFlow } from '../src/services/core/loginFlows/registry.js';
import { McpLoginFlow } from '../src/services/core/loginFlows/mcp.js';
import { RegisteredService } from '../src/services/core/registered.js';
import {
  ClientRegistrationRefusedError,
  RemoteMcpSession,
} from '../src/services/core/remoteMcp.js';
import * as systemBrowser from '../src/systemBrowser.js';

const AUTHORIZATION_ENDPOINT = 'https://auth.example.com/authorize';
const PARAMS = {
  mcpEndpoint: 'https://mcp.example.com/mcp',
  tokenEndpoint: 'https://auth.example.com/token',
  registrationEndpoint: 'https://auth.example.com/register',
};
const { registrationEndpoint: _registrationEndpoint, ...PARAMS_WITHOUT_REGISTRATION } = PARAMS;
const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

function registerService(flow: McpLoginFlow): RegisteredService {
  return new RegisteredService('my-mcp', flow.baseApiUrl, {
    loginFlow: flow,
    loginUrl: AUTHORIZATION_ENDPOINT,
  });
}

describe('McpLoginFlow', () => {
  afterEach(() => {
    resetAsyncSubprocessRunner();
    vi.restoreAllMocks();
  });

  it('is available under the name --login-flow takes', () => {
    expect(LOGIN_FLOWS).toContain(McpLoginFlow);
    expect(resolveLoginFlow('mcp', PARAMS)).toBeInstanceOf(McpLoginFlow);
  });

  it('derives the base API URL from the MCP endpoint', () => {
    const flow = new McpLoginFlow(PARAMS);

    expect(flow.baseApiUrl).toBe('https://mcp.example.com/');
  });

  it('rejects parameters that are missing, malformed, or unknown', () => {
    const { tokenEndpoint: _dropped, ...withoutToken } = PARAMS;

    expect(() => new McpLoginFlow(withoutToken)).toThrow(LoginFlowParamsInvalidError);
    expect(() => new McpLoginFlow({ ...PARAMS, registrationEndpoint: 'not a url' })).toThrow(
      LoginFlowParamsInvalidError
    );
    expect(() => new McpLoginFlow({ ...PARAMS, mcpEndpoint: 'not a url' })).toThrow(
      LoginFlowParamsInvalidError
    );
    expect(
      () => new McpLoginFlow({ ...PARAMS, authorizationEndpoint: AUTHORIZATION_ENDPOINT })
    ).toThrow(LoginFlowParamsInvalidError);
    expect(() => new McpLoginFlow({ ...PARAMS, scopes: [''] })).toThrow(
      LoginFlowParamsInvalidError
    );
  });

  it('describes the login in terms of its endpoints', () => {
    const flow = new McpLoginFlow(PARAMS);

    const description = flow.describe(AUTHORIZATION_ENDPOINT);

    expect(description).toContain(PARAMS.registrationEndpoint);
    expect(description).toContain(AUTHORIZATION_ENDPOINT);
    expect(description).toContain(PARAMS.mcpEndpoint);
  });

  it('describes a login without a registration endpoint as using a prepared client', () => {
    const flow = new McpLoginFlow(PARAMS_WITHOUT_REGISTRATION);

    expect(flow.describe(AUTHORIZATION_ENDPOINT)).toContain('latchkey auth prepare');
  });

  it('hands the registered service a remote MCP session', () => {
    const service = registerService(new McpLoginFlow(PARAMS));

    expect(service.getSession!('latchkey')).toBeInstanceOf(RemoteMcpSession);
    expect(service.info).toContain(PARAMS.mcpEndpoint);
  });

  it('checks credentials with an MCP initialize request', async () => {
    const service = registerService(new McpLoginFlow(PARAMS));
    let observedArguments: readonly string[] = [];
    setAsyncSubprocessRunner((args) => {
      observedArguments = args;
      return Promise.resolve({ returncode: 0, stdout: Buffer.from('{}\n200'), stderr: '' });
    });

    expect(await service.checkApiCredentials(new AuthorizationBearer('token-1'))).toBe(
      ApiCredentialStatus.Valid
    );
    expect(observedArguments).toContain('Authorization: Bearer token-1');
    expect(observedArguments[observedArguments.length - 1]).toBe(PARAMS.mcpEndpoint);
    const payload = JSON.parse(observedArguments[observedArguments.indexOf('-d') + 1]!) as {
      method: string;
    };
    expect(payload.method).toBe('initialize');

    setAsyncSubprocessRunner(() =>
      Promise.resolve({ returncode: 0, stdout: Buffer.from('\n401'), stderr: '' })
    );
    expect(await service.checkApiCredentials(new AuthorizationBearer('stale'))).toBe(
      ApiCredentialStatus.Invalid
    );
  });

  it('refreshes the access token at the token endpoint, naming the MCP endpoint as the resource', async () => {
    const service = registerService(new McpLoginFlow(PARAMS));
    let observedArguments: readonly string[] = [];
    setAsyncSubprocessRunner((args) => {
      observedArguments = args;
      const body = JSON.stringify({ access_token: 'fresh', refresh_token: 'r2', expires_in: 3600 });
      return Promise.resolve({ returncode: 0, stdout: Buffer.from(body), stderr: '' });
    });

    const refreshed = (await service.refreshCredentials!(
      OAuthCredentials.fromJSON({
        objectType: 'oauth',
        clientId: 'client-1',
        clientSecret: '',
        accessToken: 'stale',
        refreshToken: 'r1',
        isClientDynamicallyRegistered: true,
      })
    )) as OAuthCredentials;

    expect(refreshed.accessToken).toBe('fresh');
    expect(refreshed.refreshToken).toBe('r2');
    expect(refreshed.clientId).toBe('client-1');
    expect(refreshed.toJSON().isClientDynamicallyRegistered).toBe(true);
    expect(observedArguments[observedArguments.length - 1]).toBe(PARAMS.tokenEndpoint);
    const body = new URLSearchParams(observedArguments[observedArguments.indexOf('-d') + 1]);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('r1');
    expect(body.get('resource')).toBe(PARAMS.mcpEndpoint);
  });

  it('does not refresh credentials that carry no refresh token', async () => {
    const service = registerService(new McpLoginFlow(PARAMS));

    expect(await service.refreshCredentials!(new AuthorizationBearer('t'))).toBeNull();
  });

  it('accepts a prepared redirect URI and client id via auth prepare', () => {
    const service = registerService(new McpLoginFlow(PARAMS));

    const prepared = service.prepareFromJson!({
      clientId: 'client-1',
      redirectUri: 'https://example.com/oauth-callback',
    });

    expect(prepared).toBeInstanceOf(OAuthCredentials);
    expect((prepared as OAuthCredentials).clientId).toBe('client-1');
    expect((prepared as OAuthCredentials).redirectUri).toBe('https://example.com/oauth-callback');
  });

  it('rejects invalid prepare input, naming the registered service', () => {
    const service = registerService(new McpLoginFlow(PARAMS));

    expect(() => service.prepareFromJson!({ redirectUri: 'not a url' })).toThrow(
      PrepareInputInvalidError
    );
    expect(() => service.prepareFromJson!({ redirectUri: 'not a url' })).toThrow(/my-mcp/);
  });

  it('accepts a Client ID Metadata Document URL as the client id', () => {
    const service = registerService(new McpLoginFlow(PARAMS_WITHOUT_REGISTRATION));

    const prepared = service.prepareFromJson!({
      clientId: 'https://example.com/oauth-client.json',
    }) as OAuthCredentials;

    expect(prepared.clientId).toBe('https://example.com/oauth-client.json');
  });

  it('requires a client id of a service without a registration endpoint', () => {
    const service = registerService(new McpLoginFlow(PARAMS_WITHOUT_REGISTRATION));

    expect(() =>
      service.prepareFromJson!({ redirectUri: 'https://example.com/oauth-callback' })
    ).toThrow(/clientId: required, because the service has no client registration endpoint/);
  });

  it('accepts input without a client id for a service with a registration endpoint', () => {
    const service = registerService(new McpLoginFlow(PARAMS));

    const prepared = service.prepareFromJson!({ statePayload: 'payload' }) as OAuthCredentials;

    expect(prepared.clientId).toBe('');
    expect(prepared.statePayload).toBe('payload');
  });

  it.each([
    ['is not https', 'http://example.com/oauth-client.json'],
    ['has no path', 'https://example.com'],
    ['has a fragment', 'https://example.com/oauth-client.json#fragment'],
    ['has credentials', 'https://user:password@example.com/oauth-client.json'],
    ['does not parse', 'https://'],
  ])('rejects a client id URL that %s', (_reason, clientId) => {
    const service = registerService(new McpLoginFlow(PARAMS));

    expect(() => service.prepareFromJson!({ clientId })).toThrow(PrepareInputInvalidError);
  });

  it('refuses to log in without a registration endpoint or a prepared client id', async () => {
    const service = registerService(new McpLoginFlow(PARAMS_WITHOUT_REGISTRATION));
    const openInSystemBrowser = vi
      .spyOn(systemBrowser, 'openInSystemBrowser')
      .mockResolvedValue(undefined);

    const login = service.getSession!('latchkey').login(
      new EncryptedStorage(TEST_ENCRYPTION_KEY),
      {},
      OAuthCredentials.prepared('', '', 'https://example.com/oauth-callback'),
      { systemBrowser: true }
    );

    await expect(login).rejects.toThrow(LoginFailedError);
    await expect(login).rejects.toThrow(/latchkey auth prepare my-mcp/);
    expect(openInSystemBrowser).not.toHaveBeenCalled();
  });

  it('reports a refused client registration without opening the browser', async () => {
    const service = registerService(new McpLoginFlow(PARAMS));
    const openInSystemBrowser = vi
      .spyOn(systemBrowser, 'openInSystemBrowser')
      .mockResolvedValue(undefined);
    let curlArguments: readonly string[] = [];
    setAsyncSubprocessRunner((args) => {
      curlArguments = args;
      return Promise.resolve({ returncode: 0, stdout: Buffer.from('Forbidden\n403'), stderr: '' });
    });

    const login = service.getSession!('latchkey').login(
      new EncryptedStorage(TEST_ENCRYPTION_KEY),
      {},
      undefined,
      { systemBrowser: true }
    );

    await expect(login).rejects.toThrow(ClientRegistrationRefusedError);
    await expect(login).rejects.toThrow(
      `OAuth client registration was refused by ${PARAMS.registrationEndpoint} (HTTP 403): Forbidden`
    );
    expect(curlArguments[curlArguments.length - 1]).toBe(PARAMS.registrationEndpoint);
    expect(openInSystemBrowser).not.toHaveBeenCalled();
  });

  it('logs in with a prepared Client ID Metadata Document URL instead of registering', async () => {
    const clientId = 'https://example.com/oauth-client.json';
    const redirectUri = 'https://example.com/oauth-callback';
    const statePayload = 'https://forward.example.com/callback';
    const service = registerService(new McpLoginFlow(PARAMS_WITHOUT_REGISTRATION));
    let authorizationUrl: URL | undefined;
    let forgedCallbackStatuses: readonly number[] = [];
    // Stands in for the user approving and the prepared redirect page
    // forwarding the code to the loopback port named in the state.
    vi.spyOn(systemBrowser, 'openInSystemBrowser').mockImplementation(async (url) => {
      authorizationUrl = new URL(url);
      const state = authorizationUrl.searchParams.get('state')!;
      const port = state.split('.').pop()!;
      // The callback server listens on whichever address family `localhost`
      // resolves to first; a browser tries both, and so does this.
      const requestCallback = (query: string) =>
        Promise.any(
          ['127.0.0.1', '[::1]'].map((host) =>
            fetch(`http://${host}:${port}/oauth2callback?${query}`)
          )
        );
      // Anything on the machine can reach the loopback callback; without the
      // state it is refused and the login keeps waiting for the real one.
      forgedCallbackStatuses = [
        (await requestCallback('code=forged')).status,
        (await requestCallback('code=forged&state=wrong')).status,
      ];
      await requestCallback(`code=code-1&state=${state}`);
    });
    const requestedUrls: string[] = [];
    let tokenRequestBody = new URLSearchParams();
    setAsyncSubprocessRunner((args) => {
      requestedUrls.push(args[args.length - 1]!);
      tokenRequestBody = new URLSearchParams(args[args.indexOf('-d') + 1]);
      const body = JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1' });
      return Promise.resolve({ returncode: 0, stdout: Buffer.from(body), stderr: '' });
    });

    const result = await service.getSession!('latchkey').login(
      new EncryptedStorage(TEST_ENCRYPTION_KEY),
      {},
      OAuthCredentials.prepared(clientId, '', redirectUri, statePayload),
      { systemBrowser: true }
    );

    const stateSegments = authorizationUrl?.searchParams.get('state')?.split('.') ?? [];
    expect(Buffer.from(stateSegments[1] ?? '', 'base64url').toString()).toBe(statePayload);
    expect(authorizationUrl?.searchParams.get('client_id')).toBe(clientId);
    expect(authorizationUrl?.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(forgedCallbackStatuses).toEqual([400, 400]);
    expect(tokenRequestBody.get('code')).toBe('code-1');
    expect(requestedUrls).toEqual([PARAMS.tokenEndpoint]);
    expect(tokenRequestBody.get('client_id')).toBe(clientId);
    expect(tokenRequestBody.get('redirect_uri')).toBe(redirectUri);
    expect(tokenRequestBody.has('client_secret')).toBe(false);
    const credentials = result.credentials as OAuthCredentials;
    expect(credentials.clientId).toBe(clientId);
    expect(credentials.accessToken).toBe('access-1');
    expect(credentials.redirectUri).toBe(redirectUri);
    expect(credentials.statePayload).toBe(statePayload);
  });

  const LOOPBACK_REDIRECT_URI = 'http://localhost:12345/oauth2callback';

  // Stands in for the user approving in the browser.
  function approveLoginInBrowser() {
    vi.spyOn(oauthUtils, 'startOAuthCallbackServer').mockResolvedValue({
      port: 12345,
      codePromise: Promise.resolve('code-1'),
      state: 'random-prefix.12345',
    });
    return vi.spyOn(systemBrowser, 'openInSystemBrowser').mockResolvedValue(undefined);
  }

  function answerRegistrationAndTokenRequests(): { url: string; body: string }[] {
    const requests: { url: string; body: string }[] = [];
    setAsyncSubprocessRunner((args) => {
      const url = args[args.length - 1]!;
      requests.push({ url, body: args[args.indexOf('-d') + 1]! });
      const stdout =
        url === PARAMS.registrationEndpoint
          ? '{"client_id":"new-client","client_secret":"new-secret"}\n201'
          : JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2' });
      return Promise.resolve({ returncode: 0, stdout: Buffer.from(stdout), stderr: '' });
    });
    return requests;
  }

  function loggedInCredentials(
    options: { redirectUri?: string; isClientDynamicallyRegistered?: boolean } = {}
  ): OAuthCredentials {
    return new OAuthCredentials(
      'old-client',
      'old-secret',
      'access-1',
      'refresh-1',
      undefined,
      undefined,
      options.redirectUri,
      undefined,
      undefined,
      undefined,
      options.isClientDynamicallyRegistered
    );
  }

  // The client an earlier login registered is tied to that login's local
  // port, and some servers refuse it on the new port this login gets.
  it('registers a new client when logging in again on a new loopback port', async () => {
    const service = registerService(new McpLoginFlow(PARAMS));
    const openInBrowser = approveLoginInBrowser();
    const requests = answerRegistrationAndTokenRequests();

    const result = await service.getSession!('latchkey').login(
      new EncryptedStorage(TEST_ENCRYPTION_KEY),
      {},
      loggedInCredentials({ isClientDynamicallyRegistered: true }),
      { systemBrowser: true }
    );

    expect(requests.map((request) => request.url)).toEqual([
      PARAMS.registrationEndpoint,
      PARAMS.tokenEndpoint,
    ]);
    const registration = JSON.parse(requests[0]!.body) as { redirect_uris: string[] };
    expect(registration.redirect_uris).toEqual([LOOPBACK_REDIRECT_URI]);
    const authorizationUrl = new URL(openInBrowser.mock.calls[0]![0]);
    expect(authorizationUrl.searchParams.get('client_id')).toBe('new-client');
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(LOOPBACK_REDIRECT_URI);
    const tokenRequestBody = new URLSearchParams(requests[1]!.body);
    expect(tokenRequestBody.get('client_id')).toBe('new-client');
    expect(tokenRequestBody.get('client_secret')).toBe('new-secret');
    expect(tokenRequestBody.get('redirect_uri')).toBe(LOOPBACK_REDIRECT_URI);
    const credentials = result.credentials as OAuthCredentials;
    expect(credentials.clientId).toBe('new-client');
    expect(credentials.clientSecret).toBe('new-secret');
    expect(credentials.isClientDynamicallyRegistered).toBe(true);
  });

  it.each([
    [
      'the redirect URI is a prepared one',
      new McpLoginFlow(PARAMS),
      loggedInCredentials({
        redirectUri: 'https://example.com/oauth-callback',
        isClientDynamicallyRegistered: true,
      }),
    ],
    [
      'the client was prepared and not yet logged in with',
      new McpLoginFlow(PARAMS),
      OAuthCredentials.prepared('old-client', ''),
    ],
    [
      'the client was prepared and already logged in with',
      new McpLoginFlow(PARAMS),
      loggedInCredentials({ isClientDynamicallyRegistered: false }),
    ],
    [
      'the credentials predate the record of who registered the client',
      new McpLoginFlow(PARAMS),
      loggedInCredentials(),
    ],
    [
      'there is no registration endpoint',
      new McpLoginFlow(PARAMS_WITHOUT_REGISTRATION),
      loggedInCredentials({ isClientDynamicallyRegistered: true }),
    ],
  ])('keeps the client when %s', async (_label, flow, oldCredentials) => {
    const openInBrowser = approveLoginInBrowser();
    const requests = answerRegistrationAndTokenRequests();

    const result = await registerService(flow).getSession!('latchkey').login(
      new EncryptedStorage(TEST_ENCRYPTION_KEY),
      {},
      oldCredentials,
      { systemBrowser: true }
    );

    expect(requests.map((request) => request.url)).toEqual([PARAMS.tokenEndpoint]);
    const authorizationUrl = new URL(openInBrowser.mock.calls[0]![0]);
    expect(authorizationUrl.searchParams.get('client_id')).toBe('old-client');
    const credentials = result.credentials as OAuthCredentials;
    expect(credentials.clientId).toBe('old-client');
    expect(credentials.isClientDynamicallyRegistered).toBe(
      oldCredentials.isClientDynamicallyRegistered === true
    );
  });

  it('leaves the capturing flows without a check, a refresh, or a preparation', () => {
    const service = new RegisteredService('my-service', 'https://app.example.com/api/', {
      loginUrl: 'https://app.example.com/login',
      loginFlow: resolveLoginFlow('cookie-capture', { cookieKeys: ['sessionid'] }),
    });

    expect('refreshCredentials' in service).toBe(false);
    expect('prepareFromJson' in service).toBe(false);
    expect(service.credentialCheckCurlArguments).toEqual([]);
  });
});
