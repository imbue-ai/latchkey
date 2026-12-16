/**
 * Shared credential-injection pipeline used by both `latchkey curl` and the
 * gateway's `/gateway/<url>` proxy.
 *
 * Given the raw curl arguments of an outgoing request, this function performs
 * URL extraction, service lookup, credential load, the permission check and
 * the expiry/refresh steps, and returns the final argument list to pass to
 * curl. The permission check runs once the credentials (and hence the account)
 * are known, so the account can be reported to the check as metadata.
 * Problems are reported as dedicated error subclasses. Actually invoking curl
 * is left to the caller, so the CLI can inherit stdio while the gateway can
 * stream request bodies and capture response headers.
 */

import type { ApiCredentials } from './apiCredentials/base.js';
import type { ApiCredentialStore } from './apiCredentials/store.js';
import { maybeRefreshCredentials } from './apiCredentials/utils.js';
import { CurlBodyNotAllowedError, CurlParseError, extractUrlFromCurlArguments } from './curl.js';
import { parseCurlArgs } from '@imbue-ai/detent';
import { ErrorMessages } from './errorMessages.js';
import type { PermissionCheckMetadata } from './permissions.js';
import { addDiagnosticHeaders } from './diagnosticHeaders.js';
import type { ServiceRegistry } from './serviceRegistry.js';
import type { Service } from './services/core/base.js';

export class RequestNotPermittedError extends Error {
  constructor() {
    super(ErrorMessages.requestNotPermitted);
    this.name = 'RequestNotPermittedError';
  }
}

export class UrlExtractionFailedError extends Error {
  constructor(detail?: string) {
    super(
      detail === undefined
        ? ErrorMessages.couldNotExtractUrl
        : `${ErrorMessages.couldNotExtractUrlBrief} ${detail}`
    );
    this.name = 'UrlExtractionFailedError';
  }
}

export class RequestBodyNotAllowedError extends Error {
  constructor(cause: CurlBodyNotAllowedError) {
    super(`Error: ${cause.message}.`);
    this.name = 'RequestBodyNotAllowedError';
  }
}

export class NoServiceForUrlError extends Error {
  readonly url: string;

  constructor(url: string) {
    super(ErrorMessages.noServiceMatchesUrl(url));
    this.name = 'NoServiceForUrlError';
    this.url = url;
  }
}

export class NoCredentialsForServiceError extends Error {
  readonly serviceName: string;

  constructor(serviceName: string, account?: string) {
    super(ErrorMessages.noCredentialsFound(serviceName, account));
    this.name = 'NoCredentialsForServiceError';
    this.serviceName = serviceName;
  }
}

export class CredentialsExpiredError extends Error {
  readonly serviceName: string;

  constructor(serviceName: string, account?: string) {
    super(ErrorMessages.credentialsExpired(serviceName, account));
    this.name = 'CredentialsExpiredError';
    this.serviceName = serviceName;
  }
}

const METHODS_WITHOUT_BODY: ReadonlySet<string> = new Set(['GET', 'HEAD']);

export interface PermissionCheckDependencies {
  readonly checkPermission: (
    request: Request,
    configPath: string,
    doNotUseBuiltinSchemas: boolean,
    metadata?: PermissionCheckMetadata
  ) => Promise<boolean>;
  readonly permissionsConfigPath: string;
  readonly permissionsDoNotUseBuiltinSchemas: boolean;
}

export interface CurlInvocationPreparation {
  readonly curlArguments: readonly string[];
  /**
   * Name of the service whose credentials were injected, or null when the
   * request passed through without any injection.
   */
  readonly injectedServiceName: string | null;
}

export interface CurlInjectionDependencies extends PermissionCheckDependencies {
  readonly registry: ServiceRegistry;
  readonly passthroughUnknown: boolean;
  readonly credentialsRefreshDisabled: boolean;
  /** Whether to add Latchkey's diagnostic headers to the curl invocation. */
  readonly diagnosticHeaders: boolean;
  /**
   * Account to use for the credentials. When omitted, the single stored
   * account is used automatically; if a service has multiple accounts an
   * `AmbiguousAccountError` is raised so the caller can require `--account`.
   */
  readonly account?: string;
}

/**
 * Turn curl arguments into the `Request` the permission check inspects. A parse
 * failure means the curl invocation is malformed, which is reported as a
 * URL-extraction failure (the same category as failing to extract the URL), not
 * as a permission-check failure. A GET or HEAD request with a body is refused
 * outright: a `Request` cannot represent it, so it could not be checked.
 */
function buildPermissionCheckRequest(
  curlArguments: readonly string[],
  outOfBandRequestBody?: Buffer | null
): Request {
  let parsedRequest: Request;
  try {
    parsedRequest = parseCurlArgs(curlArguments);
  } catch (error) {
    if (error instanceof CurlBodyNotAllowedError) {
      throw new RequestBodyNotAllowedError(error);
    }
    if (error instanceof CurlParseError) {
      throw new UrlExtractionFailedError(error.message);
    }
    throw error;
  }
  // When the real body was supplied out-of-band, rebuild the request so the
  // permission check sees the actual payload, which the arguments do not carry.
  if (outOfBandRequestBody !== undefined && outOfBandRequestBody !== null) {
    if (METHODS_WITHOUT_BODY.has(parsedRequest.method)) {
      throw new RequestBodyNotAllowedError(new CurlBodyNotAllowedError(parsedRequest.method));
    }
    // Handed over as a stream because a `Request` copies a buffer it is given
    // as the body, even if no check ever reads it; a stream hands the same
    // bytes to whoever does.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(outOfBandRequestBody);
        controller.close();
      },
    });
    return new Request(parsedRequest.url, {
      method: parsedRequest.method,
      headers: parsedRequest.headers,
      body,
      duplex: 'half',
    });
  }
  return parsedRequest;
}

async function checkRequestPermission(
  parsedRequest: Request,
  dependencies: PermissionCheckDependencies,
  accountInUse?: string
): Promise<void> {
  const metadata: PermissionCheckMetadata | undefined =
    accountInUse === undefined ? undefined : { account: accountInUse };
  const allowed = await dependencies.checkPermission(
    parsedRequest,
    dependencies.permissionsConfigPath,
    dependencies.permissionsDoNotUseBuiltinSchemas,
    metadata
  );
  if (!allowed) {
    throw new RequestNotPermittedError();
  }
}

/**
 * Run only the permission check for a curl invocation, without any service
 * lookup or credential injection. Used for requests that already carry their
 * own credentials but must still pass this instance's permissions.
 */
export async function ensureCurlRequestIsPermitted(
  curlArguments: readonly string[],
  dependencies: PermissionCheckDependencies,
  outOfBandRequestBody?: Buffer | null
): Promise<void> {
  await checkRequestPermission(
    buildPermissionCheckRequest(curlArguments, outOfBandRequestBody),
    dependencies
  );
}

/**
 * What `latchkey --dry-run curl` reports instead of sending the request. Shared
 * by the local CLI and the gateway's `curl dry-run` command so both modes
 * answer in the same shape.
 */
export interface CurlDryRunReport {
  readonly credentialsInjected: boolean;
  readonly service: string | null;
}

export function buildCurlDryRunReport(preparation: CurlInvocationPreparation): CurlDryRunReport {
  return {
    credentialsInjected: preparation.injectedServiceName !== null,
    service: preparation.injectedServiceName,
  };
}

function buildPreparation(
  curlArguments: readonly string[],
  injectedServiceName: string | null,
  diagnosticHeaders: boolean
): CurlInvocationPreparation {
  return {
    curlArguments: diagnosticHeaders
      ? addDiagnosticHeaders(curlArguments, { matchedServiceName: injectedServiceName })
      : [...curlArguments],
    injectedServiceName,
  };
}

/**
 * Run the credential-injection pipeline for a curl invocation and return the
 * final argument list to pass to curl, along with the service that provided
 * the injected credentials. On problems, throws one of the error classes
 * exported from this module (or a `PermissionCheckError` from the underlying
 * permission check).
 */
export async function prepareCurlInvocation(
  curlArguments: readonly string[],
  apiCredentialStore: ApiCredentialStore,
  dependencies: CurlInjectionDependencies,
  /**
   * The actual request body, when the caller has it available in memory but
   * passes it to curl out-of-band (e.g. the gateway streams it via `-T -` on
   * stdin). In that case the parsed curl arguments do not contain the body, so
   * neither the permission check nor any payload-signing credential type (AWS
   * SigV4) would otherwise see it. Supplying it here lets them inspect the
   * real body without changing how curl is actually invoked.
   */
  outOfBandRequestBody?: Buffer | null
): Promise<CurlInvocationPreparation> {
  const parsedRequest = buildPermissionCheckRequest(curlArguments, outOfBandRequestBody);
  // The permission check is deferred until we know which account's credentials
  // the request will use, so that the account can be reported as metadata. It
  // is omitted when no credentials are injected at all (passthrough).
  const ensureRequestIsPermitted = (accountInUse?: string): Promise<void> =>
    checkRequestPermission(parsedRequest, dependencies, accountInUse);

  let url: string | null;
  try {
    url = extractUrlFromCurlArguments(curlArguments);
  } catch (error) {
    if (error instanceof CurlParseError) {
      throw new UrlExtractionFailedError(error.message);
    }
    throw error;
  }
  if (url === null) {
    throw new UrlExtractionFailedError();
  }

  // A single URL can match several services when an API is shared (e.g. the
  // Google Drive files API is used by Drive, Docs, and Sheets). Pick the
  // matching service that actually has usable credentials, preferring one
  // whose credentials are not expired so we avoid unnecessary refreshes and
  // network round-trips. Registration order breaks ties, which lets the
  // canonical owner win when it too has usable credentials.
  const candidates = dependencies.registry.getCandidatesByUrl(url);
  const firstCandidate = candidates[0];
  if (firstCandidate === undefined) {
    if (dependencies.passthroughUnknown) {
      await ensureRequestIsPermitted();
      return buildPreparation(curlArguments, null, dependencies.diagnosticHeaders);
    }
    throw new NoServiceForUrlError(url);
  }

  interface Selection {
    service: Service;
    apiCredentials: ApiCredentials;
    account: string;
  }
  let selection: Selection | null = null;
  let fallbackWithCredentials: Selection | null = null;
  const requestedAccount = dependencies.account;
  // `get` resolves the account itself: it returns null when the requested
  // account is absent (so we move on to the next candidate) and raises
  // AmbiguousAccountError when several accounts exist and none was requested,
  // which bubbles up so the caller can require --account.
  for (const candidate of candidates) {
    const candidateCredentials = apiCredentialStore.get(candidate.name, requestedAccount);
    if (candidateCredentials === null) {
      continue;
    }
    // When no account was requested, a non-null result means the service has
    // exactly one stored account, which is the one `get` just resolved to.
    const candidateAccount =
      requestedAccount ?? apiCredentialStore.listAccounts(candidate.name)[0]!;
    fallbackWithCredentials ??= {
      service: candidate,
      apiCredentials: candidateCredentials,
      account: candidateAccount,
    };
    if (candidateCredentials.isExpired() !== true) {
      selection = {
        service: candidate,
        apiCredentials: candidateCredentials,
        account: candidateAccount,
      };
      break;
    }
  }

  // Fall back to the first candidate that has credentials at all (they may be
  // expired and refreshable below). If nothing has credentials, report against
  // the first matching service for a sensible error message.
  const chosen = selection ?? fallbackWithCredentials;
  if (chosen === null) {
    if (dependencies.passthroughUnknown) {
      await ensureRequestIsPermitted();
      return buildPreparation(curlArguments, null, dependencies.diagnosticHeaders);
    }
    throw new NoCredentialsForServiceError(firstCandidate.name, requestedAccount);
  }

  const service = chosen.service;
  let apiCredentials: ApiCredentials = chosen.apiCredentials;

  // Check permissions before touching the credentials, so a denied request
  // never triggers a refresh round-trip.
  await ensureRequestIsPermitted(chosen.account);

  if (apiCredentials.isExpired() === true) {
    apiCredentials = await maybeRefreshCredentials(
      service,
      apiCredentials,
      apiCredentialStore,
      dependencies.credentialsRefreshDisabled,
      requestedAccount
    );
    if (apiCredentials.isExpired() === true) {
      throw new CredentialsExpiredError(service.name, requestedAccount);
    }
  }

  if (service.adjustCredentials !== undefined) {
    apiCredentials = service.adjustCredentials(apiCredentials, url);
  }

  return buildPreparation(
    await apiCredentials.injectIntoCurlCall(curlArguments, outOfBandRequestBody),
    service.name,
    dependencies.diagnosticHeaders
  );
}
