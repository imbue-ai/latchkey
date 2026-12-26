/**
 * Depot MCP service: Depot's hosted remote MCP server (CI runs, container
 * builds, GitHub Actions jobs, usage). Endpoints come from
 * https://mcp.depot.dev/.well-known/oauth-protected-resource and
 * https://signin.depot.dev/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const DEPOT_MCP = new RemoteMcpService({
  name: 'depot-mcp',
  displayName: 'Depot MCP',
  mcpEndpoint: 'https://mcp.depot.dev/mcp',
  oauth: {
    authorizationEndpoint: 'https://signin.depot.dev/oauth2/authorize',
    tokenEndpoint: 'https://signin.depot.dev/oauth2/token',
    registrationEndpoint: 'https://signin.depot.dev/oauth2/register',
  },
  // Of the `scopes_supported`, the one that asks for a refresh token.
  scopes: ['offline_access'],
  info:
    'https://depot.dev/docs/mcp (setup and example prompts). ' +
    'The organization is chosen during login, and the tools act within it; log in again to switch. ' +
    'Some tools make changes, for example retrying a CI run or updating a project.',
});
