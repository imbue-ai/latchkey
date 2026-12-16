/**
 * HTTP handler for the `/gateway/<target-url>` proxy endpoint.
 *
 * Forwards the incoming HTTP request through latchkey's credential injection
 * pipeline (via `curl`) to the target URL and streams the upstream response
 * back to the client.
 */

import * as http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ApiCredentialsUsageError } from '../apiCredentials/base.js';
import { AmbiguousAccountError, type ApiCredentialStore } from '../apiCredentials/store.js';
import type { StreamingCurlCompletion, StreamingCurlProcess } from '../curl.js';
import type { CliDependencies } from '../cliCommands.js';
import {
  CredentialsExpiredError,
  ensureCurlRequestIsPermitted,
  NoCredentialsForServiceError,
  NoServiceForUrlError,
  prepareCurlInvocation,
  RequestBodyNotAllowedError,
  RequestNotPermittedError,
  UrlExtractionFailedError,
} from '../curlInjection.js';
import { PermissionCheckError } from '../permissions.js';
import { ErrorMessages } from '../errorMessages.js';
import { GATEWAY_ACCOUNT_HEADER } from './account.js';
import { decodeHeaderValue } from './headerEncoding.js';
import { GATEWAY_PASSWORD_HEADER } from './password.js';
import {
  InvalidPermissionsOverrideError,
  PERMISSIONS_OVERRIDE_HEADER,
  PermissionsOverrideFileMissingError,
  resolveRequestPermissionsConfig,
} from './permissionsOverride.js';

/**
 * Headers that should not be forwarded between client and upstream (hop-by-hop).
 */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/**
 * Asks the gateway to forward a `/gateway/<url>` request as received: no
 * service lookup and no credential injection. Meant for requests that already
 * carry their credentials (injected by another gateway whose store holds them)
 * and only need this gateway's network position. Honored only when the gateway
 * runs with `passthroughUnknown`, since that is the setting governing requests
 * the gateway forwards without injecting credentials. The gateway password,
 * when configured, and the permission check still apply. Lowercased to match
 * how Node exposes header names.
 */
export const GATEWAY_NO_CREDENTIALS_HEADER = 'x-latchkey-gateway-no-credentials';

/**
 * Headers that the gateway consumes itself and must not forward to upstream
 * (in addition to hop-by-hop headers).
 */
export const GATEWAY_INTERNAL_HEADERS: ReadonlySet<string> = new Set([
  GATEWAY_ACCOUNT_HEADER,
  GATEWAY_NO_CREDENTIALS_HEADER,
  GATEWAY_PASSWORD_HEADER,
  PERMISSIONS_OVERRIDE_HEADER,
]);

export const GATEWAY_PATH_PREFIX = '/gateway/';

export class BodyTooLargeError extends Error {
  constructor() {
    super(ErrorMessages.requestBodyTooLarge);
    this.name = 'BodyTooLargeError';
  }
}

export const DEFAULT_GATEWAY_MAX_BODY_SIZE = 10 * 1024 * 1024;

export interface GatewayHandlerOptions {
  readonly maxBodySize: number;
  /**
   * When set, the gateway requires every incoming request to present this
   * value in the `X-Latchkey-Gateway-Password` header. When null, no
   * authentication is enforced.
   */
  readonly password: string | null;
  /**
   * HMAC key used to verify per-request `X-Latchkey-Gateway-Permissions-Override`
   * JWTs.
   */
  readonly permissionsOverrideSigningKey: Buffer;
}

export interface GatewayOptions extends GatewayHandlerOptions {
  readonly port: number;
  readonly host: string;
}

function sendErrorResponse(
  response: http.ServerResponse,
  statusCode: number,
  message: string
): void {
  response.writeHead(statusCode, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ error: message, latchkeyError: true }));
}

/**
 * Send a 502 describing a failure of the upstream curl invocation. The
 * error message is taken from curl's stderr when available, so callers see
 * the actual failure reason (DNS, connection refused, TLS, ...) that an
 * equivalent passthrough-mode call would have shown. When stderr is empty
 * we fall back to a generic placeholder.
 */
function sendUpstreamCurlFailure(
  response: http.ServerResponse,
  result: StreamingCurlCompletion
): void {
  const stderrMessage = result.stderr.trim();
  const message = stderrMessage === '' ? ErrorMessages.upstreamRequestFailed : stderrMessage;
  sendErrorResponse(response, 502, message);
}

/**
 * Extract the target URL from a raw gateway request URL.
 * Strips the `/gateway/` prefix and returns the target URL.
 * Returns null if the path doesn't start with `/gateway/` or the target URL is invalid.
 */
export function extractTargetUrl(rawUrl: string): string | null {
  const prefix = GATEWAY_PATH_PREFIX;
  if (!rawUrl.startsWith(prefix)) {
    return null;
  }
  const targetUrl = rawUrl.slice(prefix.length);
  if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
    return null;
  }
  return targetUrl;
}

/**
 * Build curl arguments from an HTTP request's components.
 *
 * Hop-by-hop headers and gateway-internal headers are stripped.
 */
export function buildCurlArguments(
  method: string,
  headers: ReadonlyMap<string, string>,
  targetUrl: string,
  bodySize: number | null
): readonly string[] {
  // One incoming request must become exactly one upstream request, to the URL
  // the permission check saw, so curl must not expand `{}` / `[]` in it.
  const args: string[] = ['--globoff'];

  // The method is spelled out whenever there is a body, because `-T` would
  // otherwise turn the request into a PUT.
  if (method !== 'GET' || bodySize !== null) {
    args.push('-X', method);
  }

  for (const [name, value] of headers) {
    const lowerName = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lowerName) || GATEWAY_INTERNAL_HEADERS.has(lowerName)) {
      continue;
    }
    // Restated below from the body actually read.
    if (bodySize !== null && lowerName === 'content-length') {
      continue;
    }
    args.push('-H', `${name}: ${value}`);
  }

  if (bodySize !== null) {
    // `-T -` makes curl send its standard input as it reads it, where
    // `--data-binary @-` would first collect all of it in memory. curl cannot
    // tell the size of what it is piped, so the length is stated here, and the
    // chunked encoding and `Expect: 100-continue` it would otherwise resort to
    // are switched off.
    args.push(
      '-H',
      `Content-Length: ${String(bodySize)}`,
      '-H',
      'Transfer-Encoding:',
      '-H',
      'Expect:',
      '-T',
      '-'
    );
  }

  args.push(targetUrl);

  return args;
}

/**
 * Build a `Map<string, string>` view of an `IncomingMessage`'s `rawHeaders`,
 * preserving original case.
 */
function rawHeadersToMap(rawHeaders: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    // Values are decoded out of Node's latin-1 rendering so that the header
    // curl writes upstream carries the same bytes the client sent, instead of
    // re-encoding the mojibake as UTF-8 a second time.
    map.set(rawHeaders[index]!, decodeHeaderValue(rawHeaders[index + 1]!));
  }
  return map;
}

/**
 * Parse response headers from curl's -D output.
 * Returns the status code from the last status line and all response headers.
 */
export function parseResponseHeaders(headerDump: string): {
  statusCode: number;
  headers: ReadonlyMap<string, readonly string[]>;
} {
  const headers = new Map<string, string[]>();
  let statusCode = 0;

  // curl may output multiple status lines (e.g. 100 Continue, redirects).
  // We parse from the beginning and reset on each new status line,
  // so we end up with the headers from the final response.
  const lines = headerDump.split(/\r?\n/);
  for (const line of lines) {
    // Status line: "HTTP/1.1 200 OK" or "HTTP/2 200"
    const statusMatch = /^HTTP\/[\d.]+ (\d+)/.exec(line);
    if (statusMatch !== null) {
      statusCode = parseInt(statusMatch[1]!, 10);
      headers.clear();
      continue;
    }

    // Header line: "Content-Type: application/json"
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const name = line.slice(0, colonIndex).trim();
      const value = line.slice(colonIndex + 1).trim();
      const lowerName = name.toLowerCase();
      const existing = headers.get(lowerName);
      if (existing !== undefined) {
        existing.push(value);
      } else {
        headers.set(lowerName, [value]);
      }
    }
  }

  return { statusCode, headers };
}

/**
 * Read the full request body, enforcing a size limit.
 *
 * A body whose length was announced is written straight into one buffer of
 * that size. Otherwise the pieces have to be collected first and joined at
 * the end, which briefly takes twice the body's size.
 */
function readRequestBody(
  request: http.IncomingMessage,
  maxBodySize: number
): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const contentLength = request.headers['content-length'];
    const announcedSize = contentLength === undefined ? NaN : parseInt(contentLength, 10);
    if (announcedSize > maxBodySize) {
      reject(new BodyTooLargeError());
      return;
    }

    // Node rejects a body that does not match its announced length, so the
    // preallocated buffer is neither overrun nor left partly filled.
    const preallocated = announcedSize > 0 ? Buffer.allocUnsafe(announcedSize) : null;
    const chunks: Buffer[] = [];
    let totalSize = 0;

    request.on('data', (chunk: Buffer) => {
      if (totalSize + chunk.length > maxBodySize) {
        // Stop reading, but leave the connection up for the 413 to go out on.
        request.pause();
        request.removeAllListeners('data');
        reject(new BodyTooLargeError());
        return;
      }
      if (preallocated !== null) {
        chunk.copy(preallocated, totalSize);
      } else {
        chunks.push(chunk);
      }
      totalSize += chunk.length;
    });

    request.on('end', () => {
      if (totalSize === 0) {
        resolve(null);
        return;
      }
      resolve(preallocated ?? (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)));
    });

    request.on('error', reject);
  });
}

interface ResponseHead {
  readonly statusCode: number;
  readonly headers: ReadonlyMap<string, readonly string[]>;
}

function sendResponseHead(response: http.ServerResponse, head: ResponseHead): void {
  for (const [name, values] of head.headers) {
    if (HOP_BY_HOP_HEADERS.has(name)) {
      continue;
    }
    if (values.length === 1) {
      response.setHeader(name, values[0]!);
    } else {
      response.setHeader(name, [...values]);
    }
  }
  response.writeHead(head.statusCode);
}

function readHeaderDump(headerFile: string): string | null {
  try {
    return readFileSync(headerFile, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Wait until curl has written the first byte of the response body, or has
 * closed its output without writing any. Resolves to whether there is a body.
 */
function waitForFirstBodyByte(stdout: Readable): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (): void => {
      stdout.off('readable', settle);
      stdout.off('close', settle);
      resolve(stdout.readableLength > 0);
    };
    stdout.on('readable', settle);
    stdout.on('close', settle);
    // Stays attached so that a failing pipe never becomes an uncaught error;
    // curl's exit code reports what went wrong.
    stdout.on('error', settle);
  });
}

/**
 * Relay curl's response to the client while it arrives, and return what to
 * log as the outcome.
 *
 * curl has written the response head to `headerFile` by the time it writes
 * the first body byte, so the head goes out with that byte and the rest of
 * the body is piped through, a slow client pausing curl rather than growing
 * a buffer.
 */
async function relayCurlResponse(
  curl: StreamingCurlProcess,
  headerFile: string,
  response: http.ServerResponse
): Promise<string> {
  if (await waitForFirstBodyByte(curl.stdout)) {
    const parsed = parseResponseHeaders(readHeaderDump(headerFile) ?? '');
    const statusCode = parsed.statusCode || 200;
    sendResponseHead(response, { statusCode, headers: parsed.headers });

    let relayedByteCount = 0;
    const byteCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        relayedByteCount += chunk.length;
        callback(null, chunk);
      },
    });
    const [relay, completion] = await Promise.allSettled([
      pipeline(curl.stdout, byteCounter, response, { end: false }),
      curl.completion,
    ]);
    if (relay.status === 'rejected') {
      // The client closed the connection, which a client that was told the
      // length may do as soon as it has that many bytes, without waiting for
      // the gateway to finish the response.
      const announcedLength = Number(parsed.headers.get('content-length')?.[0] ?? NaN);
      curl.kill();
      response.destroy();
      return relayedByteCount >= announcedLength
        ? String(statusCode)
        : `${String(statusCode)} (client disconnected)`;
    }
    if (completion.status === 'rejected' || completion.value.returncode !== 0) {
      // The head is already out, so the only honest signal left is a broken
      // connection: the client must not take a cut-off body for a whole one.
      response.destroy();
      return `${String(statusCode)} (interrupted)`;
    }
    response.end();
    return String(statusCode);
  }

  // Nothing is left to read, but the stream only closes once it is drained.
  curl.stdout.resume();
  const completion = await curl.completion;
  if (response.destroyed) {
    return 'client disconnected';
  }
  const headerDump = readHeaderDump(headerFile);
  if (headerDump === null || (completion.returncode !== 0 && headerDump.trim() === '')) {
    sendUpstreamCurlFailure(response, completion);
    return '502';
  }
  // A response without a body. curl may still have failed after receiving
  // the head (it does when a HEAD response announces a length, for one), in
  // which case the head is all there is to forward.
  const parsed = parseResponseHeaders(headerDump);
  const statusCode = parsed.statusCode || 200;
  sendResponseHead(response, { statusCode, headers: parsed.headers });
  response.end();
  return String(statusCode);
}

/**
 * Execute a proxied request through the credential injection pipeline.
 */
export async function handleGatewayRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  targetUrl: string,
  deps: CliDependencies,
  apiCredentialStore: ApiCredentialStore,
  options: GatewayHandlerOptions
): Promise<void> {
  // A request marked as carrying its own credentials (see
  // `GATEWAY_NO_CREDENTIALS_HEADER`) makes the gateway a plain proxy for an
  // arbitrary URL, which is what `passthroughUnknown` governs, so refuse the
  // marker outright unless that setting is on. Otherwise a client could opt
  // out of credential injection on a gateway whose operator never allowed
  // uninjected requests.
  const isNoCredentialsRequest = request.headers[GATEWAY_NO_CREDENTIALS_HEADER] !== undefined;
  if (isNoCredentialsRequest && !deps.config.passthroughUnknown) {
    const method = request.method ?? 'UNKNOWN';
    deps.log(`${method} ${targetUrl} -> 403 (no credentials)`);
    sendErrorResponse(response, 403, ErrorMessages.noCredentialsRequestsNotAllowed);
    return;
  }

  // Resolve the permissions config for this request. When the client
  // supplied a permissions-override JWT, validate it and use the referenced
  // file; otherwise fall back to the gateway's default config path.
  let permissionsConfigPath: string;
  try {
    permissionsConfigPath = resolveRequestPermissionsConfig(
      request.headers,
      deps.config.permissionsConfigPath,
      options.permissionsOverrideSigningKey
    );
  } catch (error) {
    const method = request.method ?? 'UNKNOWN';
    if (error instanceof InvalidPermissionsOverrideError) {
      deps.log(`${method} ${targetUrl} -> 401 (permissions override)`);
      sendErrorResponse(response, 401, error.message);
      return;
    }
    if (error instanceof PermissionsOverrideFileMissingError) {
      deps.log(`${method} ${targetUrl} -> 400 (permissions override)`);
      sendErrorResponse(response, 400, error.message);
      return;
    }
    throw error;
  }

  // Read body
  let body: Buffer | null;
  try {
    body = await readRequestBody(request, options.maxBodySize);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      const method = request.method ?? 'UNKNOWN';
      deps.log(`${method} ${targetUrl} -> 413`);
      // The rest of the body is never read, so the connection cannot be reused.
      response.setHeader('Connection', 'close');
      sendErrorResponse(response, 413, error.message);
      return;
    }
    throw error;
  }

  // Build curl arguments from the incoming request. `buildCurlArguments`
  // strips hop-by-hop and gateway-internal headers itself, so we just hand
  // it the raw header map.
  const method = request.method ?? 'GET';
  const curlArguments = buildCurlArguments(
    method,
    rawHeadersToMap(request.rawHeaders),
    targetUrl,
    body?.length ?? null
  );

  // Honor the account the client selected with `--account`. The CLI forwards
  // it in a gateway-internal header (absent when no account was chosen, so
  // the pipeline auto-resolves). Node lower-cases header names and may return
  // an array for repeats; only a single string value is a valid account.
  // Accounts routinely carry non-ASCII text, so the value has to be decoded out of Node's latin-1
  // rendering before it can match a stored account.
  const accountHeader = request.headers[GATEWAY_ACCOUNT_HEADER];
  const account = typeof accountHeader === 'string' ? decodeHeaderValue(accountHeader) : undefined;

  // An accepted no-credentials request skips the credential side of the
  // pipeline: no service lookup and no injection, since there are no
  // credentials of this gateway's to add. The permission check still runs,
  // because the gateway's network position is itself worth guarding. No
  // account is reported to the check: the credentials come from elsewhere, so
  // this gateway cannot vouch for any. The marker itself was stripped along
  // with the other gateway-internal headers above.
  const permissionCheckDependencies = {
    checkPermission: deps.checkPermission,
    permissionsConfigPath,
    permissionsDoNotUseBuiltinSchemas: deps.config.permissionsDoNotUseBuiltinSchemas,
  };

  let allArguments: readonly string[];
  try {
    if (isNoCredentialsRequest) {
      // The gateway forwards the body to curl out-of-band via `-T -` on stdin,
      // so the parsed curl arguments carry no body at all. Hand the real body
      // over so the permission check inspects the actual payload.
      await ensureCurlRequestIsPermitted(curlArguments, permissionCheckDependencies, body);
      allArguments = curlArguments;
    } else {
      allArguments = (
        await prepareCurlInvocation(
          curlArguments,
          apiCredentialStore,
          {
            ...permissionCheckDependencies,
            registry: deps.registry,
            passthroughUnknown: deps.config.passthroughUnknown,
            credentialsRefreshDisabled: deps.config.credentialsRefreshDisabled,
            diagnosticHeaders: deps.config.diagnosticHeaders,
            account,
          },
          // The gateway forwards the body to curl out-of-band via `-T -` on
          // stdin, so the parsed curl arguments carry no body at all. Hand the
          // real body to the pipeline so the permission check inspects the
          // actual payload and payload-signing credentials (AWS SigV4) hash the
          // bytes curl really sends.
          body
        )
      ).curlArguments;
    }
  } catch (error) {
    if (error instanceof RequestNotPermittedError) {
      deps.log(`${method} ${targetUrl} -> 403`);
      sendErrorResponse(response, 403, error.message);
      return;
    }
    if (error instanceof PermissionCheckError) {
      deps.log(`${method} ${targetUrl} -> 403`);
      sendErrorResponse(response, 403, `Error: ${error.message}`);
      return;
    }
    if (
      error instanceof UrlExtractionFailedError ||
      error instanceof RequestBodyNotAllowedError ||
      error instanceof NoServiceForUrlError ||
      error instanceof NoCredentialsForServiceError ||
      error instanceof CredentialsExpiredError ||
      error instanceof AmbiguousAccountError ||
      error instanceof ApiCredentialsUsageError
    ) {
      deps.log(`${method} ${targetUrl} -> 400`);
      sendErrorResponse(response, 400, error.message);
      return;
    }
    throw error;
  }

  // Create temp directory for header dump
  const tempDir = mkdtempSync(join(tmpdir(), 'latchkey-gw-'));
  const headerFile = join(tempDir, 'headers');

  try {
    // Add curl flags for capturing response metadata. `-sS` silences the
    // progress meter (which would otherwise pollute the response body) while
    // still letting error messages reach stderr, so `sendUpstreamCurlFailure`
    // can surface the real failure reason to the client instead of the
    // generic fallback. `-N` makes curl write each piece of the body as it
    // arrives rather than in blocks, which event streams depend on.
    const curlArgs = ['-sS', '-N', '-D', headerFile, ...allArguments];

    const curl = deps.runCurlStreaming(curlArgs, { stdin: body ?? undefined });
    // The body now belongs to curl's standard input alone, so that it can be
    // freed once written rather than kept for as long as the response takes.
    body = null;
    // A client that goes away has no use for the rest of the response.
    response.on('close', curl.kill);

    const outcome = await relayCurlResponse(curl, headerFile, response);
    deps.log(`${method} ${targetUrl} -> ${outcome}`);
  } finally {
    // Clean up temp files
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}
