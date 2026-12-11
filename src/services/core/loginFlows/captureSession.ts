/**
 * What the capture login flows share: telling whether the browser has moved
 * past the login page, and what happens when it has and nothing turns up.
 */

import type { Page, Response } from 'playwright';
import { type ApiCredentials, AuthorizationBare } from '../../../apiCredentials/base.js';
import { showLoginNotice } from '../../../playwrightUtils.js';
import {
  doesServiceMatchUrl,
  LoginCancelledError,
  LoginFailedError,
  type LoginResult,
  type Service,
  SimpleServiceSession,
} from '../base.js';

export class CredentialsNeverFoundError extends LoginFailedError {
  constructor(serviceDisplayName: string, soughtCredential: string) {
    super(
      `Login failed: the browser was closed with ${serviceDisplayName} past its login page ` +
        `and ${soughtCredential} still not found. If the sign-in was complete, the ` +
        "service's --login-flow-params are wrong."
    );
    this.name = 'CredentialsNeverFoundError';
  }
}

export class PageCredentialsNotFoundError extends LoginFailedError {
  constructor(serviceDisplayName: string, soughtCredential: string) {
    super(
      `Login failed: ${soughtCredential} was not found for ${serviceDisplayName}, and nothing ` +
        'could be stored in its place: the page sent no Authorization header to the base API ' +
        "URL. The service's --login-flow-params or --base-api-url are probably wrong."
    );
    this.name = 'PageCredentialsNotFoundError';
  }
}

/** How long the browser may be past the login page before the user is asked. */
const NOTHING_FOUND_NOTICE_DELAY_MS = 20_000;

const NOTHING_FOUND_NOTICE = 'Latchkey is waiting for you to sign in.';
const SIGNED_IN_BUTTON_LABEL = "I'm signed in!";

/** Identity of a page: origin and path, with or without a trailing slash. */
function pageIdentity(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Where a hash-routed app is, as in "#/login", or '' for a URL without a route. */
function hashRoute(url: URL): string {
  return /^#!?\//.test(url.hash) ? (url.hash.split('?')[0] ?? '') : '';
}

/**
 * Whether a URL still has the query parameters and hash route the login URL
 * names. Others, such as "?next=", do not matter.
 */
function hasLoginRoute(loginUrl: URL, url: URL): boolean {
  return (
    [...loginUrl.searchParams].every(([name, value]) =>
      url.searchParams.getAll(name).includes(value)
    ) &&
    (hashRoute(loginUrl) === '' || hashRoute(loginUrl) === hashRoute(url))
  );
}

const PERMANENT_REDIRECT_STATUSES: readonly number[] = [301, 308];

/**
 * Where a response permanently redirects to, or null when it does not.
 *
 * Only permanent redirects count: they are cacheable, so a site uses them to
 * say that a URL lives somewhere else for everybody (apex to `www`, http to
 * https), never to send a signed-in user on their way.
 */
async function permanentRedirectTarget(response: Response, responseUrl: URL): Promise<URL | null> {
  if (!PERMANENT_REDIRECT_STATUSES.includes(response.status())) {
    return null;
  }
  const headers = await response.headersArray();
  const location = headers.find((header) => header.name.toLowerCase() === 'location')?.value;
  if (location === undefined) {
    return null;
  }
  try {
    return new URL(location, responseUrl);
  } catch {
    return null;
  }
}

/**
 * A login that waits for a credential the registration named. A wrong name
 * never turns up, so after a while the user gets to say they are signed in,
 * and the login stores what the page itself authorizes its requests with.
 */
export abstract class CaptureSession extends SimpleServiceSession {
  private readonly credentialUrl: URL;
  private readonly soughtCredential: string;
  /**
   * The login page under every URL it is known by: the registered login URL,
   * and wherever that permanently redirects to.
   */
  private loginPageUrls: readonly URL[];
  private leftLoginPageAt: number | null = null;
  /** The Authorization header of the page's latest request the service took. */
  private pageAuthorizationCredentials: ApiCredentials | null = null;

  /**
   * @param credentialUrl - Where the credential lives: with the login page, it
   *   says which origins are the service.
   * @param soughtCredential - What the login looks for, as a failure names it,
   *   e.g. "the cookie 'sessionid'".
   */
  constructor(
    service: Service,
    appNamePrefix: string,
    credentialUrl: URL,
    soughtCredential: string
  ) {
    super(service, appNamePrefix);
    this.credentialUrl = credentialUrl;
    this.soughtCredential = soughtCredential;
    this.loginPageUrls = [new URL(service.loginUrl)];
  }

  /** The flow's own way of getting the credential, run between polls. */
  protected abstract lookForCredentials(page: Page): Promise<ApiCredentials | null>;

  private isLoginPage(url: URL): boolean {
    return this.loginPageUrls.some(
      (loginPageUrl) => pageIdentity(loginPageUrl) === pageIdentity(url)
    );
  }

  /**
   * A login URL that permanently redirects is the same login page under
   * another address, possibly on another host. Without this, a signed-in
   * browser that ends up on that host would never be recognized as back on
   * the service, and a stale one parked on the redirected login page would
   * pass for having left it.
   */
  private async rememberLoginPageRedirect(response: Response): Promise<void> {
    try {
      const responseUrl = new URL(response.url());
      if (!this.isLoginPage(responseUrl)) {
        return;
      }
      const target = await permanentRedirectTarget(response, responseUrl);
      if (target !== null && !this.isLoginPage(target)) {
        this.loginPageUrls = [...this.loginPageUrls, target];
      }
    } catch {
      // Not a response a redirect can be read from.
    }
  }

  private async rememberPageAuthorization(response: Response): Promise<void> {
    try {
      if (!response.ok() || !doesServiceMatchUrl(this.service, response.url())) {
        return;
      }
      const authorizationHeader = await response.request().headerValue('authorization');
      if (authorizationHeader !== null && authorizationHeader !== '') {
        this.pageAuthorizationCredentials = new AuthorizationBare(authorizationHeader);
      }
    } catch {
      // Not a response whose request can be read.
    }
  }

  override async onResponse(response: Response): Promise<void> {
    await this.rememberLoginPageRedirect(response);
    await super.onResponse(response);
    await this.rememberPageAuthorization(response);
  }

  /**
   * Whether the page shows a session that is already signed in: it is back on
   * the service, and not on the login page.
   *
   * An established session redirects away from the login page; a stale one
   * stays there for the user to sign in afresh. Off the service altogether the
   * browser is commonly on an identity provider, mid-login.
   *
   * The service is the origin of the login page, under any of its addresses,
   * or of the credential URL.
   */
  protected hasLeftLoginPageForService(page: Page): boolean {
    let pageUrl: URL;
    try {
      pageUrl = new URL(page.url());
    } catch {
      return false;
    }
    const serviceOrigins = [
      ...this.loginPageUrls.map((loginPageUrl) => loginPageUrl.origin),
      this.credentialUrl.origin,
    ];
    return serviceOrigins.includes(pageUrl.origin) && !this.isLoginPage(pageUrl);
  }

  /**
   * The same, or the page kept the login page's address while its query or
   * hash route moved on, as in an app routed by them. Good enough for asking
   * the user, who can say no, but not for taking cookies.
   */
  private hasLeftLoginRouteForService(page: Page): boolean {
    if (this.hasLeftLoginPageForService(page)) {
      return true;
    }
    const pageUrl = URL.canParse(page.url()) ? new URL(page.url()) : null;
    return (
      pageUrl !== null &&
      this.isLoginPage(pageUrl) &&
      !hasLoginRoute(new URL(this.service.loginUrl), pageUrl)
    );
  }

  private hasFoundNothingForLong(): boolean {
    return (
      this.leftLoginPageAt !== null &&
      Date.now() - this.leftLoginPageAt >= NOTHING_FOUND_NOTICE_DELAY_MS
    );
  }

  /**
   * Show the notice and say whether the user pressed its button. A finished
   * sign-in looks the same as one with a second step to go, so it is theirs
   * to say.
   */
  private async askWhetherSignedIn(page: Page): Promise<boolean> {
    try {
      return await showLoginNotice(page, NOTHING_FOUND_NOTICE, SIGNED_IN_BUTTON_LABEL);
    } catch {
      // The page is navigating or going away; the next poll tries again.
      return false;
    }
  }

  /**
   * What a flow can store from the signed-in page when its requests carry no
   * Authorization header. Nothing, unless the flow says otherwise.
   */
  protected findOtherPageCredentials(_page: Page): Promise<ApiCredentials | null> {
    return Promise.resolve(null);
  }

  override async whileWaitingForLogin(page: Page): Promise<void> {
    const foundCredentials = await this.lookForCredentials(page);
    // Here and below, a response may have completed the login meanwhile.
    this.apiCredentials ??= foundCredentials;
    this.leftLoginPageAt = this.hasLeftLoginRouteForService(page)
      ? (this.leftLoginPageAt ?? Date.now())
      : null;
    if (
      this.apiCredentials !== null ||
      !this.hasFoundNothingForLong() ||
      !(await this.askWhetherSignedIn(page))
    ) {
      return;
    }
    const pageCredentials =
      this.pageAuthorizationCredentials ?? (await this.findOtherPageCredentials(page));
    this.apiCredentials ??= pageCredentials;
    if (this.apiCredentials === null) {
      throw new PageCredentialsNotFoundError(this.service.displayName, this.soughtCredential);
    }
  }

  override async login(
    ...parameters: Parameters<SimpleServiceSession['login']>
  ): Promise<LoginResult> {
    try {
      return await super.login(...parameters);
    } catch (error: unknown) {
      if (error instanceof LoginCancelledError && this.hasFoundNothingForLong()) {
        throw new CredentialsNeverFoundError(this.service.displayName, this.soughtCredential);
      }
      throw error;
    }
  }
}
