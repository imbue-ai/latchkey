/**
 * Typeform MCP service: Typeform's remote MCP server for forms, automations,
 * contacts and response insights. Endpoints and scopes come from
 * https://api.typeform.com/.well-known/oauth-protected-resource and
 * https://api.typeform.com/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const TYPEFORM_MCP = new RemoteMcpService({
  name: 'typeform-mcp',
  displayName: 'Typeform MCP',
  mcpEndpoint: 'https://api.typeform.com/mcp',
  // The EU data center has its own host behind the same authorization server.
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
    'Accounts in the EU data center use https://api.eu.typeform.com/mcp as the endpoint.',
});
