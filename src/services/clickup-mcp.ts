/**
 * ClickUp's official remote MCP server (all plans).
 *
 * Endpoints come from https://mcp.clickup.com/.well-known/oauth-protected-resource/mcp
 * and https://mcp.clickup.com/.well-known/oauth-authorization-server.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { tryParseJson } from '../apiCredentials/account.js';
import { fetchAccountFromMcpTool, RemoteMcpService } from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://mcp.clickup.com/mcp';

function parseAccountFromUserResult(toolResultText: string): string | null {
  const user = tryParseJson(toolResultText) as { email?: string; username?: string } | null;
  return user?.email ?? user?.username ?? null;
}

export class ClickUpMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'clickup-mcp',
      displayName: 'ClickUp MCP',
      mcpEndpoint: MCP_ENDPOINT,
      oauth: {
        authorizationEndpoint: 'https://mcp.clickup.com/oauth/authorize',
        tokenEndpoint: 'https://mcp.clickup.com/oauth/token',
        registrationEndpoint: 'https://mcp.clickup.com/oauth/register',
      },
      scopes: ['read', 'write'],
      // The authorization server only supports the authorization_code grant;
      // the access token it issues is long-lived instead.
      issuesRefreshTokens: false,
      info:
        'https://developer.clickup.com/docs/mcp-tools (tool catalog, no input schemas: discover them with a `tools/list` JSON-RPC call to the MCP endpoint). ' +
        'https://help.clickup.com/hc/en-us/articles/33335772678423-What-is-ClickUp-MCP (rate limits per plan: a rolling 24-hour cap per person without the Everything AI add-on). ' +
        'OAuth is the only supported auth; API keys do not work here.',
    });
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromMcpTool(
      apiCredentials,
      MCP_ENDPOINT,
      'clickup_get_user',
      {},
      parseAccountFromUserResult
    );
  }
}

export const CLICKUP_MCP = new ClickUpMcp();
