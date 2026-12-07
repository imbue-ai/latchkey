import { Readable } from 'node:stream';
import type { AsyncCurlResult, StreamingCurlProcess } from '../src/curl.js';

/**
 * A curl that produces the given result: its whole output at once, when the
 * result is ready.
 */
export function streamingCurlFrom(
  result: AsyncCurlResult | Promise<AsyncCurlResult>
): StreamingCurlProcess {
  const settled = Promise.resolve(result);
  async function* produceStdout(): AsyncGenerator<Buffer> {
    const { stdout } = await settled;
    if (stdout.length > 0) {
      yield stdout;
    }
  }
  const stdout = Readable.from(produceStdout());
  const completion = Promise.all([
    settled,
    new Promise<void>((resolve) => stdout.once('close', resolve)),
  ]).then(([{ returncode, stderr }]) => ({ returncode, stderr }));
  // Whoever consumes the output decides what a failing curl means; a test
  // that never gets to consume it must not die of an unhandled rejection.
  completion.catch(() => undefined);
  return { stdout, completion, kill: () => undefined };
}

export const EMPTY_SUCCESSFUL_CURL_RESULT: AsyncCurlResult = {
  returncode: 0,
  stdout: Buffer.alloc(0),
  stderr: '',
};
