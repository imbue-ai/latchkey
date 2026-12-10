#!/usr/bin/env npx tsx
/**
 * Run the credential check of every built-in service with a made-up token and
 * fail if any of them reports it as valid.
 *
 * It needs no secrets, but it calls the real services, so it is run by hand
 * (for example after adding a service) rather than as part of `npm test`.
 *
 * Usage:
 *   npx tsx scripts/checkMadeUpCredentials.ts [service_name...]
 */

import { ApiCredentialStatus, RawCurlCredentials } from '../src/apiCredentials/base.js';
import { BUILTIN_SERVICES } from '../src/serviceRegistry.js';

const MADE_UP_CREDENTIALS = new RawCurlCredentials([
  '-H',
  'Authorization: Bearer latchkey-made-up-token',
]);

async function main(): Promise<void> {
  const requestedNames = process.argv.slice(2);
  const services = BUILTIN_SERVICES.filter(
    (service) => requestedNames.length === 0 || requestedNames.includes(service.name)
  );
  const unrecognizedNames = requestedNames.filter(
    (name) => !services.some((service) => service.name === name)
  );
  if (unrecognizedNames.length > 0) {
    console.error(`Not a built-in service: ${unrecognizedNames.join(', ')}`);
    process.exit(1);
  }

  const results = await Promise.all(
    services.map(async (service) => ({
      name: service.name,
      status: await service.checkApiCredentials(MADE_UP_CREDENTIALS),
    }))
  );
  for (const status of Object.values(ApiCredentialStatus)) {
    const names = results.filter((result) => result.status === status).map(({ name }) => name);
    if (names.length > 0) {
      console.log(`${status} (${names.length.toString()}): ${names.join(', ')}`);
    }
  }
  if (results.some((result) => result.status === ApiCredentialStatus.Valid)) {
    console.error('A made-up token must never be reported as valid.');
    process.exit(1);
  }
}

void main();
