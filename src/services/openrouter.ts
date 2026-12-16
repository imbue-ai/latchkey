/**
 * OpenRouter service implementation.
 *
 * Browser login runs OpenRouter's documented OAuth PKCE flow
 * (https://openrouter.ai/docs/guides/overview/auth/oauth.md), which issues an
 * ordinary API key and needs no app registered with OpenRouter.
 *
 * The OpenRouter API is OpenAI-compatible: every request authenticates with a
 * single `Authorization: Bearer sk-or-v1-...` header, so we store an
 * AuthorizationBearer credential and let it inject that header into every
 * matching request.
 */

import type { Browser, BrowserContext, Response } from 'playwright';
import { type ApiCredentials, AuthorizationBearer } from '../apiCredentials/base.js';
import {
  DEFAULT_ACCOUNT,
  fetchAccountFromEndpoint,
  tryParseJson,
} from '../apiCredentials/account.js';
import { runCapturedAsync } from '../curl.js';
import type { EncryptedStorage } from '../encryptedStorage.js';
import {
  buildLoopbackRedirectUri,
  generateCodeChallenge,
  generateCodeVerifier,
  startOAuthCallbackServer,
} from '../oauthUtils.js';
import type { BrowserLaunchOptions } from '../playwrightUtils.js';
import {
  LoginFailedError,
  Service,
  ServiceSession,
  type LoginOptions,
  type LoginResult,
} from './core/base.js';
import { withOAuthLoginBrowser } from './core/oauthLoginBrowser.js';

// The OpenRouter REST API (OpenAI-compatible), served under /api/v1.
const OPENROUTER_API_BASE_URL = 'https://openrouter.ai/api/v1/';

const OPENROUTER_LOGIN_URL = 'https://openrouter.ai/sign-in';

// Where the user authorizes the new key. It takes care of signing in as well.
const OPENROUTER_AUTHORIZATION_URL = 'https://openrouter.ai/auth';

const OPENROUTER_KEY_EXCHANGE_URL = 'https://openrouter.ai/api/v1/auth/keys';

// GET /api/v1/key returns the calling key's metadata (label, usage, limit, the
// id of the user who created it) and answers 200 for any valid key, so it
// serves both the credential check and the account lookup.
const OPENROUTER_KEY_INFO_URL = 'https://openrouter.ai/api/v1/key';

// OpenRouter allows localhost callbacks on any port; this is the path its docs use.
const OPENROUTER_CALLBACK_PATH = '/callback';

// Only prefills the authorization form; the user can still pick an expiry.
const OPENROUTER_KEY_EXPIRATION = 'never';

const KEY_EXCHANGE_TIMEOUT_SECONDS = 30;

export class OpenrouterKeyExchangeError extends LoginFailedError {
  constructor(detail: string) {
    super(`OpenRouter did not issue an API key: ${detail}`);
    this.name = 'OpenrouterKeyExchangeError';
  }
}

export interface OpenrouterAuthorizationRequest {
  readonly callbackUrl: string;
  readonly codeChallenge: string;
  readonly keyLabel: string;
  readonly state: string;
}

export function buildOpenrouterAuthorizationUrl(request: OpenrouterAuthorizationRequest): string {
  const url = new URL(OPENROUTER_AUTHORIZATION_URL);
  url.searchParams.set('callback_url', request.callbackUrl);
  url.searchParams.set('code_challenge', request.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('key_label', request.keyLabel);
  url.searchParams.set('expiration', OPENROUTER_KEY_EXPIRATION);
  url.searchParams.set('state', request.state);
  return url.toString();
}

// OpenRouter reports errors as `{"error": {"message": ...}}`, but the body may be anything.
function describeFailedExchange(body: string): string {
  const data = tryParseJson(body) as { error?: { message?: unknown } | null } | null;
  const message = data?.error?.message;
  if (typeof message === 'string' && message !== '') {
    return message;
  }
  return body.trim() === '' ? 'empty response' : 'unexpected response';
}

async function exchangeCodeForKey(code: string, codeVerifier: string): Promise<string> {
  const result = await runCapturedAsync(
    [
      '-sS',
      '-X',
      'POST',
      '-H',
      'Content-Type: application/json',
      '-d',
      JSON.stringify({ code, code_verifier: codeVerifier, code_challenge_method: 'S256' }),
      OPENROUTER_KEY_EXCHANGE_URL,
    ],
    KEY_EXCHANGE_TIMEOUT_SECONDS
  );
  if (result.returncode !== 0) {
    throw new OpenrouterKeyExchangeError(
      `the request failed (curl exit code ${result.returncode.toString()}): ${result.stderr.trim()}`
    );
  }
  const data = tryParseJson(result.stdout) as { key?: unknown } | null;
  if (typeof data?.key !== 'string' || data.key === '') {
    throw new OpenrouterKeyExchangeError(describeFailedExchange(result.stdout));
  }
  return data.key;
}

class OpenrouterServiceSession extends ServiceSession {
  override readonly supportsSystemBrowser = true;

  onResponse(_response: Response): void {
    // Not used -- login() is overridden entirely.
  }

  protected isLoginComplete(): boolean {
    // Not used -- login() is overridden entirely.
    return false;
  }

  protected finalizeCredentials(
    _browser: Browser,
    _context: BrowserContext,
    _oldCredentials?: ApiCredentials
  ): Promise<ApiCredentials | null> {
    // Not used -- login() is overridden entirely.
    return Promise.resolve(null);
  }

  override async login(
    encryptedStorage: EncryptedStorage,
    launchOptions: BrowserLaunchOptions = {},
    _oldCredentials?: ApiCredentials,
    loginOptions: LoginOptions = {}
  ): Promise<LoginResult> {
    return withOAuthLoginBrowser(encryptedStorage, launchOptions, loginOptions, async (browser) => {
      const { port, codePromise, state } = await startOAuthCallbackServer(
        browser.closeSignal,
        OPENROUTER_CALLBACK_PATH,
        { validateState: true }
      );
      const codeVerifier = generateCodeVerifier();

      await browser.open(
        buildOpenrouterAuthorizationUrl({
          callbackUrl: buildLoopbackRedirectUri(port, OPENROUTER_CALLBACK_PATH),
          codeChallenge: generateCodeChallenge(codeVerifier),
          // A recognizable name, so the user can find the key and revoke it.
          keyLabel: this.generateAppName(),
          state,
        })
      );

      const code = await codePromise;
      const credentials = new AuthorizationBearer(await exchangeCodeForKey(code, codeVerifier));
      const account = (await this.service.getAccount?.(credentials)) ?? DEFAULT_ACCOUNT;
      return { credentials, account };
    });
  }
}

export class Openrouter extends Service {
  readonly name = 'openrouter';
  readonly displayName = 'OpenRouter';
  readonly baseApiUrls = [OPENROUTER_API_BASE_URL] as const;
  readonly loginUrl = OPENROUTER_LOGIN_URL;
  readonly info =
    'OpenRouter unified LLM API (OpenAI-compatible). Docs: https://openrouter.ai/docs/llms.txt. ' +
    'Browser login creates an API key on the account, which can spend its credits ' +
    'within whatever limit was chosen when authorizing; it is listed (and can be revoked) ' +
    'at https://openrouter.ai/keys.';

  // GET /api/v1/key returns 200 for any valid key; the stored bearer header is
  // added by the credential before the request is sent.
  readonly credentialCheckCurlArguments = [OPENROUTER_KEY_INFO_URL] as const;

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`;
  }

  // OpenRouter exposes neither an e-mail nor a handle to an API key; the id of
  // the user who created the key is the only identity there is.
  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      this.credentialCheckCurlArguments,
      (responseBody) => {
        const response = tryParseJson(responseBody) as {
          data?: { creator_user_id?: unknown } | null;
        } | null;
        const userId = response?.data?.creator_user_id;
        return typeof userId === 'string' && userId !== '' ? userId : null;
      }
    );
  }

  override getSession(appNamePrefix: string): OpenrouterServiceSession {
    return new OpenrouterServiceSession(this, appNamePrefix);
  }
}

export const OPENROUTER = new Openrouter();
