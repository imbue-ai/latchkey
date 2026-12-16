/**
 * WordPress.com MCP service: one connection covers every site on the account.
 * Endpoints are from the server's metadata at
 * https://public-api.wordpress.com/.well-known/oauth-protected-resource/wpcom/v2/mcp/v1 and
 * https://public-api.wordpress.com/.well-known/oauth-authorization-server.
 */

import type { ApiCredentials } from '../apiCredentials/base.js';
import { fetchAccountFromEndpoint, tryParseJson } from '../apiCredentials/account.js';
import { RemoteMcpService } from './core/remoteMcp.js';

export class WordPressComMcp extends RemoteMcpService {
  constructor() {
    super({
      name: 'wordpress-com-mcp',
      displayName: 'WordPress.com MCP',
      mcpEndpoint: 'https://public-api.wordpress.com/wpcom/v2/mcp/v1',
      oauth: {
        authorizationEndpoint: 'https://public-api.wordpress.com/oauth2-1/authorize',
        tokenEndpoint: 'https://public-api.wordpress.com/oauth2-1/token',
        registrationEndpoint: 'https://public-api.wordpress.com/oauth2-1/register',
      },
      // The custom-client guide asks for `auth`; `openid email` make userinfo return the e-mail.
      scopes: ['auth', 'openid', 'email'],
      info:
        'https://wordpress.com/support/mcp/mcp-server/ (overview). ' +
        'https://wordpress.com/support/mcp/connect-custom-mcp-client/ (requests and headers). ' +
        'https://wordpress.com/support/mcp/tools-reference/ (tools and abilities). ' +
        'https://wordpress.com/support/mcp/ (per-account and per-site tool toggles). ' +
        'The server keeps a session: send the `Mcp-Session-Id` header that the `initialize` response returns with every later request. ' +
        'Abilities can be off in the account (read-only access, or writes such as creating posts left off); calling one returns a tool error linking to where the user can turn it on. ' +
        'Jetpack-connected self-hosted sites use the same server.',
    });
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      ['https://public-api.wordpress.com/oauth2-1/userinfo'],
      (responseBody) => (tryParseJson(responseBody) as { email?: string } | null)?.email ?? null
    );
  }
}

export const WORDPRESS_COM_MCP = new WordPressComMcp();
