/**
 * Intercom's remote MCP server (mcp.intercom.com), guarded by its own OAuth 2.1
 * server with dynamic client registration. Endpoints and scopes come from
 * https://mcp.intercom.com/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const INTERCOM_MCP = new RemoteMcpService({
  name: 'intercom-mcp',
  displayName: 'Intercom MCP',
  mcpEndpoint: 'https://mcp.intercom.com/mcp',
  oauth: {
    authorizationEndpoint: 'https://mcp.intercom.com/authorize',
    tokenEndpoint: 'https://mcp.intercom.com/token',
    registrationEndpoint: 'https://mcp.intercom.com/register',
  },
  scopes: ['mcp', 'operator'],
  info:
    'https://developers.intercom.com/docs/guides/mcp (tool catalog, query DSL and pagination notes). ' +
    'For US-hosted workspaces (app.intercom.com). EU-hosted workspaces use a separate server, ' +
    'https://mcp.eu.intercom.com/mcp, with its own sign-in; AU-hosted workspaces are not supported. ' +
    'Tool input schemas are not published — discover them with a `tools/list` JSON-RPC call to the MCP endpoint.',
});
