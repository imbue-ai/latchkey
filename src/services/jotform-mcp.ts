/**
 * Jotform MCP service: Jotform's remote MCP server for forms and their
 * submissions. Endpoints and scopes come from
 * https://mcp.jotform.com/.well-known/oauth-protected-resource and
 * https://oauth2.jotform.com/.well-known/oauth-authorization-server.
 */

import { RemoteMcpService } from './core/remoteMcp.js';

export const JOTFORM_MCP = new RemoteMcpService({
  name: 'jotform-mcp',
  displayName: 'Jotform MCP',
  mcpEndpoint: 'https://mcp.jotform.com/',
  oauth: {
    authorizationEndpoint: 'https://oauth2.jotform.com/authorize',
    tokenEndpoint: 'https://oauth2.jotform.com/token',
    registrationEndpoint: 'https://oauth2.jotform.com/register-public-client',
  },
  // The other scope the server offers is `readOnly`.
  scopes: ['full'],
  info:
    'https://www.jotform.com/developers/mcp (overview and tool list). ' +
    'The server keeps a session: send the `Mcp-Session-Id` header that the `initialize` response returns with every later request. ' +
    'Tool input schemas: discover them with a `tools/list` JSON-RPC call to the MCP endpoint.',
});
