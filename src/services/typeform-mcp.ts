/**
 * Typeform MCP service: Typeform's remote MCP server for forms, automations,
 * contacts and response insights. Endpoints and scopes come from
 * https://api.typeform.com/.well-known/oauth-protected-resource and
 * https://api.typeform.com/.well-known/oauth-authorization-server.
 *
 * Typeform's documentation (https://www.typeform.com/developers/mcp/core-concepts/)
 * prefers Client ID Metadata Documents and describes dynamic client
 * registration as limited to an allowlist. The registration endpoint does
 * accept an unlisted public client as of December 2026; should it stop, the
 * login needs a client id prepared with `latchkey auth prepare`.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { fetchAccountFromEndpoint, tryParseJson } from '../apiCredentials/account.js';
import { RemoteMcpService } from './core/remoteMcp.js';

export class TypeformMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'typeform-mcp',
      displayName: 'Typeform MCP',
      mcpEndpoint: 'https://api.typeform.com/mcp',
      // The host for accounts in "EU data center 1", which is served by the same
      // authorization server and so accepts the same token. "EU data center 2"
      // (api.typeform.eu) is a separate stack with its own issuer and is not covered.
      additionalBaseApiUrls: ['https://api.eu.typeform.com/'],
      oauth: {
        authorizationEndpoint: 'https://api.typeform.com/oauth/authorize',
        tokenEndpoint: 'https://api.typeform.com/oauth/token',
        registrationEndpoint: 'https://api.typeform.com/oauth/register',
      },
      // The scopes the server's 401 challenge names, plus the one for a refresh token.
      scopes: [
        'offline_access',
        'accounts:read',
        'automations:read',
        'automations:write',
        'contacts:read',
        'contacts:write',
        'forms:read',
        'forms:write',
        'pages:read',
        'pages:write',
        'responses:read',
        'responses:write',
        'insights:read',
        'packages:read',
        'subscriptions:read',
        'webhooks:read',
        'webhooks:write',
        'workspaces:read',
        'workspaces:write',
        'studies:read',
        'sessions:read',
      ],
      info:
        'https://www.typeform.com/developers/mcp/. ' +
        'Call the `accounts-list_accounts` tool first: nearly every other tool needs the account id it returns. ' +
        'Accounts in "EU data center 1" use https://api.eu.typeform.com/mcp as the endpoint. ' +
        'Accounts in "EU data center 2" (https://api.typeform.eu/mcp) are not supported.',
    });
  }

  // No MCP tool names the user, but the REST API on the same host accepts the
  // MCP token and does.
  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      ['https://api.typeform.com/me'],
      (responseBody) => (tryParseJson(responseBody) as { email?: string } | null)?.email ?? null
    );
  }
}

export const TYPEFORM_MCP = new TypeformMcp();
