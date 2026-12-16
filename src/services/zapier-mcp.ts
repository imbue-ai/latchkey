/**
 * Zapier MCP service: Zapier's remote MCP server, which runs actions in the
 * apps connected to the user's Zapier account. Endpoints and scopes come from
 * https://mcp.zapier.com/.well-known/oauth-protected-resource/api/v1/connect
 * and https://mcp.zapier.com/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const ZAPIER_MCP = new RemoteMcpService({
  name: 'zapier-mcp',
  displayName: 'Zapier MCP',
  mcpEndpoint: 'https://mcp.zapier.com/api/v1/connect',
  oauth: {
    authorizationEndpoint: 'https://mcp.zapier.com/oauth/authorize',
    tokenEndpoint: 'https://mcp.zapier.com/api/v1/oauth/token',
    registrationEndpoint: 'https://mcp.zapier.com/api/v1/oauth/register',
  },
  scopes: ['openid', 'profile', 'email'],
  info:
    'https://docs.zapier.com/mcp/home. ' +
    "Zapier sets the server up during sign-in from the apps already connected to the user's Zapier account. " +
    'App actions are not tools of their own: find and enable them with `discover_zapier_actions` and `enable_zapier_action`, ' +
    'then run them with `execute_zapier_read_action` or `execute_zapier_write_action`.',
});
