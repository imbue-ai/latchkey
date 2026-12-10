/**
 * WordPress.com MCP service: one connection covers every site on the account.
 * Endpoints are from the server's metadata at public-api.wordpress.com/.well-known/.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { fetchAccountFromEndpoint, tryParseJson } from '../apiCredentials/account.js';
import {
  buildMcpInitializeCurlArguments,
  buildMcpRequestCurlArguments,
  extractMcpToolResultTexts,
  RemoteMcpService,
} from './core/remoteMcp.js';

const MCP_ENDPOINT = 'https://public-api.wordpress.com/wpcom/v2/mcp/v1';

// The profile's nesting is not documented, so the first match at any depth wins.
function findIdentity(value: unknown, key: 'email' | 'username'): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record[key] === 'string' && record[key] !== '') {
    return record[key];
  }
  for (const nested of Object.values(record)) {
    const found = findIdentity(nested, key);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function parseSessionId(initializeResponse: string): string | null {
  return /^mcp-session-id:\s*(\S+)/im.exec(initializeResponse)?.[1] ?? null;
}

function parseAccountFromProfileResponse(responseBody: string): string | null {
  for (const text of extractMcpToolResultTexts(responseBody)) {
    const profile = tryParseJson(text);
    const account = findIdentity(profile, 'email') ?? findIdentity(profile, 'username');
    if (account !== null) {
      return account;
    }
  }
  return null;
}

export class WordPressComMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'wordpress-com-mcp',
      displayName: 'WordPress.com MCP',
      mcpEndpoint: MCP_ENDPOINT,
      oauth: {
        authorizationEndpoint: 'https://public-api.wordpress.com/oauth2-1/authorize',
        tokenEndpoint: 'https://public-api.wordpress.com/oauth2-1/token',
        registrationEndpoint: 'https://public-api.wordpress.com/oauth2-1/register',
      },
      // The scope the official custom-client guide asks for; tool access is set
      // in the account's MCP settings, not by scopes.
      scopes: ['auth'],
      info:
        'https://developer.wordpress.com/docs/mcp/ (overview). ' +
        'https://developer.wordpress.com/docs/mcp/connect-custom-mcp-client/ (requests and headers). ' +
        'https://developer.wordpress.com/docs/mcp/tools-reference/ (tools and abilities). ' +
        'https://wordpress.com/support/mcp/ (per-account and per-site tool toggles). ' +
        'The server keeps a session: send the `Mcp-Session-Id` header that the `initialize` response returns with every later request. ' +
        'Abilities can be off in the account (read-only access, or writes such as creating posts left off); calling one returns a tool error linking to where the user can turn it on. ' +
        'Jetpack-connected self-hosted sites use the same server.',
    });
  }

  // The server answers 400 without the session id from `initialize`, and
  // custom clients reach abilities only through its `execute` tool.
  override async getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    const sessionId = await fetchAccountFromEndpoint(
      apiCredentials,
      ['-i', ...buildMcpInitializeCurlArguments(MCP_ENDPOINT)],
      parseSessionId
    );
    if (sessionId === null) {
      return null;
    }
    return fetchAccountFromEndpoint(
      apiCredentials,
      [
        '-H',
        `Mcp-Session-Id: ${sessionId}`,
        ...buildMcpRequestCurlArguments(MCP_ENDPOINT, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'execute', arguments: { name: 'wpcom/user-profile', input: {} } },
        }),
      ],
      parseAccountFromProfileResponse
    );
  }
}

export const WORDPRESS_COM_MCP = new WordPressComMcp();
