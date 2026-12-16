/**
 * Superhuman Docs MCP service: the remote MCP server of Superhuman Docs
 * (formerly Coda). Endpoints and scopes come from
 * https://docs.superhuman.com/.well-known/oauth-protected-resource/apis/mcp and
 * https://id.superhuman.com/.well-known/oauth-authorization-server.
 *
 * The authorization server registers every client as a confidential one: it
 * hands back a client secret (which expires after 180 days) even to a client
 * that asked to be public.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { tryParseJson } from '../apiCredentials/account.js';
import { fetchAccountFromMcpTool, RemoteMcpService } from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://docs.superhuman.com/apis/mcp';

interface WhoamiUser {
  email?: string;
  name?: string;
}

// The server answers `{ toolName, result: { userId, name, email, ... } }`, but
// its tool catalog documents the user object without that wrapper, so both
// are read.
function parseAccountFromWhoamiResult(toolResultText: string): string | null {
  const whoami = tryParseJson(toolResultText) as (WhoamiUser & { result?: WhoamiUser }) | null;
  const user = whoami?.result ?? whoami;
  return user?.email ?? user?.name ?? null;
}

export class SuperhumanDocsMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'superhuman-docs-mcp',
      displayName: 'Superhuman Docs (Coda) MCP',
      mcpEndpoint: MCP_ENDPOINT,
      oauth: {
        authorizationEndpoint: 'https://id.superhuman.com/tokens/v4/api/oauth2/authorize',
        tokenEndpoint: 'https://id.superhuman.com/tokens/v4/api/oauth2/token',
        registrationEndpoint: 'https://id.superhuman.com/tokens/v4/api/oauth2/register',
      },
      scopes: ['mcp:all'],
      info:
        'https://coda.io/resources/mcp/tools-and-endpoints (tool catalog: names, key parameters). ' +
        'https://help.superhuman.com/hc/en-us/articles/46210076980365 (connection guide, plan limits). ' +
        'Discover the tools with a `tools/list` JSON-RPC call. ' +
        'Calls that act on one document are answered with a 307 redirect to https://docs.superhuman.com/apis/mcp/docs/<docId>: repeat the request at that URL. ' +
        'The user picks full or limited access to docs, folders and workspaces when approving the sign-in.',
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

export const SUPERHUMAN_DOCS_MCP = new SuperhumanDocsMcp();
