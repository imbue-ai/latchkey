/**
 * What the capture login flows share: telling whether the browser has moved
 * past the login page.
 */

import type { Page, Response } from 'playwright';
import { type Service, SimpleServiceSession } from '../base.js';

/** Identity of a page for telling the login page apart: origin and path. */
function pageIdentity(url: URL): string {
  return `${url.origin}${url.pathname}`;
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

export abstract class CaptureSession extends SimpleServiceSession {
  private readonly credentialUrl: URL;
  /**
   * The login page under every URL it is known by: the registered login URL,
   * and wherever that permanently redirects to.
   */
  private loginPageUrls: readonly URL[];

  /**
   * @param credentialUrl - Where the credential lives: with the login page, it
   *   says which origins are the service.
   */
  constructor(service: Service, appNamePrefix: string, credentialUrl: URL) {
    super(service, appNamePrefix);
    this.credentialUrl = credentialUrl;
    this.loginPageUrls = [new URL(service.loginUrl)];
  }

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

  override async onResponse(response: Response): Promise<void> {
    await this.rememberLoginPageRedirect(response);
    await super.onResponse(response);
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
}
