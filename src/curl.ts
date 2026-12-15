/**
 * Curl subprocess utilities.
 */

import { spawn, spawnSync, SpawnSyncReturns } from 'node:child_process';
import { Readable } from 'node:stream';
import { CurlBodyNotAllowedError, CurlParseError, parseCurlArgs } from '@imbue-ai/detent';
import { getConfig } from './config.js';
import { maybeConceal } from './curlArgumentConcealment.js';

// Re-export detent's curl-parsing primitives so the rest of the codebase can
// treat `./curl.js` as the single entry point for curl parsing and doesn't
// have to depend on detent directly.
export { CurlBodyNotAllowedError, CurlParseError, parseCurlArgs };

export interface CurlResult {
  readonly returncode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Type for the subprocess runner function (no output capture, for interactive use).
 */
export type SubprocessRunner = (args: readonly string[]) => CurlResult;

/**
 * Type for the detached subprocess runner function (fire-and-forget, no waiting).
 */
export type DetachedSubprocessRunner = (args: readonly string[]) => void;

function defaultSubprocessRunner(args: readonly string[]): CurlResult {
  const concealed = maybeConceal(args);
  try {
    const result: SpawnSyncReturns<Buffer> = spawnSync(
      getConfig().curlCommand,
      [...concealed.arguments],
      { stdio: ['inherit', 'inherit', 'inherit', ...concealed.inheritedDescriptors] }
    );
    return {
      returncode: result.status ?? 1,
      stdout: '',
      stderr: '',
    };
  } finally {
    concealed.release();
  }
}

/**
 * Run curl to completion with the given text as its standard input, capturing
 * its output (for running the CLI in-process, where there is no terminal to
 * inherit).
 */
export function runCapturedSync(args: readonly string[], input: string): CurlResult {
  const concealed = maybeConceal(args);
  try {
    const result = spawnSync(getConfig().curlCommand, [...concealed.arguments], {
      input,
      stdio: ['pipe', 'pipe', 'pipe', ...concealed.inheritedDescriptors],
      encoding: 'utf-8',
      maxBuffer: Infinity,
    });
    return {
      returncode: result.status ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    concealed.release();
  }
}

// The arguments stay on the command line here: nobody waits for the process,
// so nobody could clean up after it, and its only use is a request without
// credentials.
function defaultDetachedSubprocessRunner(args: readonly string[]): void {
  const child = spawn(getConfig().curlCommand, args as string[], {
    stdio: 'ignore',
    detached: true,
    // A detached child gets its own console window on Windows; keep it hidden.
    windowsHide: true,
  });
  // Nobody waits for this process, so a failure to start it (for example a curl that is not
  // executable) must not surface as an uncaught 'error' event and take the program down.
  child.on('error', () => undefined);
  child.unref();
}

let subprocessRunner: SubprocessRunner = defaultSubprocessRunner;
/**
 * Result of a curl run whose whole output was collected in memory.
 */
export interface AsyncCurlResult {
  readonly returncode: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/**
 * Options for the async subprocess runner.
 *
 * `timeout` is given in seconds; when the process outlives it, curl is killed
 * and the run resolves with whatever was captured so far.
 */
export interface AsyncSubprocessOptions {
  readonly timeout?: number;
}

/**
 * Runs curl to completion without blocking the event loop and collects its
 * output. Only for exchanges whose response is known to be small, such as
 * credential checks and token exchanges; the gateway relays responses with a
 * {@link StreamingSubprocessRunner} instead.
 */
export type AsyncSubprocessRunner = (
  args: readonly string[],
  options?: AsyncSubprocessOptions
) => Promise<AsyncCurlResult>;

function defaultAsyncSubprocessRunner(
  args: readonly string[],
  options?: AsyncSubprocessOptions
): Promise<AsyncCurlResult> {
  const concealed = maybeConceal(args);
  return new Promise<AsyncCurlResult>((resolve, reject) => {
    const child = spawn(getConfig().curlCommand, [...concealed.arguments], {
      stdio: ['ignore', 'pipe', 'pipe', ...concealed.inheritedDescriptors],
      ...(options?.timeout !== undefined ? { timeout: options.timeout * 1000 } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: string[] = [];

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString());
    });

    child.on('error', reject);

    child.on('close', (code) => {
      resolve({
        returncode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: stderrChunks.join(''),
      });
    });
  }).finally(concealed.release);
}

export interface StreamingCurlCompletion {
  readonly returncode: number;
  readonly stderr: string;
}

/**
 * A running curl whose standard output is consumed while it is produced,
 * instead of being collected whole.
 */
export interface StreamingCurlProcess {
  readonly stdout: Readable;
  /** Settles once curl has exited and its output streams are closed. */
  readonly completion: Promise<StreamingCurlCompletion>;
  /** Harmless when curl has already exited. */
  readonly kill: () => void;
}

export interface StreamingSubprocessOptions {
  readonly stdin?: Buffer;
}

export type StreamingSubprocessRunner = (
  args: readonly string[],
  options?: StreamingSubprocessOptions
) => StreamingCurlProcess;

function defaultStreamingSubprocessRunner(
  args: readonly string[],
  options?: StreamingSubprocessOptions
): StreamingCurlProcess {
  const concealed = maybeConceal(args);
  try {
    const child = spawn(getConfig().curlCommand, [...concealed.arguments], {
      stdio: ['pipe', 'pipe', 'pipe', ...concealed.inheritedDescriptors],
    });

    const stderrChunks: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString());
    });

    const completion = new Promise<StreamingCurlCompletion>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ returncode: code ?? 1, stderr: stderrChunks.join('') });
      });
    }).finally(concealed.release);

    // curl may exit (or be killed) before it has read the whole request body;
    // its exit code already tells that story.
    child.stdin?.on('error', () => undefined);
    if (options?.stdin !== undefined) {
      child.stdin?.write(options.stdin);
    }
    child.stdin?.end();

    return {
      stdout: child.stdout ?? Readable.from([]),
      completion,
      kill: () => {
        child.kill();
      },
    };
  } catch (error) {
    concealed.release();
    throw error;
  }
}

let detachedSubprocessRunner: DetachedSubprocessRunner = defaultDetachedSubprocessRunner;
let streamingSubprocessRunner: StreamingSubprocessRunner = defaultStreamingSubprocessRunner;
let asyncSubprocessRunner: AsyncSubprocessRunner = defaultAsyncSubprocessRunner;

export function setSubprocessRunner(runner: SubprocessRunner): void {
  subprocessRunner = runner;
}

export function resetSubprocessRunner(): void {
  subprocessRunner = defaultSubprocessRunner;
}

export function setDetachedSubprocessRunner(runner: DetachedSubprocessRunner): void {
  detachedSubprocessRunner = runner;
}

export function resetDetachedSubprocessRunner(): void {
  detachedSubprocessRunner = defaultDetachedSubprocessRunner;
}

export function setStreamingSubprocessRunner(runner: StreamingSubprocessRunner): void {
  streamingSubprocessRunner = runner;
}

export function resetStreamingSubprocessRunner(): void {
  streamingSubprocessRunner = defaultStreamingSubprocessRunner;
}

export function setAsyncSubprocessRunner(runner: AsyncSubprocessRunner): void {
  asyncSubprocessRunner = runner;
}

export function resetAsyncSubprocessRunner(): void {
  asyncSubprocessRunner = defaultAsyncSubprocessRunner;
}

/**
 * Run curl without capturing output (for interactive CLI use).
 */
export function run(args: readonly string[]): CurlResult {
  return subprocessRunner(args);
}

/**
 * Spawn a detached curl process without waiting for it to complete.
 * The parent process can exit before the curl process finishes.
 */
export function runDetached(args: readonly string[]): void {
  detachedSubprocessRunner(args);
}

/**
 * Start curl and hand back its output as it is produced (for gateway proxy use).
 */
export function runStreaming(
  args: readonly string[],
  options?: StreamingSubprocessOptions
): StreamingCurlProcess {
  return streamingSubprocessRunner(args, options);
}

/**
 * Run curl asynchronously with output capture, decoding stdout to a string.
 *
 * Returns a string-based {@link CurlResult} but spawns curl without blocking
 * the event loop, so callers issuing many checks concurrently (credential
 * checks and OAuth token exchanges during `auth list` and the accounts
 * migration) actually run in parallel.
 */
export async function runCapturedAsync(args: readonly string[], timeout = 10): Promise<CurlResult> {
  const result = await asyncSubprocessRunner(args, { timeout });
  return {
    returncode: result.returncode,
    stdout: result.stdout.toString(),
    stderr: result.stderr,
  };
}

/**
 * Where curl will read the request body of an invocation from.
 *
 * `parseCurlArgs` reports the body exactly as it appears on the command line,
 * so a `-d @payload.json` or `--data-binary @-` argument comes back as the
 * literal `@...` placeholder rather than the bytes curl will actually send.
 * Callers that need the real payload (AWS SigV4 hashes it) must know which of
 * these cases they are in.
 */
export type CurlRequestBodySource =
  /** The body is spelled out in the arguments and equals `text`. */
  | { readonly kind: 'inline'; readonly text: string }
  /** curl will read the body from this file. */
  | { readonly kind: 'file'; readonly path: string }
  /** curl will read the body from its standard input (`@-`). */
  | { readonly kind: 'stdin' }
  /**
   * curl assembles the body from several data arguments, or url-encodes file
   * content, so the bytes it sends cannot be reconstructed from the arguments.
   */
  | { readonly kind: 'unreconstructable' };

/**
 * curl data flags whose value may be a `@file` (or `@-`) reference.
 * `--data-raw` is deliberately absent: it treats `@` literally.
 */
const CURL_FILE_REFERENCE_DATA_FLAGS: ReadonlySet<string> = new Set([
  '-d',
  '--data',
  '--data-ascii',
  '--data-binary',
  // `--data-urlencode @file` url-encodes the file content, so the file bytes
  // are not what curl sends.
  '--data-urlencode',
]);

/**
 * Determine where curl takes the request body from, given the invocation's
 * arguments and the body text `parseCurlArgs` derived from them.
 */
export function resolveCurlRequestBodySource(
  args: readonly string[],
  parsedBodyText: string
): CurlRequestBodySource {
  const fileReferences: { flag: string; value: string }[] = [];
  for (let index = 0; index < args.length - 1; index++) {
    const flag = args[index]!;
    const value = args[index + 1]!;
    if (CURL_FILE_REFERENCE_DATA_FLAGS.has(flag) && value.startsWith('@')) {
      fileReferences.push({ flag, value });
    }
  }

  const singleReference = fileReferences.length === 1 ? fileReferences[0]! : undefined;
  if (singleReference === undefined) {
    return fileReferences.length === 0
      ? { kind: 'inline', text: parsedBodyText }
      : { kind: 'unreconstructable' };
  }
  // A reference that is not the whole parsed body means curl combines it with
  // further data arguments (joined with `&`).
  if (singleReference.flag === '--data-urlencode' || singleReference.value !== parsedBodyText) {
    return { kind: 'unreconstructable' };
  }
  if (singleReference.value === '@-') {
    return { kind: 'stdin' };
  }
  return { kind: 'file', path: singleReference.value.slice(1) };
}

/**
 * Extract the target URL argument from a curl invocation.
 *
 * Delegates curl flag parsing to `parseCurlArgs` from detent (which knows the
 * full curl flag vocabulary) to determine the canonical request URL, and then
 * returns the original, unnormalized argument string so callers can use it for
 * positional substitution (gateway rewriting, Telegram URL rewriting, ...).
 *
 * Schemeless URLs (e.g. `www.example.com`) are supported: curl defaults them
 * to `http://`, and we do the same when normalizing for the comparison.
 * Only http(s) URLs are recognized; other schemes (ftp, file, ...) return
 * null.
 *
 * Matching happens in two passes: first we look for an argv token that fully
 * matches the parsed URL (including query string). If none is found we fall
 * back to matching with the query string and fragment stripped from both
 * sides, which handles `-G` combined with `--data-urlencode`/`-d`/`--data`
 * (where detent folds the data into the parsed URL but argv still carries
 * just the bare endpoint).
 *
 * Throws `CurlParseError` (from detent) when the arguments don't form a valid
 * curl invocation (missing URL, malformed header, ...). The error message
 * carries useful detail for the user, so callers should surface it rather
 * than silently swallow it.
 */
export function extractUrlFromCurlArguments(args: readonly string[]): string | null {
  const parsedUrl = parseCurlArgs(args).url;
  if (!parsedUrl.startsWith('http://') && !parsedUrl.startsWith('https://')) {
    return null;
  }

  const normalizeArg = (arg: string): string | null => {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(arg) ? arg : `http://${arg}`;
    try {
      return new URL(withScheme).href;
    } catch {
      return null;
    }
  };

  // Preferred: the argv token normalizes to exactly the parsed URL.
  for (const arg of args) {
    if (arg === parsedUrl || normalizeArg(arg) === parsedUrl) {
      return arg;
    }
  }

  // Fallback: the argv token matches when query string and fragment are
  // stripped from both sides. Covers `-G` with `--data-urlencode`/`-d`.
  const stripQueryAndFragment = (href: string): string => {
    try {
      const url = new URL(href);
      url.search = '';
      url.hash = '';
      return url.href;
    } catch {
      return href;
    }
  };
  const parsedUrlBase = stripQueryAndFragment(parsedUrl);
  for (const arg of args) {
    const normalized = normalizeArg(arg);
    if (normalized !== null && stripQueryAndFragment(normalized) === parsedUrlBase) {
      return arg;
    }
  }
  return null;
}
