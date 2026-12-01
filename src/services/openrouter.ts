/**
 * OpenRouter service implementation.
 *
 * OpenRouter issues personal API keys from the dashboard, and a key's value is
 * revealed exactly once at creation time (like Linear). We sign the user into
 * openrouter.ai, create a fresh API key on their behalf, and read its value from
 * the one-time reveal dialog.
 *
 * The OpenRouter API is OpenAI-compatible: every request authenticates with a
 * single `Authorization: Bearer sk-or-v1-...` header, so we store an
 * AuthorizationBearer credential and let it inject that header into every
 * matching request.
 */

import type { Response, BrowserContext, Page } from 'playwright';
import { ApiCredentials, AuthorizationBearer } from '../apiCredentials/base.js';
import { typeLikeHuman } from '../playwrightUtils.js';
import {
  Service,
  BrowserFollowupServiceSession,
  FollowupWork,
  LoginFailedError,
  type ManualCredentialForm,
} from './core/base.js';

const DEFAULT_TIMEOUT_MS = 12000;

// The OpenRouter REST API (OpenAI-compatible), served under /api/v1.
const OPENROUTER_API_BASE_URL = 'https://openrouter.ai/api/v1/';

const OPENROUTER_LOGIN_URL = 'https://openrouter.ai/sign-in';

// The dashboard's API-keys page. It redirects to the workspace-scoped keys page
// (/workspaces/<workspace>/keys); a plain goto follows that redirect.
const OPENROUTER_KEYS_URL = 'https://openrouter.ai/keys';

// GET /api/v1/key returns the calling key's metadata (label, usage, limit) and
// answers 200 for any valid key, so it doubles as the credential check.
const OPENROUTER_KEY_INFO_URL = 'https://openrouter.ai/api/v1/key';

// Dashboard host, and the path prefixes served before the user is signed in.
const OPENROUTER_HOST = 'openrouter.ai';
const OPENROUTER_PRE_LOGIN_PATH_PATTERN = /^\/(sign-in|sign-up|signin|signup|sso|oauth|auth)/i;

// Clerk names its sign-in cookie `__session`, before any instance suffix.
const OPENROUTER_SESSION_COOKIE_NAME_PREFIX = '__session';

// OpenRouter keys are prefixed `sk-or-v1-`. A response can also carry a short
// preview of the key (`sk-or-v1-214`), so the longest match is the one that is a
// whole key; anything shorter than this minimum is a fragment and is ignored.
const OPENROUTER_KEY_PATTERN = /sk-or-v1-[A-Za-z0-9]+/g;
const OPENROUTER_KEY_MIN_LENGTH = 40;

// The dashboard creates a key by POSTing here. Its response carries the new key,
// which is the only place the full value is available: the reveal dialog masks it
// on screen and keeps no copy in the DOM.
const OPENROUTER_CREATE_KEY_URL_PREFIX =
  'https://openrouter.ai/api/frontend/v1/private/workspace/workspace-api-keys';

// The create-key dialog's two required choices. Both lists end with the least
// restrictive option ("No expiration", "No limit"), which is what a stored
// credential wants, so the last option is taken from each. Going by position
// rather than by label keeps this out of the UI's wording and its locale.
const OPENROUTER_EXPIRATION_CONTROL_SELECTOR = 'button#expiration';
const OPENROUTER_CREDIT_LIMIT_CONTROL_SELECTOR = 'button#limit';

// The control that opens the create-key dialog. Its label is display copy that
// can be renamed, so accept the plausible labels rather than one exact string.
const CREATE_KEY_BUTTON_NAME_PATTERN = /^(new key|create key|create api key|new api key)$/i;

/**
 * The path of an `openrouter.ai` page, or null for any other host and for the
 * pages that are served before the user is signed in. The marketing root ("/")
 * counts: it is where a sign-in lands.
 */
function signedInPath(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.hostname !== OPENROUTER_HOST) {
    return null;
  }
  if (OPENROUTER_PRE_LOGIN_PATH_PATTERN.test(url.pathname)) {
    return null;
  }
  return url.pathname;
}

/**
 * Whether a URL is a dashboard page, i.e. one only a signed-in user gets. The
 * marketing root does not count: a signed-out visitor lands there too.
 */
function isDashboardUrl(rawUrl: string): boolean {
  const path = signedInPath(rawUrl);
  return path !== null && path !== '' && path !== '/';
}

/**
 * Whether the browser holds an OpenRouter sign-in. Clerk writes `__session`
 * when the user signs in and drops it when they sign out; only its presence is
 * read, never its value.
 */
function holdsSessionCookie(cookies: readonly { name: string; value: string; domain: string }[]) {
  return cookies.some(
    (cookie) =>
      cookie.name.startsWith(OPENROUTER_SESSION_COOKIE_NAME_PREFIX) &&
      cookie.value !== '' &&
      cookie.domain.replace(/^\./, '').endsWith(OPENROUTER_HOST)
  );
}

/**
 * The full key in a body, which may hold several shorter fragments as well.
 * Exported for the test that pins the choice.
 */
export function keyFromCreateResponseBody(body: string): string | null {
  let longest: string | null = null;
  for (const match of body.matchAll(OPENROUTER_KEY_PATTERN)) {
    if (match[0].length < OPENROUTER_KEY_MIN_LENGTH) {
      continue;
    }
    if (longest === null || match[0].length > longest.length) {
      longest = match[0];
    }
  }
  return longest;
}

/**
 * The key OpenRouter mints, read from the response that creates it.
 */
function waitForCreatedKey(page: Page): Promise<string> {
  return new Promise((resolve, reject) => {
    const stopWatching = () => {
      clearTimeout(timer);
      page.off('response', onResponse);
    };
    const fail = (error: LoginFailedError) => {
      stopWatching();
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new LoginFailedError('OpenRouter did not reveal a new API key.'));
    }, DEFAULT_TIMEOUT_MS);
    const onResponse = (response: Response) => {
      if (response.request().method() !== 'POST') {
        return;
      }
      if (!response.url().startsWith(OPENROUTER_CREATE_KEY_URL_PREFIX)) {
        return;
      }
      void response
        .text()
        .then((body) => {
          const key = keyFromCreateResponseBody(body);
          if (key !== null) {
            stopWatching();
            resolve(key);
          }
        })
        .catch(() => undefined);
    };
    page.on('response', onResponse);
  });
}

/** Open a select-like control and take its last option. */
async function chooseLastOption(page: Page, controlSelector: string): Promise<void> {
  const control = page.locator(controlSelector);
  await control.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  await control.click();
  const options = page.getByRole('option');
  await options.first().waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  await options.last().click();
}

class OpenrouterServiceSession extends BrowserFollowupServiceSession {
  protected readonly followupWork = FollowupWork.CreateApiToken;
  override readonly manualCredentialForm: ManualCredentialForm = {
    instructions:
      `To finish by hand, open ${OPENROUTER_KEYS_URL} in the other tab of this window, ` +
      'create a key, and copy the value the dialog reveals.',
    fields: [
      {
        name: 'apiKey',
        label: 'API key',
        hint: 'Starts with "sk-or-v1-".',
      },
    ],
    buildCredentials: (values) => new AuthorizationBearer(values.get('apiKey')),
  };
  private isLoggedIn = false;

  onResponse(response: Response): void {
    if (this.isLoggedIn) {
      return;
    }
    if (response.request().resourceType() !== 'document') {
      return;
    }
    if (response.status() < 200 || response.status() >= 400) {
      return;
    }
    if (isDashboardUrl(response.url())) {
      this.isLoggedIn = true;
    }
  }

  /**
   * Watch the page and its cookies, not only its responses.
   *
   * OpenRouter resolves the Clerk session in the browser: the document served
   * for /sign-in is the sign-in page even for a user who already has a session,
   * and sign-in then moves the page on without a document load -- to /activity
   * for some accounts, to the marketing root for others. No document response is
   * ever made for either, so waiting for one left the command hanging after the
   * user had already signed in, which is the reported bug.
   *
   * So the signal is the session cookie Clerk writes at sign-in, which is there
   * whichever page the app moves to, and which a sign-out removes. The sign-in
   * pages are the one place it does not prove a usable login: an expired cookie
   * bounces the browser there, and it only gets fixed by signing in again.
   */
  override async whileWaitingForLogin(page: Page): Promise<void> {
    if (this.isLoggedIn || signedInPath(page.url()) === null) {
      return;
    }
    this.isLoggedIn = holdsSessionCookie(await page.context().cookies());
  }

  protected isLoginComplete(): boolean {
    return this.isLoggedIn;
  }

  protected async performBrowserFollowup(
    context: BrowserContext,
    _oldCredentials?: ApiCredentials
  ): Promise<ApiCredentials | null> {
    const page = context.pages()[0];
    if (!page) {
      throw new LoginFailedError('No page available in browser context.');
    }

    await page.goto(OPENROUTER_KEYS_URL, { waitUntil: 'domcontentloaded' });

    // A stale or otherwise unusable session lands back on the sign-in page,
    // where there is no create-key control to wait for. Report that instead of
    // letting a locator timeout describe it.
    const createKeyButton = page.getByRole('button', { name: CREATE_KEY_BUTTON_NAME_PATTERN });
    try {
      await createKeyButton.first().waitFor({ timeout: DEFAULT_TIMEOUT_MS });
    } catch {
      if (!isDashboardUrl(page.url())) {
        throw new LoginFailedError(
          'OpenRouter sent the browser back to its sign-in page instead of the API-keys page.'
        );
      }
      throw new LoginFailedError('The OpenRouter API-keys page has no create-key control.');
    }
    // Open the create-key dialog. The keys page is a heavy client-rendered
    // table, so the trigger can sit in the DOM before React attaches its click
    // handler; a too-early click is a no-op. Click until the dialog's name field
    // actually appears (guarding against re-clicking an already-open dialog,
    // whose overlay would swallow the click).
    const nameInput = page.locator('input#name');
    for (let attempt = 0; attempt < 5; attempt++) {
      const alreadyOpen = await nameInput.isVisible().catch(() => false);
      if (!alreadyOpen) {
        await createKeyButton
          .first()
          .click()
          .catch(() => undefined);
      }
      try {
        await nameInput.waitFor({ timeout: 3000 });
        break;
      } catch {
        if (attempt === 4) {
          throw new LoginFailedError('OpenRouter create-key dialog did not open.');
        }
      }
    }

    // Give the key a recognizable name so the user can find and revoke it.
    const keyName = this.generateAppName();
    await typeLikeHuman(page, nameInput, keyName);

    // A bare [role="dialog"] is ambiguous on this page (a hidden
    // email-verification dialog and a password-manager modal match it too),
    // which makes every locator under it strict-mode-fail. Identify the dialog
    // by the name field it holds rather than by its title, which is display copy
    // that changes with the UI.
    const dialog = page.locator('[role="dialog"]', { has: page.locator('input#name') }).first();

    // The dialog also requires an expiration and a credit limit before it will
    // create anything; without them the Create button stays disabled and the
    // click below does nothing.
    await chooseLastOption(page, OPENROUTER_EXPIRATION_CONTROL_SELECTOR);
    await chooseLastOption(page, OPENROUTER_CREDIT_LIMIT_CONTROL_SELECTOR);

    // The created key is watched for before the click, so the response cannot be
    // missed while the dialog animates open.
    const createdKey = waitForCreatedKey(page);
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();

    const apiKey = await createdKey;
    await page.close();
    return new AuthorizationBearer(apiKey);
  }
}

export class Openrouter extends Service {
  readonly name = 'openrouter';
  readonly displayName = 'OpenRouter';
  readonly baseApiUrls = [OPENROUTER_API_BASE_URL] as const;
  readonly loginUrl = OPENROUTER_LOGIN_URL;
  readonly info =
    'OpenRouter unified LLM API (OpenAI-compatible). Docs: https://openrouter.ai/docs/llms.txt';

  // GET /api/v1/key returns 200 for any valid key; the stored bearer header is
  // added by the credential before the request is sent.
  readonly credentialCheckCurlArguments = [OPENROUTER_KEY_INFO_URL] as const;

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`;
  }

  // No getAccount: an OpenRouter API key has no queryable user-identity
  // endpoint, so accounts here are named by the user via `--account`.

  override getSession(appNamePrefix: string): OpenrouterServiceSession {
    return new OpenrouterServiceSession(this, appNamePrefix);
  }
}

export const OPENROUTER = new Openrouter();
