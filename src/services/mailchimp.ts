import { ApiCredentialStatus, type ApiCredentials } from '../apiCredentials/base.js';
import { Service } from './core/base.js';
import { fetchAccountFromEndpoint, tryParseJson } from '../apiCredentials/account.js';

export class Mailchimp extends Service {
  readonly name = 'mailchimp';
  readonly displayName = 'Mailchimp';
  readonly baseApiUrls = [
    'https://api.mailchimp.com/',
    /^https:\/\/[a-z0-9-]+\.api\.mailchimp\.com\//,
  ] as const;
  readonly loginUrl = 'https://login.mailchimp.com/';
  readonly info = 'https://mailchimp.com/developer/marketing/api/.';

  readonly credentialCheckCurlArguments = ['https://login.mailchimp.com/oauth2/metadata'] as const;

  // The metadata endpoint only vouches for OAuth tokens. It answers an API
  // key with the same error whether the key works or not, hence Unknown.
  override async checkApiCredentials(apiCredentials: ApiCredentials): Promise<ApiCredentialStatus> {
    const status = await super.checkApiCredentials(apiCredentials);
    return status === ApiCredentialStatus.Invalid ? ApiCredentialStatus.Unknown : status;
  }

  protected override isCredentialCheckResponseValid(
    httpStatusCode: string,
    responseBody: string
  ): boolean {
    const data = tryParseJson(responseBody) as { dc?: unknown } | null;
    return httpStatusCode === '200' && typeof data?.dc === 'string';
  }

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set ${serviceName} -H "Authorization: Bearer <token>"`;
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      this.credentialCheckCurlArguments,
      (responseBody) => {
        const data = tryParseJson(responseBody) as {
          login?: { email?: string; login_email?: string };
          accountname?: string;
        } | null;
        return data?.login?.email ?? data?.login?.login_email ?? data?.accountname ?? null;
      }
    );
  }
}

export const MAILCHIMP = new Mailchimp();
