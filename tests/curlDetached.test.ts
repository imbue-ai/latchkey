import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Config, runWithConfig } from '../src/config.js';
import { runDetached } from '../src/curl.js';

describe('runDetached', () => {
  let directory: string | undefined;

  afterEach(() => {
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not raise an uncaught exception when curl cannot be started',
    async () => {
      directory = mkdtempSync(join(tmpdir(), 'latchkey-detached-'));
      const notExecutable = join(directory, 'curl');
      writeFileSync(notExecutable, '#!/bin/sh\n');
      chmodSync(notExecutable, 0o644);
      const config = new Config((name) => (name === 'LATCHKEY_CURL' ? notExecutable : undefined));

      const previousListeners = process.listeners('uncaughtException');
      process.removeAllListeners('uncaughtException');
      const uncaught: Error[] = [];
      const record = (error: Error): void => {
        uncaught.push(error);
      };
      process.on('uncaughtException', record);
      try {
        runWithConfig(config, () => {
          runDetached(['--silent', 'https://example.com']);
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
      } finally {
        process.removeListener('uncaughtException', record);
        for (const listener of previousListeners) {
          process.on('uncaughtException', listener);
        }
      }

      expect(uncaught).toEqual([]);
    }
  );
});
