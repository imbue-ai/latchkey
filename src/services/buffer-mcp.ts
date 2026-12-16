/**
 * Buffer MCP service: Buffer's remote MCP server for social media posts,
 * ideas and channel insights. Endpoints and scopes come from
 * https://mcp.buffer.com/.well-known/oauth-protected-resource/mcp and
 * https://auth.buffer.com/.well-known/oauth-authorization-server.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { tryParseJson } from '../apiCredentials/account.js';
import { fetchAccountFromMcpTool, RemoteMcpService } from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://mcp.buffer.com/mcp';

function parseAccountFromGetAccountResult(toolResultText: string): string | null {
  const account = tryParseJson(toolResultText) as { email?: string } | null;
  return account?.email ?? null;
}

export class BufferMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'buffer-mcp',
      displayName: 'Buffer MCP',
      mcpEndpoint: MCP_ENDPOINT,
      oauth: {
        authorizationEndpoint: 'https://auth.buffer.com/auth',
        tokenEndpoint: 'https://auth.buffer.com/token',
        registrationEndpoint: 'https://auth.buffer.com/reg',
      },
      // The scopes the server lists, plus the one for a refresh token.
      scopes: [
        'offline_access',
        'posts:read',
        'posts:write',
        'ideas:read',
        'ideas:write',
        'account:read',
        'account:write',
        'insights:read',
        'engagements:read',
        'engagements:write',
        'snippets:read',
        'snippets:write',
        'channels:write',
        'notes:read',
        'notes:write',
        'assets:read',
        'assets:write',
      ],
      info:
        'https://developers.buffer.com/guides/integrations/mcp.html (tool list, rate limits). ' +
        'Tool input schemas: discover them with a `tools/list` JSON-RPC call to the MCP endpoint.',
    });
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromMcpTool(
      apiCredentials,
      MCP_ENDPOINT,
      'get_account',
      {},
      parseAccountFromGetAccountResult
    );
  }
}

export const BUFFER_MCP = new BufferMcp();
