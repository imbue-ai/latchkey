/**
 * Keeps curl's arguments out of the process list (except on Windows).
 *
 * The arguments latchkey hands to curl carry credentials (headers, `-u`,
 * request bodies of token exchanges, ...), and a command line can be read by
 * every other process on the machine. So instead of passing them on the
 * command line, they are written into a curl config file (`--config`) that
 * only the spawned curl can get at.
 */

import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  curlLongOpts,
  curlLongOptsShortened,
  curlShortOpts,
} from '@imbue-ai/detent/dist/src/vendor/curlconverter/curl/opts.js';

export class UnsupportedCurlArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedCurlArgumentError';
  }
}

interface CurlOption {
  readonly type: string;
}

// The same tables `parseCurlArgs` works with, so that both agree on which
// options there are and which of them take a value.
const LONG_OPTIONS: Readonly<Record<string, CurlOption>> = curlLongOpts;
/** Unambiguous prefixes of long options; `null` marks an ambiguous one. */
const ABBREVIATED_LONG_OPTIONS: Readonly<Record<string, CurlOption | null>> = curlLongOptsShortened;
const SHORT_OPTIONS: Readonly<Record<string, string>> = curlShortOpts;

/** curl only honors these as the very first command line argument. */
const DISABLE_CURLRC_FLAGS: ReadonlySet<string> = new Set(['-q', '--disable']);

/** The descriptor number the config file is inherited as: the first one after stdin, stdout and stderr. */
const CONFIG_FILE_DESCRIPTOR = 3;

function lookUp<Value>(table: Readonly<Record<string, Value>>, key: string): Value | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function longOptionTakesValue(argument: string): boolean {
  const name = argument.slice(2);
  const option = lookUp(LONG_OPTIONS, name) ?? lookUp(ABBREVIATED_LONG_OPTIONS, name);
  if (option === undefined || option === null) {
    throw new UnsupportedCurlArgumentError(`option ${argument}: is unknown or ambiguous`);
  }
  return option.type !== 'bool';
}

function shortOptionTakesValue(letter: string, argument: string): boolean {
  const longName = lookUp(SHORT_OPTIONS, letter);
  const option = longName === undefined ? undefined : lookUp(LONG_OPTIONS, longName);
  if (option === undefined) {
    throw new UnsupportedCurlArgumentError(`option ${argument}: is unknown`);
  }
  return option.type !== 'bool';
}

function quoteConfigFileParameter(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

interface ConfigFileLine {
  readonly line: string;
  /** How many command line arguments the line stands for. */
  readonly argumentCount: 1 | 2;
}

function optionWithValueLine(
  option: string,
  followingArgument: string | undefined
): ConfigFileLine {
  if (followingArgument === undefined) {
    throw new UnsupportedCurlArgumentError(`option ${option}: requires parameter`);
  }
  return { line: `${option} ${quoteConfigFileParameter(followingArgument)}`, argumentCount: 2 };
}

function optionLine(argument: string, followingArgument: string | undefined): ConfigFileLine {
  if (argument.startsWith('--')) {
    return longOptionTakesValue(argument)
      ? optionWithValueLine(argument, followingArgument)
      : { line: argument, argumentCount: 1 };
  }
  // A group of short options (`-sS`), the last of which may take a value that
  // is either attached (`-XPOST`) or the following argument (`-X POST`).
  if (argument === '-') {
    throw new UnsupportedCurlArgumentError('option -: is unknown');
  }
  const letters = argument.slice(1).split('');
  const valueOptionIndex = letters.findIndex((letter) => shortOptionTakesValue(letter, argument));
  if (valueOptionIndex === -1) {
    return { line: argument, argumentCount: 1 };
  }
  // Offset by one for the leading dash.
  const options = argument.slice(0, valueOptionIndex + 2);
  const attachedValue = argument.slice(valueOptionIndex + 2);
  return attachedValue === ''
    ? optionWithValueLine(options, followingArgument)
    : { line: `${options} ${quoteConfigFileParameter(attachedValue)}`, argumentCount: 1 };
}

/**
 * Express curl command line arguments as the content of a curl config file
 * that makes curl behave the same as the arguments would.
 */
export function buildCurlConfigFileContent(args: readonly string[]): string {
  const lines: string[] = [];
  let index = 0;
  let optionsEnded = false;
  while (index < args.length) {
    const argument = args[index]!;
    if (!optionsEnded && argument === '--') {
      optionsEnded = true;
      index += 1;
    } else if (optionsEnded || !argument.startsWith('-')) {
      lines.push(`url = ${quoteConfigFileParameter(argument)}`);
      index += 1;
    } else {
      const { line, argumentCount } = optionLine(argument, args[index + 1]);
      lines.push(line);
      index += argumentCount;
    }
  }
  return lines.map((line) => `${line}\n`).join('');
}

export interface ConcealedCurlArguments {
  /** What to put on curl's command line instead of the original arguments. */
  readonly arguments: readonly string[];
  /**
   * File descriptors curl has to inherit, in this order, right after its
   * stdin, stdout and stderr (that is, appended to a three-element `stdio`).
   */
  readonly inheritedDescriptors: readonly number[];
  /** Must be called once curl has exited (or failed to start). Safe to call repeatedly. */
  readonly release: () => void;
}

function once(action: () => void): () => void {
  let isDone = false;
  return () => {
    if (!isDone) {
      isDone = true;
      action();
    }
  };
}

/**
 * Whether a process can open a descriptor it inherited by path. Not the case
 * on Windows, nor on a Linux without `/proc` (some containers and chroots).
 */
function canOpenInheritedDescriptorsByPath(): boolean {
  return platform() !== 'win32' && existsSync('/dev/fd');
}

/**
 * Move curl's arguments off its command line and into a config file, where
 * the system allows doing so without leaving a trace.
 *
 * The file is deleted while still empty and only then written to, and it
 * reaches curl as an inherited file descriptor. The arguments are thus never
 * in a file that has a name: no other process can open it, and nothing is
 * left behind however latchkey ends.
 *
 * Where a process cannot open an inherited descriptor by path (Windows), the
 * file would have to keep its name for as long as curl runs, and would stay
 * behind whenever latchkey got killed in the meantime. The arguments are left
 * on the command line there instead.
 */
export function maybeConceal(args: readonly string[]): ConcealedCurlArguments {
  if (!canOpenInheritedDescriptorsByPath()) {
    return { arguments: args, inheritedDescriptors: [], release: () => undefined };
  }

  const firstArgument = args[0];
  const disablesCurlrc = firstArgument !== undefined && DISABLE_CURLRC_FLAGS.has(firstArgument);
  const leadingArguments = disablesCurlrc ? [firstArgument] : [];
  const content = buildCurlConfigFileContent(disablesCurlrc ? args.slice(1) : args);

  const directory = mkdtempSync(join(tmpdir(), 'latchkey-curl-'));
  const removeDirectory = (): void => {
    rmSync(directory, { recursive: true, force: true });
  };
  const configFilePath = join(directory, 'config');

  // Two descriptors, because on some systems curl shares the file position
  // with the descriptor it inherits: that one has to stay at the start.
  const descriptors: number[] = [];
  try {
    descriptors.push(openSync(configFilePath, 'wx', 0o600));
    descriptors.push(openSync(configFilePath, 'r'));
    removeDirectory();
    const [writingDescriptor, readingDescriptor] = descriptors as [number, number];
    writeFileSync(writingDescriptor, content);
    closeSync(writingDescriptor);
    return {
      arguments: [...leadingArguments, '--config', `/dev/fd/${String(CONFIG_FILE_DESCRIPTOR)}`],
      inheritedDescriptors: [readingDescriptor],
      release: once(() => {
        closeSync(readingDescriptor);
      }),
    };
  } catch (error) {
    descriptors.forEach((descriptor) => {
      try {
        closeSync(descriptor);
      } catch {
        // Already closed.
      }
    });
    removeDirectory();
    throw error;
  }
}
