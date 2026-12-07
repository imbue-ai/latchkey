import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { platform } from 'node:os';
import { buffer } from 'node:stream/consumers';
import { runStreaming } from '../src/curl.js';
import {
  UnsupportedCurlArgumentError,
  buildCurlConfigFileContent,
  maybeConceal,
} from '../src/curlArgumentConcealment.js';

describe('buildCurlConfigFileContent', () => {
  it('pairs options with their values and turns positional arguments into URLs', () => {
    const content = buildCurlConfigFileContent([
      '-sS',
      '-H',
      'Authorization: Bearer secret',
      '--request',
      'POST',
      '--compressed',
      'https://example.com/path?query=1',
    ]);
    expect(content).toBe(
      [
        '-sS',
        '-H "Authorization: Bearer secret"',
        '--request "POST"',
        '--compressed',
        'url = "https://example.com/path?query=1"',
        '',
      ].join('\n')
    );
  });

  it('separates a value attached to a group of short options', () => {
    expect(buildCurlConfigFileContent(['-sXPOST', '-HX-Custom: some value'])).toBe(
      '-sX "POST"\n-H "X-Custom: some value"\n'
    );
  });

  it('takes the value of the last short option in a group from the next argument', () => {
    expect(buildCurlConfigFileContent(['-sSd', 'key=value'])).toBe('-sSd "key=value"\n');
  });

  it('escapes what a quoted config file parameter cannot hold literally', () => {
    expect(buildCurlConfigFileContent(['-d', 'quote " backslash \\ newline \n\r tab \t'])).toBe(
      '-d "quote \\" backslash \\\\ newline \\n\\r tab \\t"\n'
    );
  });

  it('keeps empty values and values that look like options', () => {
    expect(buildCurlConfigFileContent(['-d', '', '-H', '--not-an-option'])).toBe(
      '-d ""\n-H "--not-an-option"\n'
    );
  });

  it('accepts abbreviated long options', () => {
    expect(buildCurlConfigFileContent(['--heade', 'X: y'])).toBe('--heade "X: y"\n');
  });

  it('treats everything after -- as a URL', () => {
    expect(buildCurlConfigFileContent(['-s', '--', '-H', 'https://example.com'])).toBe(
      '-s\nurl = "-H"\nurl = "https://example.com"\n'
    );
  });

  it.each([
    [['--no-such-option', 'https://example.com']],
    [['-s~', 'https://example.com']],
    [['-']],
    [['https://example.com', '-H']],
    [['https://example.com', '--header']],
    [['--toString', 'https://example.com']],
  ])('rejects %j', (args) => {
    expect(() => buildCurlConfigFileContent(args)).toThrow(UnsupportedCurlArgumentError);
  });
});

describe('maybeConceal', () => {
  const secretArguments = ['-s', '-H', 'Authorization: Bearer secret', 'https://example.com'];

  it.skipIf(platform() === 'win32')(
    'leaves nothing of the original arguments on the command line',
    () => {
      const concealed = maybeConceal(secretArguments);
      try {
        expect(concealed.arguments[0]).toBe('--config');
        expect(concealed.arguments).toHaveLength(2);
        expect(concealed.arguments.join(' ')).not.toContain('secret');
      } finally {
        concealed.release();
      }
    }
  );

  it.skipIf(platform() === 'win32')(
    'keeps a leading -q on the command line, where curl requires it',
    () => {
      const concealed = maybeConceal(['-q', ...secretArguments]);
      try {
        expect(concealed.arguments.slice(0, 2)).toEqual(['-q', '--config']);
      } finally {
        concealed.release();
      }
    }
  );

  it.skipIf(platform() === 'win32')(
    'hands the config file over as a descriptor of an already deleted file',
    () => {
      const concealed = maybeConceal(secretArguments);
      try {
        expect(concealed.arguments).toEqual(['--config', '/dev/fd/3']);
        expect(concealed.inheritedDescriptors).toHaveLength(1);
        expect(readFileSync(concealed.inheritedDescriptors[0]!, 'utf-8')).toBe(
          buildCurlConfigFileContent(secretArguments)
        );
      } finally {
        concealed.release();
      }
    }
  );

  it.runIf(platform() === 'win32')('leaves the arguments as they are on Windows', () => {
    const concealed = maybeConceal(secretArguments);
    expect(concealed.arguments).toEqual(secretArguments);
    expect(concealed.inheritedDescriptors).toEqual([]);
    concealed.release();
  });

  it('can be released repeatedly', () => {
    const concealed = maybeConceal(secretArguments);
    concealed.release();
    expect(() => {
      concealed.release();
    }).not.toThrow();
  });
});

describe('running curl with concealed arguments', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        response.end(
          JSON.stringify({
            method: request.method,
            path: request.url,
            headers: request.headers,
            body: Buffer.concat(chunks).toString(),
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(() => {
    server.close();
  });

  it('sends the same request the arguments describe', async () => {
    const curl = runStreaming(
      [
        '-sS',
        '-XPUT',
        '-H',
        'Authorization: Bearer se"cr\\et',
        '--data-binary',
        '@-',
        `${url}/some/path?first=1&second=two`,
      ],
      { stdin: Buffer.from('line one\nline two') }
    );
    const [stdout, result] = await Promise.all([buffer(curl.stdout), curl.completion]);
    expect(result.stderr).toBe('');
    expect(result.returncode).toBe(0);
    const received = JSON.parse(stdout.toString()) as {
      method: string;
      path: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(received.method).toBe('PUT');
    expect(received.path).toBe('/some/path?first=1&second=two');
    expect(received.headers.authorization).toBe('Bearer se"cr\\et');
    expect(received.body).toBe('line one\nline two');
  });
});
