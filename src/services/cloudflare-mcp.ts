/**
 * Cloudflare MCP service: the Cloudflare API MCP server at mcp.cloudflare.com,
 * the one Cloudflare recommends over its per-product servers. Endpoints come
 * from https://mcp.cloudflare.com/.well-known/oauth-authorization-server.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { tryParseJson } from '../apiCredentials/account.js';
import { fetchAccountFromMcpTool, RemoteMcpService } from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://mcp.cloudflare.com/mcp';

function parseAccountFromWhoamiResult(toolResultText: string): string | null {
  const whoami = tryParseJson(toolResultText) as { email?: string; id?: string } | null;
  return whoami?.email ?? whoami?.id ?? null;
}

export class CloudflareMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'cloudflare-mcp',
      displayName: 'Cloudflare MCP',
      mcpEndpoint: MCP_ENDPOINT,
      oauth: {
        authorizationEndpoint: 'https://mcp.cloudflare.com/authorize',
        tokenEndpoint: 'https://mcp.cloudflare.com/token',
        registrationEndpoint: 'https://mcp.cloudflare.com/register',
      },
      // The scopes the server asks for when a request has no token, plus
      // `offline_access` to get a refresh token. The user picks wider access
      // on Cloudflare's approval page.
      scopes: ['offline_access', 'user:read', 'account:read'],
      info:
        'https://github.com/cloudflare/mcp (README lists the tools). ' +
        'The whole Cloudflare API via code mode: `search` the OpenAPI spec, `execute` JavaScript calling `cloudflare.request()`, `docs`, `whoami`. ' +
        'The user picks the access to grant on the approval page when signing in: the preselected "Minimal" only reads the user and their accounts, so pick "Read only" or "Full access" for anything more. ' +
        'A call lacking a scope fails with an error naming the scope it needs; sign in again to grant it.',
    });
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromMcpTool(
      apiCredentials,
      MCP_ENDPOINT,
      'whoami',
      {},
      parseAccountFromWhoamiResult
    );
  }
}

export const CLOUDFLARE_MCP = new CloudflareMcp();
