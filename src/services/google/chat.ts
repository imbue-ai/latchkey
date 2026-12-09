import { GoogleService, type GoogleServiceConfig } from './base.js';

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

export class GoogleChat extends GoogleService {
  readonly name = 'google-chat';
  readonly displayName = 'Google Chat';
  readonly baseApiUrls = ['https://chat.googleapis.com/'] as const;
  readonly info =
    'https://developers.google.com/workspace/chat/api/reference/rest. ' +
    'Works only with Google Workspace accounts. ' +
    'If needed, run "latchkey auth browser-prepare google-chat" to create an OAuth client first. ' +
    'It may take a few minutes before the OAuth client is ready to use. ' +
    'Reading needs nothing more, but requests that write (sending a message, creating a space) ' +
    'also need a Chat app configured in the OAuth client\'s Google Cloud project: ' +
    'https://developers.google.com/workspace/chat/configure-chat-api. ' +
    'Requests that end with `ACCESS_TOKEN_SCOPE_INSUFFICIENT` may be caused by some scopes not having been approved during login. ' +
    'Logging in again and approving all the scopes might help in that case.';

  protected readonly config = CONFIG;
}

export const GOOGLE_CHAT = new GoogleChat();
