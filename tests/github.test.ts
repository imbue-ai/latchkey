import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GITHUB,
  GithubTokenBasicAuth,
  UnexpectedGithubCredentialsError,
} from '../src/services/github.js';
import {
  AuthorizationBearer,
  OAuthCredentials,
  RawCurlCredentials,
} from '../src/apiCredentials/base.js';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import { ErrorCodes } from '../src/errorMessages.js';
import { BUILTIN_SERVICE_REGISTRY } from './builtinServiceRegistry.js';
import {
  LoginScopesNotSupportedError,
  PrepareInputInvalidError,
  ScopesNotGrantedError,
  SystemBrowserLoginNotSupportedError,
  type LoginOptions,
  type Service,
} from '../src/services/core/base.js';
import * as curl from '../src/curl.js';
import * as oauthUtils from '../src/oauthUtils.js';
import * as systemBrowser from '../src/systemBrowser.js';

const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

afterEach(() => {
  vi.restoreAllMocks();
});

function primaryServiceForUrl(url: string): Service | null {
  return BUILTIN_SERVICE_REGISTRY.getByUrl(url);
}

describe('Github URL matching', () => {
  it('matches the REST API host', () => {
    expect(primaryServiceForUrl('https://api.github.com/user')).toBe(GITHUB);
    expect(primaryServiceForUrl('https://uploads.github.com/anything')).toBe(GITHUB);
  });

  it('matches git smart-HTTP operation URLs', () => {
    expect(
      primaryServiceForUrl('https://github.com/owner/repo.git/info/refs?service=git-upload-pack')
    ).toBe(GITHUB);
    expect(primaryServiceForUrl('https://github.com/owner/repo/info/refs')).toBe(GITHUB);
    expect(primaryServiceForUrl('https://github.com/owner/repo.git/git-upload-pack')).toBe(GITHUB);
    expect(primaryServiceForUrl('https://github.com/owner/repo/git-receive-pack')).toBe(GITHUB);
  });

  it('does not match repository web pages or website routes', () => {
    expect(primaryServiceForUrl('https://github.com/owner/repo')).toBeNull();
    expect(primaryServiceForUrl('https://github.com/owner/repo/issues/1')).toBeNull();
    expect(primaryServiceForUrl('https://github.com/settings/tokens')).toBeNull();
    expect(primaryServiceForUrl('https://github.com/owner')).toBeNull();
    expect(primaryServiceForUrl('https://example.com/owner/repo.git/info/refs')).toBeNull();
  });
});

describe('Github.adjustCredentials', () => {
  it('leaves API credentials untouched', () => {
    const bearer = new AuthorizationBearer('token-123');
    const adjusted = GITHUB.adjustCredentials(bearer, 'https://api.github.com/user');
    expect(adjusted).toBe(bearer);
  });

  it('leaves credentials untouched for repository web pages', () => {
    const bearer = new AuthorizationBearer('token-123');
    const adjusted = GITHUB.adjustCredentials(bearer, 'https://github.com/owner/repo');
    expect(adjusted).toBe(bearer);
  });

  it('converts bearer credentials to basic auth for git operation URLs', async () => {
    const bearer = new AuthorizationBearer('token-123');
    const adjusted = GITHUB.adjustCredentials(
      bearer,
      'https://github.com/owner/repo.git/info/refs'
    );
    expect(adjusted).toBeInstanceOf(GithubTokenBasicAuth);

    const args = await adjusted.injectIntoCurlCall(['https://github.com/owner/repo.git']);
    expect(args).toEqual(['-u', 'x-access-token:token-123', 'https://github.com/owner/repo.git']);
  });

  it('converts the tokens of a GitHub app login to basic auth for git operation URLs', async () => {
    const adjusted = GITHUB.adjustCredentials(
      new OAuthCredentials('client-id', 'client-secret', 'ghu_access'),
      'https://github.com/owner/repo.git/info/refs'
    );

    const args = await adjusted.injectIntoCurlCall(['https://github.com/owner/repo.git']);
    expect(args).toEqual(['-u', 'x-access-token:ghu_access', 'https://github.com/owner/repo.git']);
  });

  it.each([
    [['-H', 'Authorization: Bearer ghp_pasted']],
    [['-H', 'authorization: token ghp_pasted']],
    [['-HAuthorization: Bearer ghp_pasted']],
    [['-H', 'Accept: application/vnd.github+json', '-H', 'Authorization: Bearer ghp_pasted']],
  ])(
    'converts the token set with %j to basic auth for git operation URLs',
    async (curlArguments) => {
      const adjusted = GITHUB.adjustCredentials(
        new RawCurlCredentials(curlArguments),
        'https://github.com/owner/repo.git/info/refs?service=git-upload-pack'
      );

      const args = await adjusted.injectIntoCurlCall(['https://github.com/owner/repo.git']);
      expect(args).toEqual([
        '-u',
        'x-access-token:ghp_pasted',
        'https://github.com/owner/repo.git',
      ]);
    }
  );

  it('leaves a username and token untouched for git operation URLs', () => {
    const raw = new RawCurlCredentials(['-u', 'octocat:ghp_pasted']);
    expect(
      GITHUB.adjustCredentials(raw, 'https://github.com/owner/repo.git/git-receive-pack')
    ).toBe(raw);
  });

  it('throws for a prepared GitHub app that was never logged in with', () => {
    expect(() =>
      GITHUB.adjustCredentials(
        OAuthCredentials.prepared('client-id', 'client-secret'),
        'https://github.com/owner/repo.git/git-upload-pack'
      )
    ).toThrow(UnexpectedGithubCredentialsError);
  });

  it.each([
    [['-H', 'X-Custom: 1']],
    [['-H', 'Authorization: Bearer one', '-H', 'Authorization: Bearer two']],
    [['--not-a-curl-option']],
  ])('throws for git operation URLs when %j holds no usable token', (curlArguments) => {
    const raw = new RawCurlCredentials(curlArguments);
    expect(() =>
      GITHUB.adjustCredentials(raw, 'https://github.com/owner/repo.git/git-upload-pack')
    ).toThrow(UnexpectedGithubCredentialsError);
  });
});

describe('Github.prepareFromJson', () => {
  it('stores a GitHub app as token-less OAuth credentials', () => {
    const prepared = GITHUB.prepareFromJson({
      clientId: 'Iv1.abc',
      clientSecret: 'secret',
      redirectUri: 'https://example.com/callback',
      statePayload: 'payload',
    });

    expect(prepared).toEqual(
      OAuthCredentials.prepared('Iv1.abc', 'secret', 'https://example.com/callback', 'payload')
    );
  });

  it('keeps a repository id for the code exchange', () => {
    const prepared = GITHUB.prepareFromJson({
      clientId: 'Iv1.abc',
      clientSecret: 'secret',
      repositoryId: 1296269,
    }) as OAuthCredentials;

    expect(prepared.tokenExchangeParameters).toEqual({ repository_id: '1296269' });
    expect(OAuthCredentials.fromJSON(prepared.toJSON())).toEqual(prepared);
  });

  it.each([
    ['a missing secret', { clientId: 'Iv1.abc' }],
    ['a repository name', { clientId: 'Iv1.abc', clientSecret: 'secret', repositoryId: 'a/b' }],
    ['an unknown key', { clientId: 'Iv1.abc', clientSecret: 'secret', appSlug: 'my-app' }],
  ])('rejects %s', (_name, input) => {
    expect(() => GITHUB.prepareFromJson(input)).toThrow(PrepareInputInvalidError);
  });
});

const CALLBACK_STATE = 'random-prefix.12345';

/**
 * Drives a GitHub app login without a browser: the system browser and the
 * loopback callback server are stubbed out, and curl answers the token
 * exchange with the given response and the account lookup with a user.
 */
function stubAppLogin(tokenResponse: Record<string, unknown>) {
  const openInSystemBrowser = vi
    .spyOn(systemBrowser, 'openInSystemBrowser')
    .mockResolvedValue(undefined);
  vi.spyOn(oauthUtils, 'startOAuthCallbackServer').mockResolvedValue({
    port: 12345,
    codePromise: Promise.resolve('auth-code'),
    state: CALLBACK_STATE,
  });
  const runCapturedAsync = vi.spyOn(curl, 'runCapturedAsync').mockImplementation((curlArguments) =>
    Promise.resolve({
      returncode: 0,
      stdout: JSON.stringify(
        curlArguments.includes('https://api.github.com/user') ? { login: 'octocat' } : tokenResponse
      ),
      stderr: '',
    })
  );
  return { openInSystemBrowser, runCapturedAsync };
}

function login(oldCredentials: OAuthCredentials | undefined, loginOptions: LoginOptions) {
  return GITHUB.getSession('Latchkey-').login(
    new EncryptedStorage(TEST_ENCRYPTION_KEY),
    {},
    oldCredentials,
    loginOptions
  );
}

describe('GitHub login', () => {
  const app = OAuthCredentials.prepared('Iv1.abc', 'secret');

  it('supports the system browser only sometimes', () => {
    expect(GITHUB.getSession('Latchkey-').supportsSystemBrowser).toBe('sometimes');
  });

  it('refuses the system browser when no GitHub app was prepared', async () => {
    const loginAttempt = login(undefined, { systemBrowser: true });

    await expect(loginAttempt).rejects.toThrow(SystemBrowserLoginNotSupportedError);
    await expect(loginAttempt).rejects.toMatchObject({
      errorCode: ErrorCodes.systemBrowserLoginNotSupported,
    });
    await expect(loginAttempt).rejects.toThrow(/latchkey auth prepare github/);
  });

  it('refuses a choice of scopes once the tokens turn out to be those of a GitHub app', async () => {
    stubAppLogin({ access_token: 'ghu_access', scope: '' });

    const loginAttempt = login(app, { systemBrowser: true, scopes: ['repo'] });

    await expect(loginAttempt).rejects.toThrow(LoginScopesNotSupportedError);
    await expect(loginAttempt).rejects.toThrow(/through a GitHub app/);
  });

  it('passes a strict login through a GitHub app, which has no scopes to check', async () => {
    stubAppLogin({ access_token: 'ghu_access', scope: '' });

    const { credentials } = await login(app, { systemBrowser: true, strict: true });

    expect((credentials as OAuthCredentials).scopes).toBeUndefined();
  });

  it('asks for the chosen scopes and records what an OAuth app was granted', async () => {
    const { openInSystemBrowser } = stubAppLogin({
      access_token: 'gho_access',
      token_type: 'bearer',
      scope: 'repo,read:org',
    });

    const { credentials } = await login(app, {
      systemBrowser: true,
      strict: true,
      // public_repo is a part of repo, which GitHub reports instead.
      scopes: ['repo', 'public_repo', 'read:org'],
    });

    const authorizeUrl = new URL(openInSystemBrowser.mock.calls[0]?.[0] ?? '');
    expect(authorizeUrl.searchParams.get('scope')).toBe('repo public_repo read:org');
    expect((credentials as OAuthCredentials).scopes).toEqual(['repo', 'read:org']);
    expect((credentials as OAuthCredentials).refreshToken).toBeUndefined();
    expect(credentials.isExpired()).toBeUndefined();
  });

  it('fails a strict login through an OAuth app that was granted less than asked for', async () => {
    stubAppLogin({ access_token: 'gho_access', scope: 'read:org' });

    const loginAttempt = login(app, {
      systemBrowser: true,
      strict: true,
      scopes: ['repo', 'read:org'],
    });

    await expect(loginAttempt).rejects.toThrow(ScopesNotGrantedError);
    await expect(loginAttempt).rejects.toMatchObject({ scopesNotGranted: ['repo'] });
  });

  it('stores what an OAuth app was granted when the login is not strict', async () => {
    stubAppLogin({ access_token: 'gho_access', scope: 'read:org' });

    const { credentials } = await login(app, { systemBrowser: true, scopes: ['repo', 'read:org'] });

    expect((credentials as OAuthCredentials).scopes).toEqual(['read:org']);
  });

  it('obtains the tokens of a prepared GitHub app through the system browser', async () => {
    const { openInSystemBrowser, runCapturedAsync } = stubAppLogin({
      access_token: 'ghu_access',
      refresh_token: 'ghr_refresh',
      expires_in: 28800,
      refresh_token_expires_in: 15897600,
      token_type: 'bearer',
      scope: '',
    });

    const result = await login(app, { systemBrowser: true });

    const authorizeUrl = new URL(openInSystemBrowser.mock.calls[0]?.[0] ?? '');
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(
      'https://github.com/login/oauth/authorize'
    );
    expect(authorizeUrl.searchParams.get('client_id')).toBe('Iv1.abc');
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(
      'http://localhost:12345/oauth2callback'
    );
    expect(authorizeUrl.searchParams.get('state')).toBe(CALLBACK_STATE);
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizeUrl.searchParams.get('prompt')).toBe('select_account');
    expect(authorizeUrl.searchParams.get('scope')).toContain('repo');

    const tokenRequest = runCapturedAsync.mock.calls[0]?.[0] ?? [];
    expect(tokenRequest).toContain('https://github.com/login/oauth/access_token');
    expect(tokenRequest).toContain('Accept: application/json');
    expect(tokenRequest.join(' ')).toContain('client_secret=secret');

    expect(result.account).toBe('octocat');
    const credentials = result.credentials as OAuthCredentials;
    expect(credentials).toBeInstanceOf(OAuthCredentials);
    expect(credentials.clientId).toBe('Iv1.abc');
    expect(credentials.clientSecret).toBe('secret');
    expect(credentials.accessToken).toBe('ghu_access');
    expect(credentials.refreshToken).toBe('ghr_refresh');
    expect(credentials.isExpired()).toBe(false);
    expect(credentials.refreshTokenExpiresAt).toBeDefined();
    expect(credentials.scopes).toBeUndefined();
  });

  it('sends the user back to a prepared redirect URI and keeps it for the next login', async () => {
    const { openInSystemBrowser } = stubAppLogin({ access_token: 'ghu_access' });

    const result = await login(
      OAuthCredentials.prepared('Iv1.abc', 'secret', 'https://example.com/callback'),
      { systemBrowser: true }
    );

    const authorizeUrl = new URL(openInSystemBrowser.mock.calls[0]?.[0] ?? '');
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('https://example.com/callback');
    expect((result.credentials as OAuthCredentials).redirectUri).toBe(
      'https://example.com/callback'
    );
  });

  it('passes a prepared state payload along in the state and keeps it for the next login', async () => {
    stubAppLogin({ access_token: 'ghu_access' });

    const result = await login(
      OAuthCredentials.prepared('Iv1.abc', 'secret', 'https://example.com/callback', 'payload'),
      { systemBrowser: true }
    );

    // The callback server, stubbed here, is what builds the state.
    expect(vi.mocked(oauthUtils.startOAuthCallbackServer).mock.calls[0]?.[2]).toEqual({
      validateState: true,
      statePayload: 'payload',
    });
    expect((result.credentials as OAuthCredentials).statePayload).toBe('payload');
  });

  it('restricts the tokens to a prepared repository and keeps it for the next login', async () => {
    const { runCapturedAsync } = stubAppLogin({ access_token: 'ghu_access' });
    const restrictedApp = GITHUB.prepareFromJson({
      clientId: 'Iv1.abc',
      clientSecret: 'secret',
      repositoryId: 1296269,
    }) as OAuthCredentials;

    const { credentials } = await login(restrictedApp, { systemBrowser: true });

    expect((runCapturedAsync.mock.calls[0]?.[0] ?? []).join(' ')).toContain(
      'repository_id=1296269'
    );
    expect((credentials as OAuthCredentials).tokenExchangeParameters).toEqual({
      repository_id: '1296269',
    });
  });

  it('sends no repository id when none was prepared', async () => {
    const { runCapturedAsync } = stubAppLogin({ access_token: 'ghu_access' });

    await login(app, { systemBrowser: true });

    expect((runCapturedAsync.mock.calls[0]?.[0] ?? []).join(' ')).not.toContain('repository_id');
  });

  it('accepts the lasting token of an app with token expiration switched off', async () => {
    stubAppLogin({ access_token: 'ghu_access', token_type: 'bearer', scope: '' });

    const { credentials } = await login(app, { systemBrowser: true });

    expect((credentials as OAuthCredentials).refreshToken).toBeUndefined();
    expect(credentials.isExpired()).toBeUndefined();
  });
});

describe('Github.refreshCredentials', () => {
  it('rotates the refresh token of a GitHub app login', async () => {
    vi.spyOn(curl, 'runCapturedAsync').mockResolvedValue({
      returncode: 0,
      stdout: JSON.stringify({
        access_token: 'ghu_new',
        refresh_token: 'ghr_new',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      }),
      stderr: '',
    });

    const refreshed = (await GITHUB.refreshCredentials(
      new OAuthCredentials('Iv1.abc', 'secret', 'ghu_old', 'ghr_old')
    )) as OAuthCredentials;

    expect(refreshed.accessToken).toBe('ghu_new');
    expect(refreshed.refreshToken).toBe('ghr_new');
    expect(refreshed.clientSecret).toBe('secret');
    expect(refreshed.isExpired()).toBe(false);
  });

  it('gives up when GitHub refuses the refresh token', async () => {
    vi.spyOn(curl, 'runCapturedAsync').mockResolvedValue({
      returncode: 0,
      stdout: JSON.stringify({ error: 'bad_refresh_token' }),
      stderr: '',
    });

    expect(
      await GITHUB.refreshCredentials(
        new OAuthCredentials('Iv1.abc', 'secret', 'ghu_old', 'ghr_old')
      )
    ).toBeNull();
  });

  it.each([
    ['a personal access token', new AuthorizationBearer('ghp_token')],
    ['app tokens without a refresh token', new OAuthCredentials('Iv1.abc', 'secret', 'ghu_old')],
  ])('has nothing to refresh for %s', async (_name, credentials) => {
    expect(await GITHUB.refreshCredentials(credentials)).toBeNull();
  });
});
