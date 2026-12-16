/**
 * Fireflies MCP service: the remote MCP server for Fireflies.ai meeting
 * transcripts and summaries. Endpoints and scopes come from
 * https://api.fireflies.ai/.well-known/oauth-protected-resource/mcp and
 * https://api.fireflies.ai/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const FIREFLIES_MCP = new RemoteMcpService({
  name: 'fireflies-mcp',
  displayName: 'Fireflies MCP',
  mcpEndpoint: 'https://api.fireflies.ai/mcp',
  oauth: {
    authorizationEndpoint: 'https://api.fireflies.ai/authorize',
    tokenEndpoint: 'https://api.fireflies.ai/token',
    registrationEndpoint: 'https://api.fireflies.ai/register',
  },
  scopes: ['profile', 'email', 'meetings.upload', 'askfred.read', 'askfred.write'],
  info:
    'https://docs.fireflies.ai/getting-started/mcp-configuration (server setup). ' +
    'https://docs.fireflies.ai/mcp-tools/overview (tool catalog; the tools on offer vary by plan). ' +
    'Tool input schemas: discover them with a `tools/list` JSON-RPC call to the MCP endpoint.',
});
