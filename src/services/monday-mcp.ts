/**
 * monday.com MCP service: the hosted MCP server for monday.com boards, items
 * and docs. Endpoints come from
 * https://mcp.monday.com/.well-known/oauth-protected-resource/mcp and
 * https://auth.monday.com/.well-known/oauth-authorization-server/mcp.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const MONDAY_MCP = new RemoteMcpService({
  name: 'monday-mcp',
  displayName: 'monday.com MCP',
  mcpEndpoint: 'https://mcp.monday.com/mcp',
  oauth: {
    authorizationEndpoint: 'https://auth.monday.com/oauth2/authorize',
    tokenEndpoint: 'https://auth.monday.com/oauth_ms/oauth/token',
    registrationEndpoint: 'https://auth.monday.com/oauth_ms/oauth/register',
  },
  info:
    'https://developer.monday.com/api-reference/docs/monday-mcp-overview (overview), ' +
    'https://support.monday.com/hc/en-us/articles/32364501317906 (tool list). ' +
    "Tool calls run with the signed-in user's permissions and count toward the account's daily API limit. " +
    'An account admin may have to approve the connection before the login succeeds.',
});
