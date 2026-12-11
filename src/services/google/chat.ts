import type { Page } from 'playwright';
import { LoginFailedError } from '../core/base.js';
import { DEFAULT_TIMEOUT_MS, GoogleService, type GoogleServiceConfig } from './base.js';

const CONFIG: GoogleServiceConfig = {
  apis: ['chat.googleapis.com'],
  defaultScopes: [
    'https://www.googleapis.com/auth/chat.spaces',
    'https://www.googleapis.com/auth/chat.messages',
    'https://www.googleapis.com/auth/chat.memberships',
    'https://www.googleapis.com/auth/chat.messages.reactions',
    'https://www.googleapis.com/auth/chat.users.readstate',
  ],
  additionalScopes: [
    'https://www.googleapis.com/auth/chat.spaces.readonly',
    'https://www.googleapis.com/auth/chat.messages.readonly',
    'https://www.googleapis.com/auth/chat.memberships.readonly',
    'https://www.googleapis.com/auth/chat.messages.reactions.readonly',
    'https://www.googleapis.com/auth/chat.users.readstate.readonly',
    'https://www.googleapis.com/auth/chat.customemojis.readonly',
    'https://www.googleapis.com/auth/chat.users.sections.readonly',
  ],
};

// Google's limits for a Chat app's name and description.
const CHAT_APP_NAME_MAX_LENGTH = 25;
const CHAT_APP_DESCRIPTION = 'Lets Latchkey call the Chat API';

const CHAT_APP_SAVE_TIMEOUT_MS = 60000;

/**
 * Configure the project's Chat app on the Chat API's configuration page. Without
 * one, some requests made with a user's own token are refused with "Google Chat
 * app not found" (listing space events among them, read-only scopes or not).
 * The app is left non-interactive, so it has no endpoint and nobody can message
 * it.
 *
 * Idempotent: a page whose app-name field is already filled in is left alone.
 */
async function configureChatApp(page: Page, projectSlug: string, appName: string): Promise<void> {
  const configurationUrl = `https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${projectSlug}`;
  await page.goto(configurationUrl, { waitUntil: 'domcontentloaded', timeout: DEFAULT_TIMEOUT_MS });

  // The form's fields carry no stable names or ids, only their labels, so they
  // are told apart by their order: app name, avatar URL, description, ...
  const textInputs = page.locator('raf-runtime-form input[type="text"]');
  const appNameInput = textInputs.nth(0);
  const descriptionInput = textInputs.nth(2);
  await appNameInput.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
  if ((await appNameInput.inputValue()) !== '') {
    return;
  }

  const chatAppName = appName.slice(0, CHAT_APP_NAME_MAX_LENGTH);
  await appNameInput.fill(chatAppName);
  await descriptionInput.fill(CHAT_APP_DESCRIPTION);

  // Interactive features are on by default, and they require endpoint URLs.
  const interactiveFeaturesToggle = page.locator(
    'raf-runtime-form-single-toggle button[role="switch"][aria-checked="true"]'
  );
  if (await interactiveFeaturesToggle.isVisible()) {
    await interactiveFeaturesToggle.click();
    // Turning them off asks for confirmation ("Disable interactive features?").
    const confirmDisableButton = page.locator('mat-dialog-container cfc-progress-button button');
    await confirmDisableButton.click({ timeout: DEFAULT_TIMEOUT_MS });
    await confirmDisableButton.waitFor({ state: 'detached', timeout: DEFAULT_TIMEOUT_MS });
  }

  // The cookie notice pinned to the bottom of the page covers the Save button,
  // so the click goes to the button directly instead of to its position.
  const saveButton = page.locator('.cfc-panel-footer cfc-progress-button button');
  await saveButton.dispatchEvent('click');

  // The page gives no dependable sign that the save went through, so reload it
  // until the app name reads back.
  const deadline = Date.now() + CHAT_APP_SAVE_TIMEOUT_MS;
  for (;;) {
    await page.waitForTimeout(3000);
    await page.goto(configurationUrl, {
      waitUntil: 'domcontentloaded',
      timeout: DEFAULT_TIMEOUT_MS,
    });
    await appNameInput.waitFor({ timeout: DEFAULT_TIMEOUT_MS });
    if ((await appNameInput.inputValue()) === chatAppName) {
      return;
    }
    if (Date.now() > deadline) {
      throw new LoginFailedError(
        `Failed to configure the Chat app at ${configurationUrl}. ` +
          'Fill in an app name and a description there, turn interactive features off, and save.'
      );
    }
  }
}

export class GoogleChat extends GoogleService {
  readonly name = 'google-chat';
  readonly displayName = 'Google Chat';
  // The Chat API says nothing of who is signed in; the OpenID userinfo answer
  // does, and its `sub` is the `users/{id}` the Chat API names that person by.
  readonly baseApiUrls = [
    'https://chat.googleapis.com/',
    'https://openidconnect.googleapis.com/v1/userinfo',
  ] as const;
  readonly info =
    'https://developers.google.com/workspace/chat/api/reference/rest. ' +
    'Works only with Google Workspace accounts. ' +
    'If needed, run "latchkey auth browser-prepare google-chat" to create an OAuth client first; ' +
    'it also configures the Chat app that the API requires in the project. ' +
    'It may take a few minutes before the OAuth client is ready to use. ' +
    'Requests that end with `ACCESS_TOKEN_SCOPE_INSUFFICIENT` may be caused by some scopes not having been approved during login. ' +
    'Logging in again and approving all the scopes might help in that case.';

  protected readonly config = CONFIG;

  override configureProject(page: Page, projectSlug: string, appName: string): Promise<void> {
    return configureChatApp(page, projectSlug, appName);
  }
}

export const GOOGLE_CHAT = new GoogleChat();
