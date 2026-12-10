/**
 * Tests for what a browser followup session does once its automation fails:
 * offer the manual credential form, unless the failure is one the user could
 * not work around by hand, and check what is pasted into that form.
 *
 * Browser-free: the context and page are stand-ins exposing only what the
 * failure handling touches, and the spinner is disabled so the only page ever
 * opened is the form's.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser, BrowserContext, Page, Response } from 'playwright';
import { AuthorizationBearer, type ApiCredentials } from '../src/apiCredentials/base.js';
import { resetAsyncSubprocessRunner, setAsyncSubprocessRunner } from '../src/curl.js';
import {
  BrowserFollowupServiceSession,
  FollowupWork,
  LoginFailedError,
  UnrecoverableLoginFailedError,
  type ManualCredentialForm,
} from '../src/services/core/base.js';
import { HUGGINGFACE } from '../src/services/huggingface.js';

// The spinner page is not part of what is tested here. The configuration is
// read from the environment when the modules load, hence the hoisting.
vi.hoisted(() => {
  process.env.LATCHKEY_DISABLE_SPINNER = '1';
});

class FailingFollowupSession extends BrowserFollowupServiceSession {
  protected readonly followupWork = FollowupWork.CreateApiToken;
  override readonly manualCredentialForm: ManualCredentialForm = {
    instructions: 'Create a token by hand.',
    fields: [{ name: 'token', label: 'Token' }],
    buildCredentials: (values) => new AuthorizationBearer(values.get('token')),
  };

  constructor(private readonly failure: Error) {
    super(HUGGINGFACE, 'latchkey');
  }

  onResponse(_response: Response): void {
    // The login phase is not exercised here.
  }

  protected isLoginComplete(): boolean {
    return true;
  }

  protected performBrowserFollowup(): Promise<ApiCredentials | null> {
    return Promise.reject(this.failure);
  }

  finalize(context: BrowserContext): Promise<ApiCredentials | null> {
    return this.finalizeCredentials({} as Browser, context);
  }
}

interface FakeBrowser {
  readonly context: BrowserContext;
  /** How many pages were opened, i.e. whether the form was shown. */
  readonly getOpenedPageCount: () => number;
  /** Whether the form is up and wired to take a submission. */
  readonly isFormReady: () => boolean;
  /** Submit values the way the form's page does, resolving to what the page is told. */
  readonly submitForm: (values: Record<string, string>) => Promise<unknown>;
  readonly closeBrowser: () => void;
}

function createFakeBrowser(): FakeBrowser {
  let openedPageCount = 0;
  let isFormRendered = false;
  let submitCredentials: ((submitted: unknown) => Promise<unknown>) | undefined;
  const closeListeners: (() => void)[] = [];

  const page = {
    isClosed: () => false,
    bringToFront: () => Promise.resolve(),
    exposeFunction: (_name: string, binding: (submitted: unknown) => Promise<unknown>) => {
      submitCredentials = binding;
      return Promise.resolve();
    },
    evaluate: () => {
      isFormRendered = true;
      return Promise.resolve(undefined);
    },
    on: (event: string, listener: () => void) => {
      if (event === 'close') {
        closeListeners.push(listener);
      }
    },
  } as unknown as Page;

  const context = {
    newPage: () => {
      openedPageCount += 1;
      return Promise.resolve(page);
    },
    on: () => undefined,
    browser: () => ({ on: () => undefined }),
  } as unknown as BrowserContext;

  return {
    context,
    getOpenedPageCount: () => openedPageCount,
    isFormReady: () => isFormRendered && submitCredentials !== undefined,
    submitForm: (values) => Promise.resolve(submitCredentials?.(values)),
    closeBrowser: () => {
      for (const listener of closeListeners) {
        listener();
      }
    },
  };
}

describe('browser followup failure recovery', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetAsyncSubprocessRunner();
  });

  it('offers the manual credential form after an ordinary failure', async () => {
    const browser = createFakeBrowser();
    const failure = new LoginFailedError('The token page changed.');
    const session = new FailingFollowupSession(failure);

    const finalization = session.finalize(browser.context);
    await vi.waitFor(() => {
      expect(browser.getOpenedPageCount()).toBe(1);
    });
    browser.closeBrowser();

    await expect(finalization).rejects.toBe(failure);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it('reports an unrecoverable failure straight away, without the form', async () => {
    const browser = createFakeBrowser();
    const failure = new UnrecoverableLoginFailedError('Your user may not create apps.');
    const session = new FailingFollowupSession(failure);

    await expect(session.finalize(browser.context)).rejects.toBe(failure);
    expect(browser.getOpenedPageCount()).toBe(0);
    expect(console.error).not.toHaveBeenCalled();
  });

  // The curl output is that of the credential check: the response body, then
  // the HTTP status code on the final line.
  it.each([
    [
      'the service could not be asked about them',
      '\n000',
      'Latchkey could not check these credentials with Hugging Face right now. ' +
        'Please try again in a moment.',
    ],
    [
      'the service turns them down',
      '{"error":"Invalid username or password."}\n401',
      'Hugging Face did not accept these credentials (invalid). Please check them and try again.',
    ],
  ])('refuses pasted credentials when %s', async (_situation, checkOutput, problem) => {
    setAsyncSubprocessRunner(() =>
      Promise.resolve({ returncode: 0, stdout: Buffer.from(checkOutput), stderr: '' })
    );
    const browser = createFakeBrowser();
    const failure = new LoginFailedError('The token page changed.');
    const session = new FailingFollowupSession(failure);

    const finalization = session.finalize(browser.context);
    await vi.waitFor(() => {
      expect(browser.isFormReady()).toBe(true);
    });

    expect(await browser.submitForm({ token: 'hf_pasted_by_hand' })).toEqual({ problem });

    // A refusal leaves the form up, so the session only ends once the browser goes.
    browser.closeBrowser();
    await expect(finalization).rejects.toBe(failure);
  });
});
