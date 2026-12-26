/**
 * Service registry for looking up services by name or URL.
 */

import { loadRegisteredServices, type RegisteredServiceEntry } from './configDataStore.js';
import { buildRegisteredServiceOptions, RegisteredService } from './services/core/registered.js';
import { resolveLoginFlow, UnknownLoginFlowError } from './services/core/loginFlows/registry.js';
import { LoginFlowParamsInvalidError, type LoginFlow } from './services/core/loginFlows/base.js';
import {
  Service,
  SLACK,
  DISCORD,
  DROPBOX,
  GITHUB,
  LINEAR,
  NOTION,
  NOTION_MCP,
  GOOGLE_GMAIL,
  GOOGLE_CALENDAR,
  GOOGLE_DRIVE,
  GOOGLE_SHEETS,
  GOOGLE_DOCS,
  GOOGLE_SLIDES,
  GOOGLE_PEOPLE,
  GOOGLE_CHAT,
  MAILCHIMP,
  FASTMAIL,
  FASTMAIL_DAV,
  GITLAB,
  ZOOM,
  SENTRY,
  STRIPE,
  FIGMA,
  GOOGLE_ANALYTICS,
  CALENDLY,
  YELP,
  TELEGRAM,
  AWS,
  GOOGLE_DIRECTIONS,
  COOLIFY,
  UMAMI,
  RAMP,
  TODOIST,
  ASANA,
  NGROK,
  HUGGINGFACE,
  OPENROUTER,
  TAILSCALE,
  // Remote MCP servers, see core/remoteMcp.ts.
  AIRTABLE_MCP,
  ANYDO_MCP,
  ATLASSIAN_MCP,
  ATTIO_MCP,
  BEEHIIV_MCP,
  BUFFER_MCP,
  BUILDKITE_MCP,
  CAL_COM_MCP,
  CANVA_MCP,
  CLOUDFLARE_MCP,
  DEPOT_MCP,
  FATHOM_MCP,
  FIREFLIES_MCP,
  GAMMA_MCP,
  GRANOLA_MCP,
  INVIDEO_MCP,
  LINKTREE_MCP,
  NEON_MCP,
  NETLIFY_MCP,
  OTTER_MCP,
  PAYPAL_MCP,
  PELOTON_MCP,
  POSTHOG_MCP,
  READWISE_MCP,
  SUPABASE_MCP,
  SUPERHUMAN_DOCS_MCP,
  TICKTICK_MCP,
  TRELLO_MCP,
  TYPEFORM_MCP,
  VERCEL_MCP,
  WEBFLOW_MCP,
  WIX_MCP,
  WORDPRESS_COM_MCP,
  ZAPIER_MCP,
} from './services/index.js';

export class DuplicateServiceNameError extends Error {
  constructor(name: string) {
    super(`A service with the name '${name}' already exists.`);
    this.name = 'DuplicateServiceNameError';
  }
}

export class InvalidServiceNameError extends Error {
  constructor(name: string) {
    super(
      `Invalid service name '${name}'. Names must contain only lowercase letters, digits, hyphens, and underscores.`
    );
    this.name = 'InvalidServiceNameError';
  }
}

const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export function canonicalizeServiceName(name: string): string {
  const canonicalized = name.toLowerCase().replace(/\s+/g, '-');
  if (!SERVICE_NAME_PATTERN.test(canonicalized)) {
    throw new InvalidServiceNameError(name);
  }
  return canonicalized;
}

const URL_PREFIX_WITHOUT_PATH_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/]*$/i;

/**
 * Prefix-match a URL against a base API URL without letting the match end in
 * the middle of a host: `https://example.com` must not match
 * `https://example.com.evil.example/` or `https://example.com@evil.example/`.
 */
function matchesUrlPrefix(url: string, baseApiUrl: string): boolean {
  if (!url.startsWith(baseApiUrl)) {
    return false;
  }
  if (!URL_PREFIX_WITHOUT_PATH_PATTERN.test(baseApiUrl)) {
    return true;
  }
  return url.length === baseApiUrl.length || url[baseApiUrl.length] === '/';
}

export class ServiceRegistry {
  private readonly _services: Service[];

  constructor(services: readonly Service[]) {
    this._services = [...services];
  }

  get services(): readonly Service[] {
    return this._services;
  }

  addService(service: Service): void {
    if (this.getByName(service.name) !== null) {
      throw new DuplicateServiceNameError(service.name);
    }
    this._services.push(service);
  }

  removeService(name: string): void {
    const index = this._services.findIndex((service) => service.name === name);
    if (index !== -1) {
      this._services.splice(index, 1);
    }
  }

  getByName(name: string): Service | null {
    for (const service of this._services) {
      if (service.name === name) {
        return service;
      }
    }
    return null;
  }

  private matchesUrl(service: Service, url: string): boolean {
    for (const baseApiUrl of service.baseApiUrls) {
      if (typeof baseApiUrl === 'string') {
        if (matchesUrlPrefix(url, baseApiUrl)) {
          return true;
        }
      } else {
        if (baseApiUrl.test(url)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Return every service whose base API URLs match the given URL, in
   * registration order.
   *
   * Some APIs are shared across services (e.g. the Google Drive files API is
   * used by Drive, Docs, and Sheets), so a single URL can legitimately match
   * more than one service. Callers disambiguate by picking the candidate that
   * actually has usable credentials.
   */
  getCandidatesByUrl(url: string): readonly Service[] {
    return this._services.filter((service) => this.matchesUrl(service, url));
  }

  /**
   * The primary (first-registered) service matching a URL, or null if none do.
   *
   * The injection pipeline uses {@link getCandidatesByUrl} to consider every
   * match and disambiguate by credential availability; this remains as a
   * convenience for SDK consumers that just want the canonical owner.
   */
  getByUrl(url: string): Service | null {
    return this.getCandidatesByUrl(url)[0] ?? null;
  }
}

/**
 * Remove the named services from the registry so that the rest of the
 * application behaves as if they never existed. Names that don't match any
 * registered service are silently ignored.
 */
export function hideServicesFromRegistry(
  registry: ServiceRegistry,
  serviceNames: readonly string[]
): void {
  for (const name of serviceNames) {
    registry.removeService(name);
  }
}

/**
 * Resolve a stored login flow, dropping it if it no longer resolves.
 *
 * A flow that is unknown or misconfigured (hand-edited config, or one written
 * by a newer Latchkey) costs the service its browser login, but the service
 * itself stays usable with `latchkey auth set`.
 */
function resolveStoredLoginFlow(
  storedLoginFlow: RegisteredServiceEntry['loginFlow']
): LoginFlow | undefined {
  if (storedLoginFlow === undefined) {
    return undefined;
  }
  try {
    return resolveLoginFlow(storedLoginFlow.name, storedLoginFlow.params);
  } catch (error) {
    if (error instanceof UnknownLoginFlowError || error instanceof LoginFlowParamsInvalidError) {
      return undefined;
    }
    throw error;
  }
}

export function loadRegisteredServicesIntoServiceRegistry(
  configPath: string,
  registry: ServiceRegistry
): void {
  const entries = loadRegisteredServices(configPath);
  for (const [name, entry] of entries) {
    let familyService: Service | undefined;
    if (entry.serviceFamily !== undefined) {
      familyService = registry.getByName(entry.serviceFamily) ?? undefined;
      if (familyService === undefined) {
        continue;
      }
    }
    if (registry.getByName(name) !== null) {
      continue;
    }
    const registeredService = new RegisteredService(
      name,
      entry.baseApiUrl,
      buildRegisteredServiceOptions(
        familyService,
        entry.loginUrl,
        resolveStoredLoginFlow(entry.loginFlow)
      )
    );
    registry.addService(registeredService);
  }
}

/**
 * Build a registry holding `baseServices` plus the services registered in
 * config.json, with the named services removed. This is how both the CLI and
 * every gateway request get their registry.
 *
 * Hiding happens once the whole file has been loaded, so that a registered
 * service naming a hidden built-in as its family still resolves that family.
 *
 * A null `configPath` skips config.json entirely, which is what the CLI does
 * when it is pointed at a remote gateway: the gateway owns the registered
 * services there, and the local CLI only forwards commands to it.
 */
export function createServiceRegistry(
  baseServices: readonly Service[],
  configPath: string | null,
  hiddenServiceNames: readonly string[]
): ServiceRegistry {
  const registry = new ServiceRegistry(baseServices);
  if (configPath !== null) {
    loadRegisteredServicesIntoServiceRegistry(configPath, registry);
  }
  hideServicesFromRegistry(registry, hiddenServiceNames);
  return registry;
}

export const BUILTIN_SERVICES: readonly Service[] = [
  SLACK,
  DISCORD,
  DROPBOX,
  GITHUB,
  LINEAR,
  NOTION,
  NOTION_MCP,
  GOOGLE_GMAIL,
  GOOGLE_CALENDAR,
  GOOGLE_DRIVE,
  GOOGLE_SHEETS,
  GOOGLE_DOCS,
  GOOGLE_SLIDES,
  GOOGLE_PEOPLE,
  GOOGLE_CHAT,
  MAILCHIMP,
  FASTMAIL,
  FASTMAIL_DAV,
  GITLAB,
  ZOOM,
  SENTRY,
  STRIPE,
  FIGMA,
  GOOGLE_ANALYTICS,
  CALENDLY,
  YELP,
  TELEGRAM,
  AWS,
  GOOGLE_DIRECTIONS,
  COOLIFY,
  UMAMI,
  RAMP,
  TODOIST,
  ASANA,
  NGROK,
  HUGGINGFACE,
  OPENROUTER,
  TAILSCALE,
  // Remote MCP servers, see core/remoteMcp.ts.
  AIRTABLE_MCP,
  ANYDO_MCP,
  ATLASSIAN_MCP,
  ATTIO_MCP,
  BEEHIIV_MCP,
  BUFFER_MCP,
  BUILDKITE_MCP,
  CAL_COM_MCP,
  CANVA_MCP,
  CLOUDFLARE_MCP,
  DEPOT_MCP,
  FATHOM_MCP,
  FIREFLIES_MCP,
  GAMMA_MCP,
  GRANOLA_MCP,
  INVIDEO_MCP,
  LINKTREE_MCP,
  NEON_MCP,
  NETLIFY_MCP,
  OTTER_MCP,
  PAYPAL_MCP,
  PELOTON_MCP,
  POSTHOG_MCP,
  READWISE_MCP,
  SUPABASE_MCP,
  SUPERHUMAN_DOCS_MCP,
  TICKTICK_MCP,
  TRELLO_MCP,
  TYPEFORM_MCP,
  VERCEL_MCP,
  WEBFLOW_MCP,
  WIX_MCP,
  WORDPRESS_COM_MCP,
  ZAPIER_MCP,
];
