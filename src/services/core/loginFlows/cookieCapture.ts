/**
 * A generic browser login that works for any cookie-authenticated service:
 * open a URL, watch the `Set-Cookie` headers of the responses that follow, and
 * capture named cookies as the credentials — or, when the browser was already
 * signed in, take them from the browser once the page shows it.
 *
 * The cookie mechanics — reading `Set-Cookie`, deciding where a cookie applies,
 * writing a `Cookie` header — are RFC 6265 and not specific to this flow, but
 * they stay private to it: nothing else needs them, and behind the LoginFlow
 * interface nobody has to care how this flow works. If cookie handling is ever
 * wanted elsewhere, this is the part to lift back out into a module of its own.
 *
 * The flow interprets the registered parameters; the session it creates holds
 * the cookies of one login.
 *
 * Nothing here is service-specific — the cookie names come from whoever
 * registered the service, as the parameters of the `cookie-capture` login flow.
 */

import type { Page, Response } from 'playwright';
import { z } from 'zod';
import {
  type ApiCredentials,
  ApiCredentialStatus,
  RawCurlCredentials,
} from '../../../apiCredentials/base.js';
import { Service, type ServiceSession } from '../base.js';
import { parseLoginFlowParams, type LoginFlow, type LoginFlowClass } from './base.js';
import { CaptureSession } from './captureSession.js';

/** A cookie reduced to what goes into a `Cookie` header. */
interface CookiePair {
  readonly name: string;
  readonly value: string;
}

/** A `Set-Cookie` header, reduced to what decides where a cookie applies. */
interface ParsedSetCookie {
  readonly name: string;
  readonly value: string;
  /**
   * Effective domain, without the leading dot: the `Domain` attribute if
   * present, otherwise the host of the response that set the cookie.
   */
  readonly domain: string;
  readonly path: string;
  /** Whether the header removes the cookie rather than setting it. */
  readonly isDeletion: boolean;
}

/**
 * The path a cookie without a `Path` attribute applies to: the directory of the
 * request path (RFC 6265 §5.1.4).
 */
function defaultCookiePath(responseUrl: URL): string {
  const path = responseUrl.pathname;
  if (!path.startsWith('/')) {
    return '/';
  }
  const lastSeparatorIndex = path.lastIndexOf('/');
  return lastSeparatorIndex === 0 ? '/' : path.slice(0, lastSeparatorIndex);
}

function isExpired(expiresAttribute: string): boolean {
  const expiresAt = Date.parse(expiresAttribute);
  return !Number.isNaN(expiresAt) && expiresAt <= Date.now();
}

/**
 * Parse one `Set-Cookie` header value, as sent by the response at
 * `responseUrl`. Returns null when it is not a usable cookie definition at all.
 */
function parseSetCookieHeader(headerValue: string, responseUrl: URL): ParsedSetCookie | null {
  const [nameValuePair = '', ...attributeParts] = headerValue.split(';');
  const separatorIndex = nameValuePair.indexOf('=');
  if (separatorIndex <= 0) {
    return null;
  }
  const name = nameValuePair.slice(0, separatorIndex).trim();
  const value = nameValuePair.slice(separatorIndex + 1).trim();

  let domain = responseUrl.hostname.toLowerCase();
  let path = defaultCookiePath(responseUrl);
  // An empty value is how a cookie is cleared without an explicit expiry.
  let isDeletion = value === '';

  for (const attributePart of attributeParts) {
    const attributeSeparatorIndex = attributePart.indexOf('=');
    const attributeName = (
      attributeSeparatorIndex === -1
        ? attributePart
        : attributePart.slice(0, attributeSeparatorIndex)
    )
      .trim()
      .toLowerCase();
    const attributeValue =
      attributeSeparatorIndex === -1 ? '' : attributePart.slice(attributeSeparatorIndex + 1).trim();

    if (attributeName === 'domain' && attributeValue !== '') {
      domain = attributeValue.replace(/^\./, '').toLowerCase();
    } else if (attributeName === 'path' && attributeValue.startsWith('/')) {
      path = attributeValue;
    } else if (attributeName === 'max-age' && Number(attributeValue) <= 0) {
      isDeletion = true;
    } else if (attributeName === 'expires' && isExpired(attributeValue)) {
      isDeletion = true;
    }
  }

  return { name, value, domain, path, isDeletion };
}

/**
 * Whether a browser would send this cookie to the given URL: the URL's host is
 * the cookie's domain or below it, and its path is under the cookie's path.
 */
function doesCookieApplyTo(cookie: ParsedSetCookie, url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (host !== cookie.domain && !host.endsWith(`.${cookie.domain}`)) {
    return false;
  }
  const path = url.pathname === '' ? '/' : url.pathname;
  return path.startsWith(cookie.path);
}

/**
 * Identity of a cookie in the jar. The same name can be set more than once
 * under different scopes, and a browser then sends all of them, so a cookie is
 * only superseded by one of matching name, domain and path.
 */
function cookieScopeKey(cookie: ParsedSetCookie): string {
  return `${cookie.name}\n${cookie.domain}\n${cookie.path}`;
}

/**
 * The cookies that would be sent to one URL, built up from the `Set-Cookie`
 * headers of the responses observed so far.
 *
 * Only cookies that apply to the jar's URL are kept, so cookies picked up along
 * the way — from an identity provider on another domain, say — are discarded as
 * they arrive.
 */
class CookieJar {
  private readonly url: URL;
  private readonly cookiesByScope = new Map<string, ParsedSetCookie>();

  constructor(url: URL) {
    this.url = url;
  }

  /**
   * Take in the `Set-Cookie` headers of one response: cookies it sets are
   * recorded, and cookies it clears are dropped.
   */
  accept(setCookieHeaderValues: readonly string[], responseUrl: URL): void {
    for (const headerValue of setCookieHeaderValues) {
      const cookie = parseSetCookieHeader(headerValue, responseUrl);
      if (cookie === null || !doesCookieApplyTo(cookie, this.url)) {
        continue;
      }
      if (cookie.isDeletion) {
        this.cookiesByScope.delete(cookieScopeKey(cookie));
      } else {
        this.cookiesByScope.set(cookieScopeKey(cookie), cookie);
      }
    }
  }

  has(name: string): boolean {
    return [...this.cookiesByScope.values()].some((cookie) => cookie.name === name);
  }

  /**
   * The cookies of the given names. A name can appear more than once — set both
   * host-only and domain-wide, say — and a browser sends every one of them.
   */
  cookiesNamed(names: readonly string[]): readonly CookiePair[] {
    return [...this.cookiesByScope.values()]
      .filter((cookie) => names.includes(cookie.name))
      .map((cookie) => ({ name: cookie.name, value: cookie.value }));
  }
}

/**
 * Render cookies as the value of a single `Cookie` header.
 *
 * One header carrying every pair separated by `'; '` is the only portable
 * form: RFC 6265 has the user agent send one `Cookie` header, and servers that
 * see several header lines commonly read just the first.
 */
function formatCookieHeaderValue(cookies: readonly CookiePair[]): string {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

const CookieCaptureParamsSchema = z
  .object({
    /** Cookie names to capture. The login completes once all of them exist. */
    cookieKeys: z.array(z.string().min(1)).min(1),
    /**
     * URL the cookies must apply to. Defaults to the service's login URL, which
     * is right unless sign-in happens on a different host than the API.
     */
    cookieUrl: z.url().optional(),
  })
  .strict();

type CookieCaptureParams = z.infer<typeof CookieCaptureParamsSchema>;

/** Store captured cookies the way `latchkey auth set -H` would. */
function buildCookieCredentials(cookies: readonly CookiePair[]): ApiCredentials {
  return new RawCurlCredentials(['-H', `Cookie: ${formatCookieHeaderValue(cookies)}`]);
}

function quoteCookieKeys(cookieKeys: readonly string[]): string {
  return cookieKeys.map((cookieKey) => `'${cookieKey}'`).join(', ');
}

function setCookieHeaderValues(headers: readonly { name: string; value: string }[]): string[] {
  return headers
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value);
}

/**
 * How often the browser's own cookies are looked at while waiting. Cheap to
 * read, but a service with a credential check pays a request for each look.
 */
const EXISTING_COOKIE_CHECK_INTERVAL_MS = 1_000;

/**
 * One run of the flow. A jar remembers the cookies as responses arrive; all
 * this adds is which names the service asked for, and the rule that the login
 * is done once every one of them has turned up.
 *
 * A browser that opens already signed in — restored from saved browser state,
 * or imported from Chrome — never sees those cookies set, so the session also
 * takes them from the browser itself once the page shows a signed-in session.
 */
class CookieCaptureSession extends CaptureSession {
  private readonly jar: CookieJar;
  private readonly cookieUrl: URL;
  private readonly cookieKeys: readonly string[];
  private lastExistingCookieCheckAt = 0;

  constructor(
    service: Service,
    appNamePrefix: string,
    cookieUrl: URL,
    cookieKeys: readonly string[]
  ) {
    super(
      service,
      appNamePrefix,
      cookieUrl,
      `the ${cookieKeys.length === 1 ? 'cookie' : 'cookies'} ${quoteCookieKeys(cookieKeys)}`
    );
    this.jar = new CookieJar(cookieUrl);
    this.cookieUrl = cookieUrl;
    this.cookieKeys = cookieKeys;
  }

  protected async getApiCredentialsFromResponse(
    response: Response
  ): Promise<ApiCredentials | null> {
    const headers = await response.headersArray();
    this.jar.accept(setCookieHeaderValues(headers), new URL(response.url()));
    if (!this.cookieKeys.every((cookieKey) => this.jar.has(cookieKey))) {
      return null;
    }
    return buildCookieCredentials(this.jar.cookiesNamed(this.cookieKeys));
  }

  /** The cookies the browser would send to the cookie URL. */
  private async readBrowserCookies(page: Page): Promise<readonly CookiePair[]> {
    const browserCookies = await page.context().cookies(this.cookieUrl.href);
    return browserCookies
      .filter((cookie) => cookie.value !== '')
      .map(({ name, value }) => ({ name, value }));
  }

  /**
   * Take the cookies the browser already holds, for a session that was signed
   * in before the login started and so never has them set again.
   *
   * Only once the page has left the login page for the service: a cookie the
   * browser started out with can be stale server-side, and taking it the
   * moment the page opens would store a dead credential without the user ever
   * seeing a login page.
   *
   * The browser's cookie store is read rather than `document.cookie`, because
   * session cookies are commonly HttpOnly. It already reflects every
   * `Set-Cookie` of this login, deletions included, and only holds cookies
   * that apply to the cookie URL — the same rules the jar follows.
   */
  protected override async lookForCredentials(page: Page): Promise<ApiCredentials | null> {
    if (
      this.apiCredentials !== null ||
      Date.now() - this.lastExistingCookieCheckAt < EXISTING_COOKIE_CHECK_INTERVAL_MS ||
      !this.hasLeftLoginPageForService(page)
    ) {
      return null;
    }
    this.lastExistingCookieCheckAt = Date.now();

    let browserCookies: readonly CookiePair[];
    try {
      browserCookies = await this.readBrowserCookies(page);
    } catch {
      // The browser is going away; the wait loop notices that by itself.
      return null;
    }
    const namedCookies = browserCookies.filter((cookie) => this.cookieKeys.includes(cookie.name));
    if (
      !this.cookieKeys.every((cookieKey) =>
        namedCookies.some((cookie) => cookie.name === cookieKey)
      )
    ) {
      return null;
    }
    const credentials = buildCookieCredentials(namedCookies);

    // A service that can check credentials gets to turn down a stale session
    // the page did not give away. Most cannot, and say Unknown.
    let status: ApiCredentialStatus;
    try {
      status = await this.service.checkApiCredentials(credentials);
    } catch {
      return null;
    }
    return status === ApiCredentialStatus.Invalid ? null : credentials;
  }

  /** The session cookie is among the browser's, if not under the registered name. */
  protected override async findOtherPageCredentials(page: Page): Promise<ApiCredentials | null> {
    const cookies = await this.readBrowserCookies(page);
    return cookies.length === 0 ? null : buildCookieCredentials(cookies);
  }
}

/**
 * The flow. Its statics are the kind of automation — what `--login-flow`
 * selects — and an instance is that kind configured with one service's
 * parameters, ready to create a session per login.
 */
export class CookieCaptureLoginFlow implements LoginFlow {
  /** Value of `--login-flow`. Not `name`, which every class already has. */
  static readonly flowName = 'cookie-capture';

  static readonly summary =
    'Open the login URL and capture named session cookies once they are set.';

  static readonly details = [
    'Parameters:',
    '  cookieKeys  Names of the cookies to capture. Required. Stored together as',
    '              one "Cookie: a=1; b=2" header once all of them are set.',
    '  cookieUrl   URL the cookies must apply to. Defaults to the login URL.',
    '',
    'The cookies are read from responses during sign-in, and from the browser',
    'once it has left the login URL (a browser that opens already signed in is',
    'never sent them again). The login URL should therefore redirect a signed-in',
    'user elsewhere. A permanent redirect (301 or 308) does not count as that: its',
    'target is taken to be the login page under another address, so a login URL',
    'that moves to another host, such as "www", works as well.',
    '',
    'When the cookies do not turn up, the browser offers an "I\'m signed in!"',
    'button after a while. Pressing it stores the Authorization header the page',
    'itself sends to the base API URL, or else every cookie that applies to the',
    'cookie URL. Closing the browser instead reports which cookies the login was',
    'waiting for.',
    '',
    'Example:',
    '  $ latchkey services register my-intranet \\',
    '      --base-api-url="https://intranet.example.com/api/" \\',
    '      --login-url="https://intranet.example.com/login" \\',
    '      --login-flow=cookie-capture \\',
    '      --login-flow-params=\'{"cookieKeys": ["sessionid", "csrftoken"]}\'',
  ].join('\n');

  static readonly paramsSchema = CookieCaptureParamsSchema;

  private readonly params: CookieCaptureParams;

  constructor(rawParams: unknown) {
    this.params = parseLoginFlowParams(CookieCaptureLoginFlow, rawParams);
  }

  describe(loginUrl: string): string {
    const quotedKeys = quoteCookieKeys(this.params.cookieKeys);
    return (
      `\`latchkey auth browser\` opens ${loginUrl} and stores the ${quotedKeys} ` +
      `cookies of ${this.params.cookieUrl ?? loginUrl} as the credentials once they are set.`
    );
  }

  /**
   * The cookies are looked for wherever they would be sent: the page the login
   * starts from, unless the parameters name somewhere else.
   */
  createSession(service: Service, appNamePrefix: string): ServiceSession {
    return new CookieCaptureSession(
      service,
      appNamePrefix,
      new URL(this.params.cookieUrl ?? service.loginUrl),
      this.params.cookieKeys
    );
  }
}

// TypeScript has no `static implements`, so this is where the class side of the
// flow is checked. The registry checks it again, but the error lands here.
CookieCaptureLoginFlow satisfies LoginFlowClass;
