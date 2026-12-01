/**
 * Tests for the OpenRouter browser login, with the page, its cookies and the
 * responses fed in by hand instead of by a browser.
 *
 * The bug these pin down: OpenRouter resolves the sign-in inside the page. The
 * document served for /sign-in is the sign-in page even for a user who already
 * has a session, and the move away from it is a client-side route change -- to
 * the marketing root ("/") after a plain sign-in, not to a dashboard path. No
 * document response is ever made for the page the user ends up on, so detection
 * that only watched responses never fired, and `latchkey auth browser
 * openrouter` waited after the user had already signed in.
 */

import { describe, it, expect } from 'vitest';
import type { Page, Response } from 'playwright';
import { OPENROUTER, keyFromCreateResponseBody } from '../src/services/openrouter.js';

const SIGN_IN_URL = 'https://openrouter.ai/sign-in';
const ROOT_URL = 'https://openrouter.ai/';
const ACTIVITY_URL = 'https://openrouter.ai/activity';
const KEYS_URL = 'https://openrouter.ai/workspaces/default/keys';

const SESSION_COOKIE = { name: '__session', value: 'a-jwt', domain: 'openrouter.ai' };

type OpenrouterSession = ReturnType<typeof OPENROUTER.getSession>;
interface Cookie {
  name: string;
  value: string;
  domain: string;
}

function startLogin(): OpenrouterSession {
  return OPENROUTER.getSession('latchkey');
}

/** A page parked at `pageUrl`, whose browser holds `cookies`. */
function pageAt(pageUrl: string, cookies: readonly Cookie[] = []): Page {
  return {
    url: () => pageUrl,
    context: () => ({ cookies: () => Promise.resolve(cookies) }),
  } as unknown as Page;
}

function documentResponse(url: string, status = 200): Response {
  return {
    request: () => ({ resourceType: () => 'document' }),
    url: () => url,
    status: () => status,
  } as unknown as Response;
}

/** isLoginComplete is protected, and the login wait is its only caller. */
function loginComplete(session: OpenrouterSession): boolean {
  return (session as unknown as { isLoginComplete(): boolean }).isLoginComplete();
}

async function seenOnPage(
  session: OpenrouterSession,
  pageUrl: string,
  cookies: readonly Cookie[] = []
): Promise<boolean> {
  await session.whileWaitingForLogin(pageAt(pageUrl, cookies));
  return loginComplete(session);
}

describe('openrouter login noticed from the page and its cookies', () => {
  // The live behaviour: sign-in lands on the marketing root with a session.
  it('completes on the marketing root once the session cookie is there', async () => {
    await expect(seenOnPage(startLogin(), ROOT_URL, [SESSION_COOKIE])).resolves.toBe(true);
  });

  // ...which is also the page a signed-out visitor gets, so the cookie decides.
  it('stays incomplete on the marketing root without a session cookie', async () => {
    await expect(seenOnPage(startLogin(), ROOT_URL)).resolves.toBe(false);
  });

  it('completes once the page is on the activity dashboard', async () => {
    await expect(seenOnPage(startLogin(), ACTIVITY_URL, [SESSION_COOKIE])).resolves.toBe(true);
  });

  it('completes once the page is on a workspace keys page', async () => {
    await expect(seenOnPage(startLogin(), KEYS_URL, [SESSION_COOKIE])).resolves.toBe(true);
  });

  // Clerk also writes a suffixed copy of its cookies; either one will do.
  it('accepts a suffixed session cookie', async () => {
    await expect(
      seenOnPage(startLogin(), ROOT_URL, [
        { name: '__session_NO6jtgZM', value: 'a-jwt', domain: 'openrouter.ai' },
      ])
    ).resolves.toBe(true);
  });

  it('stays incomplete while the page is on the sign-in page', async () => {
    await expect(seenOnPage(startLogin(), SIGN_IN_URL)).resolves.toBe(false);
  });

  // An expired session bounces the browser to the sign-in page. The cookie is
  // still in the jar, and it does not mean the login is usable.
  it('stays incomplete on the sign-in page even with a session cookie', async () => {
    await expect(seenOnPage(startLogin(), SIGN_IN_URL, [SESSION_COOKIE])).resolves.toBe(false);
  });

  it('stays incomplete on an SSO hop on the same host', async () => {
    await expect(
      seenOnPage(startLogin(), 'https://openrouter.ai/sso/start?x=1', [SESSION_COOKIE])
    ).resolves.toBe(false);
  });

  // While the sign-in runs on another host, a cookie left over from earlier is
  // not evidence that this login has finished.
  it('stays incomplete while the page is on the identity provider', async () => {
    await expect(
      seenOnPage(startLogin(), 'https://accounts.google.com/v3/signin/challenge/pwd', [
        SESSION_COOKIE,
      ])
    ).resolves.toBe(false);
  });

  it('ignores a session cookie that belongs to another site', async () => {
    await expect(
      seenOnPage(startLogin(), ROOT_URL, [
        { name: '__session', value: 'a-jwt', domain: 'example.com' },
      ])
    ).resolves.toBe(false);
  });

  it('ignores an emptied session cookie', async () => {
    await expect(
      seenOnPage(startLogin(), ROOT_URL, [
        { name: '__session', value: '', domain: 'openrouter.ai' },
      ])
    ).resolves.toBe(false);
  });

  it('stays incomplete when the page URL cannot be parsed', async () => {
    await expect(seenOnPage(startLogin(), 'not a url', [SESSION_COOKIE])).resolves.toBe(false);
  });

  it('notices the sign-in once and then keeps it', async () => {
    const session = startLogin();
    await session.whileWaitingForLogin(pageAt(ROOT_URL, [SESSION_COOKIE]));
    await session.whileWaitingForLogin(pageAt(SIGN_IN_URL));
    expect(loginComplete(session)).toBe(true);
  });
});

describe('openrouter login noticed from a document response', () => {
  it('completes from a document response for a dashboard page', () => {
    const session = startLogin();
    session.onResponse(documentResponse(KEYS_URL));
    expect(loginComplete(session)).toBe(true);
  });

  it('stays incomplete for a document response on the sign-in page', () => {
    const session = startLogin();
    session.onResponse(documentResponse(SIGN_IN_URL));
    expect(loginComplete(session)).toBe(false);
  });

  // The marketing root is served to signed-out visitors too.
  it('stays incomplete for a document response on the marketing root', () => {
    const session = startLogin();
    session.onResponse(documentResponse(ROOT_URL));
    expect(loginComplete(session)).toBe(false);
  });

  it('stays incomplete for a failed document response', () => {
    const session = startLogin();
    session.onResponse(documentResponse(ACTIVITY_URL, 500));
    expect(loginComplete(session)).toBe(false);
  });

  it('stays incomplete for a subresource response', () => {
    const session = startLogin();
    session.onResponse({
      request: () => ({ resourceType: () => 'fetch' }),
      url: () => 'https://openrouter.ai/api/v1/models',
      status: () => 200,
    } as unknown as Response);
    expect(loginComplete(session)).toBe(false);
  });
});

describe('picking the key out of the create response', () => {
  const FULL_KEY = `sk-or-v1-${'a1b2c3d4'.repeat(8)}`;

  it('takes the whole key when the body also holds a short preview of it', () => {
    const body = JSON.stringify({ data: { key: FULL_KEY, key_preview: 'sk-or-v1-a1b' } });
    expect(keyFromCreateResponseBody(body)).toBe(FULL_KEY);
  });

  it('takes the whole key when the preview comes first', () => {
    const body = `{"preview":"sk-or-v1-a1b","key":"${FULL_KEY}"}`;
    expect(keyFromCreateResponseBody(body)).toBe(FULL_KEY);
  });

  it('does not settle for a fragment', () => {
    expect(keyFromCreateResponseBody('{"preview":"sk-or-v1-a1b"}')).toBeNull();
  });

  it('reports nothing for a body without a key', () => {
    expect(keyFromCreateResponseBody('{"ok":true}')).toBeNull();
  });
});
