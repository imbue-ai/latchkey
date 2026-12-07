import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ApiCredentialsUsageError, type ApiCredentials } from '../apiCredentials/base.js';
import { fetchAccountFromEndpoint } from '../apiCredentials/account.js';
import { CurlParseError, parseCurlArgs, resolveCurlRequestBodySource } from '../curl.js';
import { NoCurlCredentialsNotSupportedError, Service } from './core/base.js';

/**
 * AWS credentials using Signature Version 4 request signing.
 * Stores an access key ID and secret access key, and signs each request
 * by computing the Authorization, x-amz-date, and x-amz-content-sha256 headers.
 */
export const AwsCredentialsSchema = z.object({
  objectType: z.literal('aws'),
  accessKeyId: z.string(),
  secretAccessKey: z.string(),
});

export type AwsCredentialsData = z.infer<typeof AwsCredentialsSchema>;

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sha256HexOfText(text: string): string {
  return sha256Hex(Buffer.from(text, 'utf-8'));
}

/**
 * Resolve the bytes curl will actually send, which is what SigV4 must hash.
 *
 * Callers that stream the payload to curl out-of-band (the gateway pipes it in
 * via `--data-binary @-`) pass it explicitly. Otherwise the payload has to come
 * from the arguments: a `@file` reference is read from disk, while a body that
 * only exists on curl's stdin, or one curl assembles itself, cannot be signed.
 */
function resolveRequestBody(
  curlArguments: readonly string[],
  parsedBodyText: string,
  outOfBandRequestBody: Buffer | null | undefined
): Buffer {
  if (outOfBandRequestBody !== undefined && outOfBandRequestBody !== null) {
    return outOfBandRequestBody;
  }

  const bodySource = resolveCurlRequestBodySource(curlArguments, parsedBodyText);
  switch (bodySource.kind) {
    case 'inline':
      return Buffer.from(bodySource.text, 'utf-8');
    case 'file':
      try {
        return readFileSync(bodySource.path);
      } catch {
        throw new AwsRequestBodyFileUnreadableError(bodySource.path);
      }
    case 'stdin':
      throw new AwsRequestBodyNotAvailableError();
    case 'unreconstructable':
      throw new AwsRequestBodyNotSignableError();
  }
}

function hmacSha256(key: Buffer, message: string): Buffer {
  return createHmac('sha256', key).update(message, 'utf-8').digest();
}

function hmacSha256Hex(key: Buffer, message: string): string {
  return createHmac('sha256', key).update(message, 'utf-8').digest('hex');
}

/** URI-encode per RFC 3986: unreserved chars A-Za-z0-9 - _ . ~ are left as-is. */
function awsUriEncode(value: string, encodeSlash: boolean): string {
  const result: string[] = [];
  for (const character of value) {
    if (
      (character >= 'A' && character <= 'Z') ||
      (character >= 'a' && character <= 'z') ||
      (character >= '0' && character <= '9') ||
      character === '-' ||
      character === '_' ||
      character === '.' ||
      character === '~'
    ) {
      result.push(character);
    } else if (character === '/' && !encodeSlash) {
      result.push('/');
    } else {
      for (const byte of Buffer.from(character, 'utf-8')) {
        result.push('%' + byte.toString(16).toUpperCase().padStart(2, '0'));
      }
    }
  }
  return result.join('');
}

function deriveSigningKey(
  secretAccessKey: string,
  datestamp: string,
  region: string,
  service: string
): Buffer {
  const kDate = hmacSha256(Buffer.from('AWS4' + secretAccessKey, 'utf-8'), datestamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

/**
 * Detect the AWS region and service from a hostname like "sts.us-east-1.amazonaws.com"
 * or "s3.amazonaws.com" or "bedrock-runtime.us-west-2.amazonaws.com".
 */
function parseAwsHostname(hostname: string): { region: string; service: string } {
  // Strip ".amazonaws.com" suffix
  const suffix = '.amazonaws.com';
  if (!hostname.endsWith(suffix)) {
    return { region: 'us-east-1', service: 'execute-api' };
  }
  const prefix = hostname.slice(0, -suffix.length);

  // Patterns: "service.region", "service", "region.service" (for S3)
  const parts = prefix.split('.');

  // S3 virtual-hosted-style: "bucket.s3.amazonaws.com" or
  // "bucket.s3.us-west-2.amazonaws.com". Strip the bucket prefix so the
  // remaining parts describe only service (+ optional region).
  const s3Index = parts.indexOf('s3');
  if (s3Index > 0) {
    const afterS3 = parts.slice(s3Index + 1);
    if (afterS3.length === 0) {
      // bucket.s3.amazonaws.com → default region
      return { region: 'us-east-1', service: 's3' };
    }
    // bucket.s3.us-west-2.amazonaws.com
    return { region: afterS3[0]!, service: 's3' };
  }

  if (parts.length === 1) {
    // e.g., "sts" → global service, default region
    return { region: 'us-east-1', service: parts[0]! };
  }

  if (parts.length === 2) {
    // e.g., "sts.us-east-1" or "s3.us-west-2"
    // Heuristic: if second part looks like a region (contains a dash and digit)
    if (/^[a-z]{2}-[a-z]+-\d+$/.test(parts[1]!)) {
      return { region: parts[1]!, service: parts[0]! };
    }
    // e.g., "us-east-1.s3" (S3 path-style)
    if (/^[a-z]{2}-[a-z]+-\d+$/.test(parts[0]!)) {
      return { region: parts[0]!, service: parts[1]! };
    }
    // Fallback: first is service, second is region
    return { region: parts[1]!, service: parts[0]! };
  }

  // 3+ parts: e.g., "bedrock-runtime.us-west-2" split further
  // Try to find the region-like part
  for (let i = 1; i < parts.length; i++) {
    if (/^[a-z]{2}-[a-z]+-\d+$/.test(parts[i]!)) {
      return { region: parts[i]!, service: parts.slice(0, i).join('.') };
    }
  }

  return { region: 'us-east-1', service: parts[0]! };
}

function signAwsRequest(
  method: string,
  url: URL,
  existingHeaders: Record<string, string>,
  body: Buffer,
  accessKeyId: string,
  secretAccessKey: string
): readonly string[] {
  const { region, service } = parseAwsHostname(url.hostname);
  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const datestamp = amzDate.slice(0, 8);

  const payloadHash = sha256Hex(body);

  // Build headers to sign
  const headersToSign: Record<string, string> = {
    host: url.host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
  };

  // Include content-type if present
  if (existingHeaders['content-type'] !== undefined) {
    headersToSign['content-type'] = existingHeaders['content-type'];
  }

  // AWS requires every `x-amz-*` header the request carries to be signed
  // (e.g. `X-Amz-Target`, which selects the operation for JSON protocol
  // services such as CloudWatch Logs). The date and payload-hash headers are
  // produced here and must not be overwritten by client-supplied values.
  for (const [name, value] of Object.entries(existingHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName.startsWith('x-amz-') && headersToSign[lowerName] === undefined) {
      headersToSign[lowerName] = value;
    }
  }

  const signedHeaderNames = Object.keys(headersToSign).sort();
  const signedHeadersString = signedHeaderNames.join(';');

  // Step 1: Canonical request
  const canonicalUri = awsUriEncode(decodeURIComponent(url.pathname || '/'), false);

  const queryParameters: [string, string][] = [];
  url.searchParams.forEach((value, key) => {
    queryParameters.push([awsUriEncode(key, true), awsUriEncode(value, true)]);
  });
  queryParameters.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const canonicalQueryString = queryParameters.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalHeaders =
    signedHeaderNames.map((name) => `${name}:${headersToSign[name]!.trim()}`).join('\n') + '\n';

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeadersString,
    payloadHash,
  ].join('\n');

  // Step 2: String to sign
  const credentialScope = `${datestamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256HexOfText(canonicalRequest),
  ].join('\n');

  // Step 3: Signature
  const signingKey = deriveSigningKey(secretAccessKey, datestamp, region, service);
  const signature = hmacSha256Hex(signingKey, stringToSign);

  // Step 4: Authorization header
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeadersString}, ` +
    `Signature=${signature}`;

  return [
    '-H',
    `Authorization: ${authorization}`,
    '-H',
    `x-amz-date: ${amzDate}`,
    '-H',
    `x-amz-content-sha256: ${payloadHash}`,
  ];
}

export class AwsCredentials implements ApiCredentials {
  static readonly objectType = 'aws' as const;
  readonly objectType = AwsCredentials.objectType;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;

  constructor(accessKeyId: string, secretAccessKey: string) {
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
  }

  async injectIntoCurlCall(
    curlArguments: readonly string[],
    requestBody?: Buffer | null
  ): Promise<readonly string[]> {
    let request: Request;
    try {
      request = parseCurlArgs(curlArguments);
    } catch (error) {
      if (error instanceof CurlParseError) {
        return curlArguments;
      }
      throw error;
    }

    const existingHeaders: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      existingHeaders[name] = value;
    });
    // The parsed body is only consulted when the payload was not handed over.
    const hasOutOfBandBody = requestBody !== undefined && requestBody !== null;
    const body = resolveRequestBody(
      curlArguments,
      hasOutOfBandBody ? '' : await request.text(),
      requestBody
    );

    const signingHeaders = signAwsRequest(
      request.method,
      new URL(request.url),
      existingHeaders,
      body,
      this.accessKeyId,
      this.secretAccessKey
    );

    return [...signingHeaders, ...curlArguments];
  }

  isExpired(): boolean | undefined {
    return undefined;
  }

  toJSON(): AwsCredentialsData {
    return {
      objectType: this.objectType,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
    };
  }

  static fromJSON(data: unknown): AwsCredentials {
    const parsed = AwsCredentialsSchema.parse(data);
    return new AwsCredentials(parsed.accessKeyId, parsed.secretAccessKey);
  }
}

export class Aws extends Service {
  readonly name = 'aws';
  readonly displayName = 'AWS';
  readonly baseApiUrls = [/^https:\/\/[A-Za-z0-9._-]+\.amazonaws\.com\//] as const;
  readonly loginUrl = 'https://console.aws.amazon.com/';
  readonly info = 'https://docs.aws.amazon.com/.';

  readonly credentialCheckCurlArguments = [
    'https://sts.amazonaws.com/?Action=GetCallerIdentity&Version=2011-06-15',
  ] as const;

  setCredentialsExample(serviceName: string): string {
    return `latchkey auth set-nocurl ${serviceName} <access-key-id> <secret-access-key>`;
  }

  override getCredentialsNoCurl(arguments_: readonly string[]): ApiCredentials {
    if (arguments_.length !== 2 || arguments_[0] === undefined || arguments_[1] === undefined) {
      throw new AwsCredentialError(
        'Expected exactly two arguments: <access-key-id> <secret-access-key>.\n' +
          'Example: latchkey auth set-nocurl aws <access-key-id> <secret-access-key>'
      );
    }
    const accessKeyId = arguments_[0];
    const secretAccessKey = arguments_[1];
    if (!accessKeyId.startsWith('AKIA') && !accessKeyId.startsWith('ASIA')) {
      throw new AwsCredentialError(
        "The provided access key ID doesn't look like an AWS access key ID " +
          '(expected to start with AKIA or ASIA).'
      );
    }
    return new AwsCredentials(accessKeyId, secretAccessKey);
  }

  override getAccount(apiCredentials: ApiCredentials): Promise<string | null> {
    return fetchAccountFromEndpoint(
      apiCredentials,
      this.credentialCheckCurlArguments,
      (responseBody) => {
        // GetCallerIdentity responds with XML; the ARN identifies both the AWS
        // account and the IAM user behind the access key.
        const arnMatch = /<Arn>([^<]+)<\/Arn>/.exec(responseBody);
        if (arnMatch?.[1] !== undefined) {
          return arnMatch[1];
        }
        const accountMatch = /<Account>([^<]+)<\/Account>/.exec(responseBody);
        return accountMatch?.[1] ?? null;
      }
    );
  }
}

export class AwsRequestBodyNotAvailableError extends ApiCredentialsUsageError {
  constructor() {
    super(
      'AWS request signing needs the request body, but it is streamed to curl ' +
        "from stdin (`@-`). Pass the body inline (for example `--data '{...}'`) " +
        'or from a file (`--data @payload.json`) instead.'
    );
    this.name = 'AwsRequestBodyNotAvailableError';
  }
}

export class AwsRequestBodyNotSignableError extends ApiCredentialsUsageError {
  constructor() {
    super(
      'AWS request signing needs the exact request body, but it is assembled by ' +
        'curl from several data arguments or from url-encoded file data. Pass the ' +
        "payload as a single inline `--data '{...}'` or `--data @payload.json` " +
        'argument instead.'
    );
    this.name = 'AwsRequestBodyNotSignableError';
  }
}

export class AwsRequestBodyFileUnreadableError extends ApiCredentialsUsageError {
  constructor(path: string) {
    super(`AWS request signing could not read the request body file: ${path}`);
    this.name = 'AwsRequestBodyFileUnreadableError';
  }
}

class AwsCredentialError extends NoCurlCredentialsNotSupportedError {
  constructor(message: string) {
    super('aws');
    this.message = message;
    this.name = 'AwsCredentialError';
  }
}

export const AWS = new Aws();
