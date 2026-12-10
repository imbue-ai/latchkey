/**
 * Intercom's remote MCP server (mcp.intercom.com), guarded by its own OAuth 2.1
 * server with dynamic client registration. Endpoints and scopes come from
 * https://mcp.intercom.com/.well-known/oauth-authorization-server.
 */

import {
  buildMcpRequestCurlArguments,
  extractMcpToolResultTexts,
  RemoteMcpService,
} from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://mcp.intercom.com/mcp';

export class IntercomMcp extends RemoteMcpService {
  // The server answers `initialize` with HTTP 200 whatever the token, so the
  // check calls a read-only tool, which reports a bad token in its result.
  override readonly credentialCheckCurlArguments = buildMcpRequestCurlArguments(MCP_ENDPOINT, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_teams', arguments: {} },
  });

  constructor() {
    super({
      name: 'intercom-mcp',
      displayName: 'Intercom MCP',
      mcpEndpoint: MCP_ENDPOINT,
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
  }

  protected override isCredentialCheckResponseValid(
    httpStatusCode: string,
    responseBody: string
  ): boolean {
    return (
      httpStatusCode === '200' &&
      !extractMcpToolResultTexts(responseBody).some((text) => text.includes('unauthorized'))
    );
  }
}

export const INTERCOM_MCP = new IntercomMcp();
