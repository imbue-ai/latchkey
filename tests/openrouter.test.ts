// The system browser and curl are stubbed, so logins run without a browser or network.

import { createHash } from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  OPENROUTER,
  OpenrouterKeyExchangeError,
  buildOpenrouterAuthorizationUrl,
} from '../src/services/openrouter.js';
import { AuthorizationBearer } from '../src/apiCredentials/base.js';
import { DEFAULT_ACCOUNT } from '../src/apiCredentials/account.js';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import { resetAsyncSubprocessRunner, setAsyncSubprocessRunner } from '../src/curl.js';
import { BUILTIN_SERVICE_REGISTRY } from './builtinServiceRegistry.js';
import * as systemBrowser from '../src/systemBrowser.js';

const API_KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_ENCRYPTION_KEY = 'dGVzdGtleXRlc3RrZXl0ZXN0a2V5dGVzdGtleXRlc3Q=';

afterEach(() => {
  vi.restoreAllMocks();
  resetAsyncSubprocessRunner();
});

interface ExchangeRequest {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

const KEY_INFO_URL = 'https://openrouter.ai/api/v1/key';
const USER_ID = 'user_2dHFtVWx2n56w6HkM0000000000';
const KEY_INFO = JSON.stringify({
  data: { label: 'sk-or-v1-012...def', creator_user_id: USER_ID },
});

/**
 * Stub curl: the code exchange (recording what was sent) and the key lookup
 * that follows a successful one.
 */
function stubKeyExchange(
  stdout: string,
  returncode = 0,
  stderr = '',
  keyInfo = KEY_INFO
): ExchangeRequest[] {
  const requests: ExchangeRequest[] = [];
  setAsyncSubprocessRunner((args) => {
    const url = args[args.length - 1] ?? '';
    if (url === KEY_INFO_URL) {
      return Promise.resolve({ returncode: 0, stdout: Buffer.from(keyInfo), stderr: '' });
    }
    const bodyIndex = args.indexOf('-d');
    requests.push({
      url,
      body: JSON.parse(args[bodyIndex + 1] ?? '{}') as Record<string, unknown>,
    });
    return Promise.resolve({ returncode, stdout: Buffer.from(stdout), stderr });
  });
  return requests;
}

/** Stub the system browser to return the code straight to the callback; returns the URLs opened. */
function stubBrowserAuthorizingWithCode(code: string): URL[] {
  const openedUrls: URL[] = [];
  vi.spyOn(systemBrowser, 'openInSystemBrowser').mockImplementation(async (rawUrl: string) => {
    const authorizationUrl = new URL(rawUrl);
    openedUrls.push(authorizationUrl);
    const callbackUrl = new URL(authorizationUrl.searchParams.get('callback_url') ?? '');
    callbackUrl.searchParams.set('code', code);
    callbackUrl.searchParams.set('state', authorizationUrl.searchParams.get('state') ?? '');
    expect((await fetch(callbackUrl)).ok).toBe(true);
  });
  return openedUrls;
}

function logInWithSystemBrowser() {
  return OPENROUTER.getSession('Latchkey').login(
    new EncryptedStorage(TEST_ENCRYPTION_KEY),
    {},
    undefined,
    { systemBrowser: true }
  );
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

describe('OpenRouter URL matching', () => {
  it('matches the API and not the dashboard', () => {
    expect(BUILTIN_SERVICE_REGISTRY.getByUrl('https://openrouter.ai/api/v1/models')).toBe(
      OPENROUTER
    );
    expect(BUILTIN_SERVICE_REGISTRY.getByUrl('https://openrouter.ai/keys')).toBeNull();
  });
});

describe('the OpenRouter authorization URL', () => {
  const url = new URL(
    buildOpenrouterAuthorizationUrl({
      callbackUrl: 'http://localhost:4321/callback',
      codeChallenge: 'the-challenge',
      keyLabel: 'Latchkey-12-10-ab',
      state: 'the-state',
    })
  );

  it("points at OpenRouter's authorization page", () => {
    expect(`${url.origin}${url.pathname}`).toBe('https://openrouter.ai/auth');
  });

  it('carries the PKCE challenge, the callback and the state', () => {
    expect(url.searchParams.get('callback_url')).toBe('http://localhost:4321/callback');
    expect(url.searchParams.get('code_challenge')).toBe('the-challenge');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('the-state');
  });

  it('asks for a labelled key that does not expire', () => {
    expect(url.searchParams.get('key_label')).toBe('Latchkey-12-10-ab');
    expect(url.searchParams.get('expiration')).toBe('never');
  });

  it('leaves the credit limit to the user', () => {
    expect(url.searchParams.has('limit')).toBe(false);
  });
});

describe('OpenRouter browser login', () => {
  it('needs no preparation', () => {
    const session = OPENROUTER.getSession('Latchkey');
    expect((session as { prepare?: unknown }).prepare).toBeUndefined();
  });

  it('stores the key OpenRouter issues for the authorization code', async () => {
    const openedUrls = stubBrowserAuthorizingWithCode('the-code');
    const exchanges = stubKeyExchange(JSON.stringify({ key: API_KEY }));

    const result = await logInWithSystemBrowser();

    expect(result.credentials).toBeInstanceOf(AuthorizationBearer);
    expect((result.credentials as AuthorizationBearer).token).toBe(API_KEY);
    expect(result.account).toBe(USER_ID);

    expect(openedUrls).toHaveLength(1);
    expect(openedUrls[0]?.searchParams.get('key_label')).toMatch(/^Latchkey-/);
    expect(openedUrls[0]?.searchParams.get('callback_url')).toMatch(
      /^http:\/\/localhost:\d+\/callback$/
    );

    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]?.url).toBe('https://openrouter.ai/api/v1/auth/keys');
    expect(exchanges[0]?.body.code).toBe('the-code');
    expect(exchanges[0]?.body.code_challenge_method).toBe('S256');
  });

  it.each([
    [
      'no creator',
      JSON.stringify({ data: { label: 'sk-or-v1-012...def', creator_user_id: null } }),
    ],
    ['an error', JSON.stringify({ error: { message: 'Internal Server Error', code: 500 } })],
    ['no JSON', '<html>Bad gateway</html>'],
  ])('falls back to the default account when the key lookup yields %s', async (_, keyInfo) => {
    stubBrowserAuthorizingWithCode('the-code');
    stubKeyExchange(JSON.stringify({ key: API_KEY }), 0, '', keyInfo);

    const result = await logInWithSystemBrowser();

    expect(result.account).toBe(DEFAULT_ACCOUNT);
  });

  it('proves the code with the verifier behind the challenge it sent', async () => {
    const openedUrls = stubBrowserAuthorizingWithCode('the-code');
    const exchanges = stubKeyExchange(JSON.stringify({ key: API_KEY }));

    await logInWithSystemBrowser();

    const verifier = exchanges[0]?.body.code_verifier;
    expect(typeof verifier).toBe('string');
    expect(sha256Base64Url(verifier as string)).toBe(
      openedUrls[0]?.searchParams.get('code_challenge')
    );
  });

  it('reports the reason OpenRouter gives for refusing the code', async () => {
    stubBrowserAuthorizingWithCode('stale-code');
    // What OpenRouter answers for a code it does not accept.
    stubKeyExchange(JSON.stringify({ error: { message: 'Invalid code', code: 400 } }));

    const login = logInWithSystemBrowser();

    await expect(login).rejects.toThrow(OpenrouterKeyExchangeError);
    await expect(login).rejects.toThrow('Invalid code');
  });

  it.each([
    ['<html>Bad gateway</html>', 'unexpected response'],
    ['', 'empty response'],
  ])('reports a response without a key as a failed login: %j', async (body, reason) => {
    stubBrowserAuthorizingWithCode('the-code');
    stubKeyExchange(body);

    const login = logInWithSystemBrowser();

    await expect(login).rejects.toThrow(OpenrouterKeyExchangeError);
    await expect(login).rejects.toThrow(reason);
  });

  it('reports an error body without a message as a failed login', async () => {
    stubBrowserAuthorizingWithCode('the-code');
    stubKeyExchange(JSON.stringify({ error: null }));

    await expect(logInWithSystemBrowser()).rejects.toThrow(OpenrouterKeyExchangeError);
  });

  it('ignores a callback without the state it sent', async () => {
    const forgedCallbackStatuses: number[] = [];
    vi.spyOn(systemBrowser, 'openInSystemBrowser').mockImplementation(async (rawUrl: string) => {
      const authorizationUrl = new URL(rawUrl);
      const callbackUrl = new URL(authorizationUrl.searchParams.get('callback_url') ?? '');
      callbackUrl.searchParams.set('code', 'forged-code');
      forgedCallbackStatuses.push((await fetch(callbackUrl)).status);
      callbackUrl.searchParams.set('code', 'the-code');
      callbackUrl.searchParams.set('state', authorizationUrl.searchParams.get('state') ?? '');
      await fetch(callbackUrl);
    });
    const exchanges = stubKeyExchange(JSON.stringify({ key: API_KEY }));

    await logInWithSystemBrowser();

    expect(forgedCallbackStatuses).toEqual([400]);
    expect(exchanges.map((exchange) => exchange.body.code)).toEqual(['the-code']);
  });

  it('reports a request that never reached OpenRouter as a failed login', async () => {
    stubBrowserAuthorizingWithCode('the-code');
    stubKeyExchange('', 7, 'curl: (7) Failed to connect to openrouter.ai port 443\n');

    await expect(logInWithSystemBrowser()).rejects.toThrow(
      'curl exit code 7): curl: (7) Failed to connect to openrouter.ai port 443'
    );
  });
});
