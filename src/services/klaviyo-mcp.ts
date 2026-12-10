/**
 * Klaviyo MCP service: Klaviyo's remote MCP server for profiles, campaigns,
 * flows and reporting. Endpoints come from
 * https://mcp.klaviyo.com/.well-known/oauth-protected-resource/mcp and
 * https://mcp.klaviyo.com/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const KLAVIYO_MCP = new RemoteMcpService({
  name: 'klaviyo-mcp',
  displayName: 'Klaviyo MCP',
  mcpEndpoint: 'https://mcp.klaviyo.com/mcp',
  oauth: {
    authorizationEndpoint: 'https://mcp.klaviyo.com/authorize',
    tokenEndpoint: 'https://mcp.klaviyo.com/token',
    registrationEndpoint: 'https://mcp.klaviyo.com/register',
  },
  info:
    'https://developers.klaviyo.com/en/docs/klaviyo_mcp_server. ' +
    'Tool input schemas: discover them with a `tools/list` JSON-RPC call to the MCP endpoint.',
});
