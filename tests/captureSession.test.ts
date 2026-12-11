/**
 * Tests for what the capture login flows do when the browser has moved past
 * the login page and the credential they wait for does not turn up, with the
 * browser faked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Page, Response } from 'playwright';
import { AuthorizationBare, RawCurlCredentials } from '../src/apiCredentials/base.js';
import { EncryptedStorage } from '../src/encryptedStorage.js';
import {
  LoginCancelledError,
  type ServiceSession,
  type SimpleServiceSession,
} from '../src/services/core/base.js';
import {
  CredentialsNeverFoundError,
  PageCredentialsNotFoundError,
} from '../src/services/core/loginFlows/captureSession.js';
import { CookieCaptureLoginFlow } from '../src/services/core/loginFlows/cookieCapture.js';
import { TokenCaptureLoginFlow } from '../src/services/core/loginFlows/tokenCapture.js';
import { RegisteredService } from '../src/services/core/registered.js';
import * as playwrightUtils from '../src/playwrightUtils.js';

const LOGIN_URL = 'https://example.com/login';
const SIGNED_IN_URL = 'https://example.com/home';
const IDENTITY_PROVIDER_URL = 'https://identity-provider.example.net/sso';

// Either side of the wait before the notice, whatever it is set to.
const NOT_LONG_MS = 5_000;
const LONG_MS = 60_000;

const FLOW_NAMES = ['cookie-capture', 'token-capture'] as const;
type FlowName = (typeof FLOW_NAMES)[number];

/** A login for a service whose credential lives on the given origin. */
function sessionFor(
  flowName: FlowName,
  credentialOrigin = 'https://example.com',
  loginUrl = LOGIN_URL
): ServiceSession {
  const loginFlow =
    flowName === 'cookie-capture'
      ? new CookieCaptureLoginFlow({ cookieKeys: ['sessionid'], cookieUrl: credentialOrigin })
      : new TokenCaptureLoginFlow({
          tokenUrl: `${credentialOrigin}/api/auth/session`,
          tokenField: 'accessToken',
        });
  const service = new RegisteredService('my-service', 'https://example.com/api/', {
    loginUrl,
    loginFlow,
  });
  return service.getSession!('latchkey');
}

interface FakeCookie {
  readonly name: string;
  readonly value: string;
}

interface FakeBrowser {
  readonly page: Page;
  goTo(url: string): void;
  close(): void;
  /** The notices put into the page so far. */
  noticeCount(): number;
  pressSignedInButton(): void;
  holdCookies(cookies: readonly FakeCookie[]): void;
  /** From now on, asking for cookies fails the way it does in a closed browser. */
  loseCookieStore(): void;
  /** The URLs cookies were asked for. */
  cookieUrls(): readonly string[];
}

/**
 * A browser with one page, getting neither the named cookie nor a token:
 * whatever a flow asks it for, there is nothing. `login` runs in it.
 */
function fakeBrowser(): FakeBrowser {
  let pageUrl = LOGIN_URL;
  let isClosed = false;
  let noticeCount = 0;
  let isSignedInButtonPressed = false;
  let heldCookies: readonly FakeCookie[] = [];
  let isCookieStoreLost = false;
  const cookieUrls: string[] = [];
  const page = {
    url: () => pageUrl,
    isClosed: () => isClosed,
    goto: () => Promise.resolve(null),
    // What a token request gets.
    evaluate: () => Promise.resolve(null),
    context: () => context,
  } as unknown as Page;
  const context = {
    newPage: () => Promise.resolve(page),
    on: () => undefined,
    pages: () => (isClosed ? [] : [page]),
    browser: () => ({ isConnected: () => true }),
    cookies: (url: string) => {
      cookieUrls.push(url);
      return isCookieStoreLost
        ? Promise.reject(new Error('Target closed'))
        : Promise.resolve(heldCookies);
    },
  };
  vi.spyOn(playwrightUtils, 'showLoginNotice').mockImplementation(() => {
    noticeCount += 1;
    return Promise.resolve(isSignedInButtonPressed);
  });
  vi.spyOn(playwrightUtils, 'withTempBrowserContext').mockImplementation(
    (_storage, _options, callback) =>
      callback({ browser: {}, context } as unknown as playwrightUtils.BrowserWithContext)
  );
  return {
    page,
    goTo: (url) => {
      pageUrl = url;
    },
    close: () => {
      isClosed = true;
    },
    noticeCount: () => noticeCount,
    pressSignedInButton: () => {
      isSignedInButtonPressed = true;
    },
    holdCookies: (cookies) => {
      heldCookies = cookies;
    },
    loseCookieStore: () => {
      isCookieStoreLost = true;
    },
    cookieUrls: () => cookieUrls,
  };
}

/** Let the login wait in the browser as it is for this long. */
async function waitInBrowser(
  session: ServiceSession,
  browser: FakeBrowser,
  milliseconds: number
): Promise<void> {
  await session.whileWaitingForLogin(browser.page);
  await vi.advanceTimersByTimeAsync(milliseconds);
  await session.whileWaitingForLogin(browser.page);
}

function permanentRedirect(url: string, location: string): Response {
  return {
    url: () => url,
    status: () => 301,
    headersArray: () => Promise.resolve([{ name: 'Location', value: location }]),
    text: () => Promise.resolve(''),
  } as unknown as Response;
}

/** A response to a request of the page that carried an Authorization header. */
function responseToAuthorizedRequest(url: string, authorizationHeader: string, status = 200) {
  return {
    url: () => url,
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headersArray: () => Promise.resolve([]),
    text: () => Promise.resolve(''),
    request: () => ({
      headerValue: (name: string) =>
        Promise.resolve(name.toLowerCase() === 'authorization' ? authorizationHeader : null),
    }),
  } as unknown as Response;
}

/** Start a login, let the user say they are signed in, and return what comes of it. */
async function loginConfirmedByUser(
  session: ServiceSession,
  browser: FakeBrowser
): Promise<unknown> {
  const outcome = session.login({} as unknown as EncryptedStorage).then(
    (result) => result.credentials,
    (error: unknown) => error
  );
  browser.goTo(SIGNED_IN_URL);
  await vi.advanceTimersByTimeAsync(LONG_MS);
  browser.pressSignedInButton();
  await vi.advanceTimersByTimeAsync(NOT_LONG_MS);
  return outcome;
}

const SERVICE_COOKIES: readonly FakeCookie[] = [
  { name: 'app_session', value: 'abc' },
  { name: 'emptied', value: '' },
  { name: 'csrftoken', value: 'def' },
];
const SERVICE_COOKIE_CREDENTIALS = new RawCurlCredentials([
  '-H',
  'Cookie: app_session=abc; csrftoken=def',
]);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(FLOW_NAMES)('a %s login that finds nothing', (flowName) => {
  it('says so once the browser has been past the login page for long', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.goTo(SIGNED_IN_URL);
    await waitInBrowser(session, browser, NOT_LONG_MS);
    expect(browser.noticeCount()).toBe(0);
    await waitInBrowser(session, browser, LONG_MS);
    expect(browser.noticeCount()).toBeGreaterThan(0);
  });

  it.each([LOGIN_URL, `${LOGIN_URL}?next=/home`, IDENTITY_PROVIDER_URL])(
    'says nothing while the browser is at %s',
    async (url) => {
      const session = sessionFor(flowName);
      const browser = fakeBrowser();
      browser.goTo(url);
      await waitInBrowser(session, browser, LONG_MS);
      expect(browser.noticeCount()).toBe(0);
    }
  );

  it('starts waiting afresh when the browser returns to the login page', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.goTo(SIGNED_IN_URL);
    await waitInBrowser(session, browser, NOT_LONG_MS);
    browser.goTo(LOGIN_URL);
    await waitInBrowser(session, browser, LONG_MS);
    browser.goTo(SIGNED_IN_URL);
    await waitInBrowser(session, browser, NOT_LONG_MS);
    expect(browser.noticeCount()).toBe(0);
  });

  it('puts the notice back after a navigation', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.goTo(SIGNED_IN_URL);
    await waitInBrowser(session, browser, LONG_MS);
    const noticeCountBefore = browser.noticeCount();
    await waitInBrowser(session, browser, NOT_LONG_MS);
    expect(browser.noticeCount()).toBeGreaterThan(noticeCountBefore);
  });

  it('takes a permanently redirected login page for the login page', async () => {
    const redirectedLoginUrl = 'https://www.example.com/login';
    const session = sessionFor(flowName, 'https://www.example.com');
    const browser = fakeBrowser();
    await session.onResponse(permanentRedirect(LOGIN_URL, redirectedLoginUrl));
    browser.goTo(redirectedLoginUrl);
    await waitInBrowser(session, browser, LONG_MS);
    expect(browser.noticeCount()).toBe(0);
  });

  it.each([
    ['https://example.com/login', 'https://example.com/login/', false],
    ['https://example.com/app/#/login', 'https://example.com/app/#/login?next=/home', false],
    ['https://example.com/app/#/login', 'https://example.com/app/#/home', true],
    ['https://example.com/?page=login', 'https://example.com/?next=home&page=login', false],
    ['https://example.com/?page=login', 'https://example.com/?page=home', true],
  ])(
    'with the login page at %s and the browser at %s, says so: %s',
    async (loginUrl, url, isNoticeExpected) => {
      const session = sessionFor(flowName, undefined, loginUrl);
      const browser = fakeBrowser();
      browser.goTo(url);
      await waitInBrowser(session, browser, LONG_MS);
      expect(browser.noticeCount() > 0).toBe(isNoticeExpected);
    }
  );

  it('reports what was missing when the browser is then closed', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    const failure = session
      .login({} as unknown as EncryptedStorage)
      .catch((error: unknown) => error);
    browser.goTo(SIGNED_IN_URL);
    await vi.advanceTimersByTimeAsync(LONG_MS);
    browser.close();
    await vi.advanceTimersByTimeAsync(NOT_LONG_MS);
    const error = await failure;
    expect(error).toBeInstanceOf(CredentialsNeverFoundError);
    expect((error as Error).message).toContain(
      flowName === 'cookie-capture' ? "the cookie 'sessionid'" : "the 'accessToken' token"
    );
  });

  it.each([
    ['on the login page', LOGIN_URL, LONG_MS],
    ['soon after the login page', SIGNED_IN_URL, NOT_LONG_MS],
  ])('is a plain cancellation when the browser is closed %s', async (_when, url, waitMs) => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    const failure = session
      .login({} as unknown as EncryptedStorage)
      .catch((error: unknown) => error);
    browser.goTo(url);
    await vi.advanceTimersByTimeAsync(waitMs);
    browser.close();
    await vi.advanceTimersByTimeAsync(NOT_LONG_MS);
    const error = await failure;
    expect(error).toBeInstanceOf(LoginCancelledError);
    expect(error).not.toBeInstanceOf(CredentialsNeverFoundError);
  });
});

/** Only cookie-capture has cookies to fall back on; token-capture fails. */
function expectOutcomeWithoutAuthorizationHeader(outcome: unknown, flowName: FlowName): void {
  if (flowName === 'cookie-capture') {
    expect(outcome).toEqual(SERVICE_COOKIE_CREDENTIALS);
  } else {
    expect(outcome).toBeInstanceOf(PageCredentialsNotFoundError);
  }
}

describe.each(FLOW_NAMES)('a %s login the user says is signed in', (flowName) => {
  it('stores the Authorization header the page sends to the service', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.holdCookies(SERVICE_COOKIES);
    await session.onResponse(
      responseToAuthorizedRequest('https://example.com/api/items', 'Bearer earlier')
    );
    await session.onResponse(
      responseToAuthorizedRequest('https://example.com/api/items', 'Bearer latest')
    );
    expect(await loginConfirmedByUser(session, browser)).toEqual(
      new AuthorizationBare('Bearer latest')
    );
  });

  it('falls back on the cookies of the service in cookie-capture alone', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.holdCookies(SERVICE_COOKIES);
    expectOutcomeWithoutAuthorizationHeader(await loginConfirmedByUser(session, browser), flowName);
    expect(browser.cookieUrls()).toEqual(
      flowName === 'cookie-capture' ? expect.arrayContaining(['https://example.com/']) : []
    );
  });

  it.each([
    ['another site', 'https://example.com.other.example/api/items', 200],
    ['the service outside its base API URL', 'https://example.com/telemetry', 200],
    ['the service, which turned it down', 'https://example.com/api/items', 401],
  ])('leaves aside an Authorization header sent to %s', async (_where, url, status) => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.holdCookies(SERVICE_COOKIES);
    await session.onResponse(responseToAuthorizedRequest(url, 'Bearer other', status));
    expectOutcomeWithoutAuthorizationHeader(await loginConfirmedByUser(session, browser), flowName);
  });

  it('fails when the page has nothing to store', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.holdCookies([{ name: 'emptied', value: '' }]);
    const error = await loginConfirmedByUser(session, browser);
    expect(error).toBeInstanceOf(PageCredentialsNotFoundError);
    expect((error as Error).message).toContain(
      flowName === 'cookie-capture' ? "the cookie 'sessionid'" : "the 'accessToken' token"
    );
  });

  it('stores nothing before the user says so', async () => {
    const session = sessionFor(flowName);
    const browser = fakeBrowser();
    browser.holdCookies(SERVICE_COOKIES);
    await session.onResponse(
      responseToAuthorizedRequest('https://example.com/api/items', 'Bearer page-token')
    );
    browser.goTo(SIGNED_IN_URL);
    await waitInBrowser(session, browser, LONG_MS);
    await waitInBrowser(session, browser, LONG_MS);
    expect(browser.noticeCount()).toBeGreaterThan(0);
    expect((session as SimpleServiceSession).capturedCredentials).toBeNull();
  });
});

describe('a cookie-capture login', () => {
  it('asks on another route of the login page address, without taking its cookie there', async () => {
    const session = sessionFor('cookie-capture', undefined, 'https://example.com/?page=login');
    const browser = fakeBrowser();
    browser.holdCookies([{ name: 'sessionid', value: 'possibly-stale' }]);
    browser.goTo('https://example.com/?page=home');
    await waitInBrowser(session, browser, LONG_MS);
    expect(browser.noticeCount()).toBeGreaterThan(0);
    expect((session as SimpleServiceSession).capturedCredentials).toBeNull();
  });

  it('keeps the cookie it waited for when that arrives as the user says so', async () => {
    const session = sessionFor('cookie-capture');
    const browser = fakeBrowser();
    vi.mocked(playwrightUtils.showLoginNotice).mockImplementation(async () => {
      await session.onResponse({
        url: () => SIGNED_IN_URL,
        status: () => 200,
        ok: () => true,
        headersArray: () => Promise.resolve([{ name: 'Set-Cookie', value: 'sessionid=fresh' }]),
        request: () => ({ headerValue: () => Promise.resolve(null) }),
      } as unknown as Response);
      return true;
    });
    const outcome = session.login({} as unknown as EncryptedStorage).then(
      (result) => result.credentials,
      (error: unknown) => error
    );
    browser.goTo(SIGNED_IN_URL);
    await vi.advanceTimersByTimeAsync(LONG_MS);
    expect(await outcome).toEqual(new RawCurlCredentials(['-H', 'Cookie: sessionid=fresh']));
  });

  it('reports what was missing when the browser is closed as its cookies are read', async () => {
    const session = sessionFor('cookie-capture');
    const browser = fakeBrowser();
    const outcome = session.login({} as unknown as EncryptedStorage).then(
      (result) => result.credentials,
      (error: unknown) => error
    );
    browser.goTo(SIGNED_IN_URL);
    await vi.advanceTimersByTimeAsync(LONG_MS);
    browser.loseCookieStore();
    browser.pressSignedInButton();
    await vi.advanceTimersByTimeAsync(NOT_LONG_MS);
    expect(await outcome).toBeInstanceOf(CredentialsNeverFoundError);
  });
});
