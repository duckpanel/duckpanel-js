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
import { findSymbolFiles, type Found, type SymbolFile } from './find';

interface Sent {
  file: SymbolFile;
  fingerprint: string;
}

interface RecordState {
  state: string;
  reason?: string;
  resend?: boolean;
  debug_ids: { debug_id: string }[];
}

function shouldResend(record: RecordState) {
  if (record.state !== 'too_large') return false;
  if (record.resend !== undefined) return record.resend === true;
  // Match the server's reason text until every server sends resend.
  return record.reason?.includes('upload it again') ?? false;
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

async function check(url: string, authorization: string, signal?: AbortSignal): Promise<Answer> {
  const response = await fetch(url, { signal, headers: { authorization }, redirect: 'error' });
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

  let deadline = Infinity;
  const remaining = () => Math.max(0, deadline - Date.now());
  const expired = new Error();

  async function retry(call: () => Promise<Answer>) {
    for (let tries = 0; ; tries++) {
      const answer = await call();
      if (answer.status !== 429 || tries === 5) return answer;
      const seconds = retrySeconds(answer.retryAfter) ?? 20;
      const wait = Math.min(seconds, 60, remaining() / 1000);
      warn(`rate limited by the server, waiting ${Math.ceil(wait)} s`);
      await sleep(wait * 1000);
      if (!remaining()) throw expired;
    }
  }

  const paths: string[] = [];
  let flag: string | undefined;
  let wait = false;
  let timeout: number | undefined;
  let strict = false;
  let found: Found;
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === '--strict') strict = true;
      else if (arg === '--wait') wait = true;
      else if (arg === '--timeout') {
        const value = argv[++i];
        if (!value || !/^\d+$/.test(value)) throw new Refused('--timeout needs a non-negative integer');
        timeout = Number(value);
      } else if (arg === '--url') {
        flag = argv[++i];
        if (!flag || flag.startsWith('-')) throw new Refused('--url needs a value');
      } else if (arg.startsWith('-')) throw new Refused('unknown option ' + arg);
      else paths.push(arg);
    }
    if (timeout !== undefined && !wait) throw new Refused('--timeout requires --wait');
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
  const pending = new Set<Sent>();
  class Fatal extends Error {}
  function readState(answer: Answer, upload = false): RecordState {
    const { status, detail, retryAfter } = answer;
    if (status !== 200 && !(upload && status === 202)) {
      const seconds = retrySeconds(retryAfter);
      const reason = status === 503 && seconds !== undefined
        ? `the server is busy (symbol spool is full); try again in about ${Math.ceil(seconds / 60)} minutes`
        : reasonOf(status, detail);
      if ([401, 409, 503].includes(status)) {
        throw new Fatal(`${status} ${reason}`);
      }
      throw new Refused(`${status} ${reason}`);
    }
    return JSON.parse(detail);
  }

  function report(path: string, record: RecordState) {
    if (record.state === 'waiting' || record.state === 'converting') return false;
    if (record.state === 'done') {
      say(`done ${path} (${record.debug_ids.map(id => id.debug_id).join(', ')})`);
    } else {
      warn(`${record.state.replace('_', ' ')} ${path}: ${record.reason}`);
      failed++;
    }
    return true;
  }

  for (const file of found.files) {
    const { path, bytes } = file;
    try {
      const sent: Sent = { file, fingerprint: await fingerprint(file) };
      const query = 'fingerprint=' + sent.fingerprint;
      let answer = await retry(() => check(base + '/check?' + query, auth));
      let record = answer.status === 404 ? undefined : readState(answer);
      if (!record || shouldResend(record)) {
        if (record) say(`re-sending ${path}: the server deleted its copy`);
        if (bytes > 2 ** 31) throw new Refused("over 2 GiB, the server's limit");
        const url = base + '?name=' + encodeURIComponent(basename(path)) + '&' + query;
        answer = await retry(() => put(url, auth, path));
        record = readState(answer, true);
      }
      if (answer.status === 202) say(`uploaded ${path} (${bytes} bytes)`);
      else {
        say(`already there ${path} (${record.state})`);
        if (record.state === 'failed' || record.state === 'too_large') {
          warn(`warning: the server holds ${path} as ${record.state.replace('_', ' ')}: ${record.reason}. Not sent again.`);
          if (strict) failed++;
          continue;
        }
      }
      if (wait && !report(path, record)) pending.add(sent);
    } catch (error) {
      if (error instanceof Fatal) {
        warn(`${name}: ${error.message}`);
        return 1;
      }
      warn(`failed ${path}: ${networkReason(error)}`);
      failed++;
    }
  }
  deadline = Date.now() + (timeout ?? 600) * 1000;
  polling: while (pending.size && remaining()) {
    for (const sent of pending) {
      if (!remaining()) break;
      const { path } = sent.file;
      const url = base + '/check?fingerprint=' + sent.fingerprint;
      try {
        const answer = await retry(() => check(url, auth, AbortSignal.timeout(Math.min(remaining(), 2147483647))));
        if (report(path, readState(answer))) pending.delete(sent);
      } catch (error) {
        if (error === expired || !remaining() || (error instanceof Error && error.name === 'TimeoutError')) {
          break polling;
        }
        if (error instanceof Fatal) {
          warn(`${name}: ${error.message}`);
          return 1;
        }
        warn(`failed ${path}: ${networkReason(error)}`);
        failed++;
        pending.delete(sent);
      }
    }
    if (pending.size && remaining()) await sleep(Math.min(5000, remaining()));
  }
  for (const { file } of pending) warn(`still waiting ${file.path}`);
  failed += pending.size;
  if (failed) warn(`${name}: ${failed} of ${found.files.length} files failed`);
  return failed ? 1 : 0;
}

function retrySeconds(value?: string | null) {
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}
