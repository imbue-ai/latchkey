/**
 * Permission checking for outgoing HTTP requests, and permission schemas for
 * MCP services, based on the Detent library.
 */

import { existsSync } from 'node:fs';
import {
  buildMcpSchemas,
  check,
  ConfigError,
  McpEndpointError,
  RequestSchemaError,
} from '@imbue-ai/detent';
import type { McpTool } from './services/core/mcpTools.js';

export class PermissionCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionCheckError';
  }
}

/**
 * Latchkey-supplied context for a permission check, exposed to detent schemas
 * and hooks as the `customMetadata` property of the decomposed request.
 */
export interface PermissionCheckMetadata {
  /**
   * Account whose credentials are injected into the request (the empty string
   * denotes the default account). Omitted when no credentials are injected,
   * i.e. when the request is passed through or handled by an extension.
   */
  readonly account?: string;
}

/**
 * Check whether a request is allowed by permission rules.
 *
 * When no permissions config file is present at the given path, the check is
 * skipped (returns true). When a config exists, the request is validated
 * against its rules.
 *
 * @param request - The request to check.
 * @param configPath - Path to the permissions config file.
 * @param doNotUseBuiltinSchemas - When true, detent's built-in schemas are not used.
 * @param metadata - Latchkey context exposed to schemas as `customMetadata`.
 *   When omitted, detent falls back to the DETENT_CUSTOM_METADATA environment
 *   variable.
 * @returns true if the request is allowed (or no config exists), false if denied.
 * @throws PermissionCheckError if parsing or checking fails unexpectedly.
 */
export async function checkPermission(
  request: Request,
  configPath: string,
  doNotUseBuiltinSchemas = false,
  metadata?: PermissionCheckMetadata
): Promise<boolean> {
  if (!existsSync(configPath)) {
    return true;
  }

  try {
    // Spread into a plain object so the metadata satisfies detent's open-ended
    // `CustomMetadata` record type.
    const customMetadata = metadata === undefined ? undefined : { ...metadata };
    return await check(request, configPath, !doNotUseBuiltinSchemas, customMetadata);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof RequestSchemaError) {
      throw new PermissionCheckError(`Permission check failed: ${error.message}`);
    }
    throw error;
  }
}

export type CheckPermission = (
  request: Request,
  configPath: string,
  doNotUseBuiltinSchemas: boolean,
  metadata?: PermissionCheckMetadata
) => Promise<boolean>;

/**
 * A permission check supplied by a program embedding Latchkey, used instead
 * of the default one. Returns whether the request is allowed; a check that
 * throws fails the request.
 *
 * The request is the one about to be made, before credentials are injected.
 * A request to a gateway extension has a placeholder origin and no body
 * instead, like in `permissions.json`.
 *
 * `defaultCheck` runs the check that would have applied otherwise, i.e.
 * `permissions.json` or the one a permissions override points at. It resolves
 * to true when there is no such file and rejects with `PermissionCheckError`
 * when the file is broken, which denies the request unless caught.
 */
export type PermissionCheck = (
  request: Request,
  metadata: PermissionCheckMetadata,
  defaultCheck: () => Promise<boolean>
) => boolean | Promise<boolean>;

export function withCustomPermissionCheck(
  defaultCheck: CheckPermission,
  customCheck: PermissionCheck | undefined
): CheckPermission {
  if (customCheck === undefined) {
    return defaultCheck;
  }
  // Each check gets a clone so that it can read the body.
  return async (request, configPath, doNotUseBuiltinSchemas, metadata) =>
    customCheck(request.clone(), metadata ?? {}, () =>
      defaultCheck(request.clone(), configPath, doNotUseBuiltinSchemas, metadata)
    );
}

/** No permission schemas can be built for an MCP server from what it reports. */
export class McpPermissionSchemasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpPermissionSchemasError';
  }
}

function toolMarksInsufficient(detail: string): McpPermissionSchemasError {
  return new McpPermissionSchemasError(
    `Cannot tell which tools of the MCP server only read: ${detail}`
  );
}

// A wrong split into reads and writes is worse than none, so every tool has
// to carry a mark.
function ensureToolMarksAreSufficient(tools: readonly McpTool[]): void {
  if (tools.length === 0) {
    throw toolMarksInsufficient('it lists no tools.');
  }
  if (new Set(tools.map(({ name }) => name)).size !== tools.length) {
    throw toolMarksInsufficient('it lists a tool more than once.');
  }
  const unmarkedNames = tools
    .filter((tool) => tool.isReadOnly === undefined)
    .map(({ name }) => name);
  if (unmarkedNames.length > 0) {
    throw toolMarksInsufficient(
      `${String(unmarkedNames.length)} of its ${String(tools.length)} tools carry no \`readOnlyHint\` ` +
        `(${unmarkedNames.join(', ')}).`
    );
  }
}

/**
 * The schemas Detent builds for an MCP server: `-api`, `-session`, `-read-all`
 * (the tools marked as read-only) and `-write-all` (the other tools). Throws
 * `McpPermissionSchemasError` unless every tool is marked, and for an
 * endpoint Detent builds no schemas for.
 */
export function buildMcpPermissionSchemas(
  serviceName: string,
  mcpEndpoint: string,
  tools: readonly McpTool[]
): Record<string, object> {
  ensureToolMarksAreSufficient(tools);
  try {
    return buildMcpSchemas({
      serviceName,
      endpoint: mcpEndpoint,
      readOnlyTools: tools.filter((tool) => tool.isReadOnly === true).map(({ name }) => name),
      otherTools: tools.filter((tool) => tool.isReadOnly === false).map(({ name }) => name),
    });
  } catch (error) {
    if (error instanceof McpEndpointError) {
      throw new McpPermissionSchemasError(error.message);
    }
    throw error;
  }
}
