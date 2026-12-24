import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGzip } from 'node:zlib';
import { DEFAULT_ENDPOINT } from '../../../internal/endpoint';
import { Refused, TOKEN_ENV, URL_ENV, networkReason, reasonOf } from '../../../web/src/upload/index';
import { findSymbolFiles, type SymbolFile } from './find';

interface Sent {
  file: SymbolFile;
  fingerprint: string;
  state?: string;
  reason?: string;
  debugIds?: string[];
}

interface Answer {
  status: number;
  retryAfter?: string | null;
  detail: string;
}

export function symbolsUrl(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  return (flag || env[URL_ENV] || DEFAULT_ENDPOINT).replace(/\/+$/, '');
}

async function fingerprint(file: SymbolFile) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file.path)) hash.update(chunk);
  return hash.digest('hex');
}

async function check(url: string, authorization: string): Promise<Answer> {
  const response = await fetch(url, { headers: { authorization }, redirect: 'error' });
  return { status: response.status, retryAfter: response.headers.get('retry-after'), detail: await response.text() };
}

function put(url: string, authorization: string, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = new URL(url).protocol === 'https:' ? https : http;
    const req = request(url, { method: 'PUT', headers: { authorization, 'content-encoding': 'gzip' } });
    // A refusal can arrive while gzip is still writing. Once we have a response,
    // use its status and body even if the request stream closes early.
    let answered = false;
    req.on('response', response => {
      answered = true;
      let detail = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { detail += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        resolve({ status: response.statusCode!, retryAfter: response.headers['retry-after'], detail });
        if (!req.writableFinished) req.destroy();
      });
    });
    pipeline(createReadStream(path), createGzip(), req).catch(error => {
      if (!answered) reject(error);
    });
  });
}

const name = 'duckpanel symbols upload';

export async function runSymbolsUpload(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const token = env[TOKEN_ENV];
  const clean = (line: string) => token ? line.replaceAll(token, '[redacted]') : line;
  const say = (line: string) => console.log(clean(line));
  const warn = (line: string) => console.error(clean(line));

  async function retry(call: () => Promise<Answer>) {
    for (let tries = 0; ; tries++) {
      const answer = await call();
      if (answer.status !== 429 || tries === 5) return answer;
      const seconds = retrySeconds(answer.retryAfter) ?? 20;
      const wait = Math.min(seconds, 60);
      warn(`rate limited by the server, waiting ${wait} s`);
      await sleep(wait * 1000);
    }
  }

  const paths: string[] = [];
  let flag: string | undefined;
  let strict = false;
  let found;
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === '--strict') strict = true;
      else if (arg === '--url') {
        flag = argv[++i];
        if (!flag || flag.startsWith('-')) throw new Refused('--url needs a value');
      } else if (arg.startsWith('-')) throw new Refused('unknown option ' + arg);
      else paths.push(arg);
    }
    if (!paths.length) throw new Refused('expected a file or folder');
    if (!token) {
      say(`${name}: ${TOKEN_ENV} is not set, so no symbol files were uploaded`);
      return 0;
    }
    found = findSymbolFiles(paths);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    warn(`${name}: ${error.message}`);
    return 2;
  }

  for (const { path, reason } of found.skipped) say(`skipped ${path} (${reason})`);
  if (!found.files.length) {
    say(`no symbol files under ${paths.join(', ')}, nothing uploaded`);
    return 0;
  }

  const base = symbolsUrl(flag, env) + '/v1/symbols';
  const auth = 'Bearer ' + token;
  let failed = 0;
  for (const file of found.files) {
    const { path, bytes } = file;
    try {
      const sent: Sent = { file, fingerprint: await fingerprint(file) };
      const query = 'fingerprint=' + sent.fingerprint;
      let answer = await retry(() => check(base + '/check?' + query, auth));
      const missing = answer.status === 404;
      if (missing) {
        if (bytes > 2 ** 31) throw new Refused("over 2 GiB, the server's limit");
        const url = base + '?name=' + encodeURIComponent(basename(path)) + '&' + query;
        answer = await retry(() => put(url, auth, path));
      }
      const { status, detail, retryAfter } = answer;
      if (status !== 200 && !(missing && status === 202)) {
        const seconds = retrySeconds(retryAfter);
        const reason = status === 503 && seconds !== undefined
          ? `the server is busy (symbol spool is full); try again in about ${Math.ceil(seconds / 60)} minutes`
          : reasonOf(status, detail);
        if ([401, 409, 503].includes(status)) {
          warn(`${name}: ${status} ${reason}`);
          return 1;
        }
        throw new Refused(`${status} ${reason}`);
      }
      const record = JSON.parse(detail);
      sent.state = record.state;
      sent.reason = record.reason;
      if (status === 202) say(`uploaded ${path} (${bytes} bytes)`);
      else {
        say(`already there ${path} (${sent.state})`);
        if (sent.state === 'failed' || sent.state === 'too_large') {
          warn(`warning: the server holds ${path} as ${sent.state.replace('_', ' ')}: ${sent.reason}. Not sent again.`);
          if (strict) failed++;
        }
      }
    } catch (error) {
      warn(`failed ${path}: ${networkReason(error)}`);
      failed++;
    }
  }
  if (failed) warn(`${name}: ${failed} of ${found.files.length} files failed`);
  return failed ? 1 : 0;
}

function retrySeconds(value?: string | null) {
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}
