/**
 * Fireflies MCP service: the remote MCP server for Fireflies.ai meeting
 * transcripts and summaries. Endpoints and scopes come from
 * https://api.fireflies.ai/.well-known/oauth-protected-resource/mcp and
 * https://api.fireflies.ai/.well-known/oauth-authorization-server.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { fetchAccountFromMcpTool, RemoteMcpService } from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://api.fireflies.ai/mcp';

// The tool answers in plain text, one `Label: value` pair per line.
function parseAccountFromGetUserResult(toolResultText: string): string | null {
  return /^Email:[ \t]*(\S+)/m.exec(toolResultText)?.[1] ?? null;
}

export class FirefliesMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'fireflies-mcp',
      displayName: 'Fireflies MCP',
      mcpEndpoint: MCP_ENDPOINT,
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
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromMcpTool(
      apiCredentials,
      MCP_ENDPOINT,
      'fireflies_get_user',
      {},
      parseAccountFromGetUserResult
    );
  }
}

export const FIREFLIES_MCP = new FirefliesMcp();
