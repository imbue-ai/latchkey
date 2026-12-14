/**
 * Linear service implementation.
 */

import type { Response, BrowserContext, Page } from 'playwright';
import { ApiCredentials, AuthorizationBare } from '../apiCredentials/base.js';
import { typeLikeHuman } from '../playwrightUtils.js';
import {
  Service,
  BrowserFollowupServiceSession,
  FollowupWork,
  LoginFailedError,
  type ManualCredentialForm,
} from './core/base.js';
import { fetchAccountFromEndpoint, tryParseJson } from '../apiCredentials/account.js';

const DEFAULT_TIMEOUT_MS = 8000;

const LINEAR_LOGIN_URL = 'https://linear.app/login';

// How long to wait for the post-login redirects to settle on a workspace URL.
const WORKSPACE_URL_TIMEOUT_MS = 30000;
// How long a workspace URL has to stay unchanged before it counts as final.
const WORKSPACE_URL_STABLE_MS = 1000;
const WORKSPACE_URL_POLL_INTERVAL_MS = 200;

// How long the page has to sit on the marketing root before it counts as a
// dead end rather than a hop in a redirect chain.
const MARKETING_ROOT_STABLE_MS = 1000;

// First path segments of linear.app URLs that are not workspace names.
const NON_WORKSPACE_PATH_SEGMENTS = new Set([
  'login',
  'logout',
  'auth',
  'oauth',
  'signup',
  'join',
  'invite',
  'magic',
]);

// GraphQL response keys that Linear also returns while the user is still
// anonymous or in the middle of logging in; seeing only these proves nothing.
const ANONYMOUS_GRAPHQL_RESPONSE_KEYS = new Set([
  'organizationMeta',
  'trackAnonymousEvent',
  'emailUserAccountAuthChallenge',
  'passkeyLoginStart',
]);

function parseWorkspaceName(url: string): string | null {
  const match = /^https:\/\/linear\.app\/([^/?#]+)/.exec(url);
  if (match === null) {
    return null;
  }
  const workspaceName = match[1] ?? '';
  return workspaceName === '' || NON_WORKSPACE_PATH_SEGMENTS.has(workspaceName)
    ? null
    : workspaceName;
}

// The bare linear.app homepage, regardless of query string or fragment.
function isMarketingRoot(url: string): boolean {
  return /^https:\/\/linear\.app\/?(?:[?#]|$)/.test(url);
}

/**
 * After login Linear redirects to a workspace page whose path is not stable
 * over time (e.g. `/agent`, `/inbox`), so instead of assuming a landing page we
 * wait for the redirect chain to settle on any workspace URL.
 */
async function waitForWorkspacePage(page: Page): Promise<void> {
  const deadline = Date.now() + WORKSPACE_URL_TIMEOUT_MS;
  let candidateName: string | null = null;
  let candidateSince = 0;

  while (Date.now() < deadline) {
    const workspaceName = parseWorkspaceName(page.url());
    if (workspaceName !== candidateName) {
      candidateName = workspaceName;
      candidateSince = Date.now();
    } else if (candidateName !== null && Date.now() - candidateSince >= WORKSPACE_URL_STABLE_MS) {
      return;
    }
    await page.waitForTimeout(WORKSPACE_URL_POLL_INTERVAL_MS);
  }

  throw new LoginFailedError(
    `Timed out waiting for a Linear workspace URL after login (last URL: ${page.url()}).`
  );
}

/**
 * The API key creation form has no usable direct URL, so it has to be reached
 * by clicking through the workspace menu and the preferences dialog.
 */
async function openNewApiKeyForm(page: Page): Promise<void> {
  // Linear sometimes covers the workspace with a modal announcement (e.g.
  // "What's new") that blocks the clicks below. Its close button directly
  // follows the scrollable content. The announcement can show up with a delay,
  // so dismiss it whenever it gets in the way rather than checking just once.
  const announcementCloseButton = page.locator(
    '[role="dialog"][aria-modal="true"] [data-vertical-scroll-container] + button'
  );
  await page.addLocatorHandler(announcementCloseButton, async () => {
    await announcementCloseButton.click();
  });

  // The workspace menu is the first menu button in the sidebar.
  const workspaceMenuButton = page
    .locator('[data-sidebar-surface] nav button[aria-haspopup="menu"]')
    .first();
  await workspaceMenuButton.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  await workspaceMenuButton.click();

  const preferencesMenuItem = page.locator('[role="option"][id="0preferences"]');
  await preferencesMenuItem.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  await preferencesMenuItem.click();
  // The preferences dialog is modal too; make sure it is never taken for an announcement.
  await page.removeLocatorHandler(announcementCloseButton);

  // "Security & access" is the last entry of the last (account) section in the
  // navigation of the preferences dialog.
  const securityNavigationButton = page
    .locator('[role="dialog"] section:has(> h2):last-of-type button')
    .last();
  await securityNavigationButton.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  await securityNavigationButton.click();

  const newApiKeyButton = page.locator('#personal-api-keys header button');
  await newApiKeyButton.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  await newApiKeyButton.click();
}

class LinearServiceSession extends BrowserFollowupServiceSession {
  protected readonly followupWork = FollowupWork.CreateApiToken;
  override readonly manualCredentialForm: ManualCredentialForm = {
    instructions:
      'To finish by hand, open your Linear workspace in the other tab of this window, ' +
      'open the workspace menu in the top left corner and go to Preferences → ' +
      'Security & access → Personal API keys → New API key. Name the key and create it. ' +
      'The key is shown once, right after creation.',
    fields: [
      {
        name: 'apiKey',
        label: 'Personal API key',
        hint: 'Starts with "lin_api_".',
      },
    ],
    buildCredentials: (values) => new AuthorizationBare(values.get('apiKey')),
  };
  private isLoggedIn = false;
  private onMarketingRootSince: number | null = null;

  onResponse(response: Response): void {
    if (this.isLoggedIn) {
      return;
    }

    const request = response.request();
    // Empirically, when not logged in, the response data only contains keys from
    // ANONYMOUS_GRAPHQL_RESPONSE_KEYS. Otherwise it can contain many different things.
    if (request.url() === 'https://client-api.linear.app/graphql' && request.method() === 'POST') {
      if (response.status() === 200) {
        try {
          // Note: response.json() returns a Promise in Playwright
          response
            .json()
            .then((jsonData: unknown) => {
              const data = (jsonData as { data?: Record<string, unknown> }).data ?? {};
              if (Object.keys(data).some((key) => !ANONYMOUS_GRAPHQL_RESPONSE_KEYS.has(key))) {
                this.isLoggedIn = true;
              }
            })
            .catch(() => {
              // Ignore JSON parse errors
            });
        } catch {
          // Ignore errors
        }
      }
    }
  }

  protected isLoginComplete(): boolean {
    return this.isLoggedIn;
  }

  /**
   * With stale cookies, Linear sometimes bounces the user from the login page
   * (through a few intermediate pages) to the marketing homepage, which is a
   * dead end for the login. Once the page has settled there, send it back to
   * the login page.
   */
  override async whileWaitingForLogin(page: Page): Promise<void> {
    if (this.isLoggedIn || !isMarketingRoot(page.url())) {
      this.onMarketingRootSince = null;
      return;
    }

    const now = Date.now();
    if (this.onMarketingRootSince === null) {
      this.onMarketingRootSince = now;
      return;
    }
    if (now - this.onMarketingRootSince < MARKETING_ROOT_STABLE_MS) {
      return;
    }

    this.onMarketingRootSince = null;
    try {
      await page.goto(LINEAR_LOGIN_URL, { waitUntil: 'domcontentloaded' });
    } catch {
      // The navigation may race with one the page started itself; the next
      // poll sees where things ended up.
    }
  }

  protected async performBrowserFollowup(
    context: BrowserContext,
    _oldCredentials?: ApiCredentials
  ): Promise<ApiCredentials | null> {
    const page = context.pages()[0];
    if (!page) {
      throw new LoginFailedError('No page available in browser context.');
    }

    await waitForWorkspacePage(page);
    await openNewApiKeyForm(page);

    // Fill in the key name
    const keyName = this.generateAppName();
    const keyNameInput = page.locator('form input#label');
    await keyNameInput.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
    await typeLikeHuman(page, keyNameInput, keyName);

    // Click the Create button. The page behind the preferences dialog may have
    // its own submit buttons, so only look inside the key creation form.
    const createButton = page.locator('form:has(input#label) button[type="submit"]');
    await createButton.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
    await createButton.click();

    // Wait for and extract the token from span element containing lin_api_ prefix
    const tokenElement = page.locator("#apiKeyValue span:text-matches('^lin_api_')");
    await tokenElement.waitFor({ timeout: DEFAULT_TIMEOUT_MS });

    const token = await tokenElement.textContent();
    if (token === null || token === '') {
      throw new LoginFailedError('Failed to extract token from Linear.');
    }

    await page.close();

    return new AuthorizationBare(token);
  }
}

export class Linear extends Service {
  readonly name = 'linear';
  readonly displayName = 'Linear';
  readonly baseApiUrls = ['https://api.linear.app/'] as const;
  readonly loginUrl = LINEAR_LOGIN_URL;
  readonly info = 'https://linear.app/developers/graphql';

  readonly credentialCheckCurlArguments = [
    '-X',
    'POST',
    '-H',
    'Content-Type: application/json',
    '-d',
    '{"query": "{ viewer { id email } }"}',
    'https://api.linear.app/graphql',
  ] as const;

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set ${serviceName} -H "Authorization: <token>"`;
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      this.credentialCheckCurlArguments,
      (responseBody) => {
        const data = tryParseJson(responseBody) as {
          data?: { viewer?: { email?: string; id?: string } };
        } | null;
        return data?.data?.viewer?.email ?? data?.data?.viewer?.id ?? null;
      }
    );
  }

  override getSession(appNamePrefix: string): LinearServiceSession {
    return new LinearServiceSession(this, appNamePrefix);
  }
}

export const LINEAR = new Linear();
