import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { gunzipSync } from 'node:zlib';

const installed = 'node_modules/@duckpanel/electron';
const timeout = 600_000;
const requests = [];
let server;
let origin;

function remove(path) {
  rmSync(path, { recursive: true, force: true });
}

before(() => {
  assert.ok(existsSync('../../dist/build.cjs'), 'Build the Electron SDK before packaging');
  assert.ok(existsSync('../../node_modules/electron/dist'), 'Install the Electron binary before packaging');
  cpSync('../../dist', 'sdk', { recursive: true });
  mkdirSync(installed, { recursive: true });
  cpSync('../../package.json', join(installed, 'package.json'));
  cpSync('../../dist', join(installed, 'dist'), { recursive: true });
});

beforeEach(async () => {
  remove('out');
  requests.length = 0;
  server = createServer(async (req, res) => {
    const bytes = await buffer(req);
    const body = JSON.parse((bytes[0] === 0x1f ? gunzipSync(bytes) : bytes).toString() || '{}');
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
    res.writeHead(req.method === 'PUT' ? 201 : 200).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

async function closeServer() {
  if (server?.listening) {
    server.close();
    await once(server, 'close');
  }
}

afterEach(closeServer);
after(() => {
  for (const path of ['out', 'sdk', installed]) remove(path);
});

async function run(command, args, extra, expected = 0) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('DUCKPANEL_')) delete env[key];
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(command, args, {
    env: { ...env, ...extra, CSC_IDENTITY_AUTO_DISCOVERY: 'false', DUCKPANEL_URL: origin },
    timeout: 240_000, killSignal: 'SIGKILL',
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, expected, output);
  return output;
}

async function launch(dir, endpoint, expected) {
  const profile = mkdtempSync(join(tmpdir(), 'packaging-'));
  try {
    return await run(join(dir, 'PackagingFixture.app/Contents/MacOS/PackagingFixture'),
      ['--user-data-dir=' + profile], { DUCKPANEL_FIXTURE_ENDPOINT: endpoint }, expected);
  } finally {
    remove(profile);
  }
}

for (const [command, args, outDir, pattern] of [
  ['electron-builder', ['--dir', '--config', 'electron-builder.json'], 'out/builder', /^(mac|linux|win)/],
  ['electron-forge', ['package'], 'out/forge', /^PackagingFixture-/],
]) {
  async function pack(withToken) {
    const output = await run('node_modules/.bin/' + command, args,
      withToken ? { DUCKPANEL_UPLOAD_TOKEN: 'test-token' } : {});
    const folder = readdirSync(outDir, { withFileTypes: true }).find(entry =>
      entry.isDirectory() && pattern.test(entry.name));
    assert.ok(folder, output);
    const dir = join(outDir, folder.name);
    if (process.platform === 'darwin') assert.ok(existsSync(join(dir, 'PackagingFixture.app')));
    return { output, dir };
  }

  test(command + ' registers the packaged app version once and leaves runtime events unchanged', { timeout }, async () => {
    const { output, dir } = await pack(true);
    assert.equal(output.split('duckpanel: registered release 1.4.0').length, 2, output);
    assert.doesNotMatch(output, /test-token/);
    assert.equal(requests.length, 1);
    const { method, path, authorization, body } = requests[0];
    assert.equal(method, 'PUT');
    assert.equal(path, '/v1/releases/1.4.0');
    assert.equal(authorization, 'Bearer test-token');
    assert.ok(Object.keys(body).every(key => ['commit', 'branch', 'repository'].includes(key)));
    if (spawnSync('git', ['rev-parse', 'HEAD:./']).status === 0) {
      assert.equal(body.commit, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
    } else if ('commit' in body) {
      const ci = ['GITHUB_SHA', 'CI_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA', 'CF_PAGES_COMMIT_SHA',
        'BITBUCKET_COMMIT', 'CIRCLE_SHA1', 'BUILDKITE_COMMIT', 'BITRISE_GIT_COMMIT', 'EAS_BUILD_GIT_COMMIT_HASH'];
      assert.equal(body.commit, ci.map(key => process.env[key]).find(Boolean)?.toLowerCase());
    }

    if (process.platform !== 'darwin') return;
    requests.length = 0;
    await launch(dir, origin + '/collect', 0);
    const events = requests.filter(r => r.method === 'POST').flatMap(r => r.body.events);
    assert.ok(events.some(event => event.event === 'fixture_opened'));
    for (const { props } of events) {
      assert.equal(props.$app_version, '1.4.0');
      assert.ok(!('$release' in props));
    }
    requests.length = 0;
    const refusal = await launch(dir, 'https://example.com/collect', 2);
    assert.match(refusal, /must be a local HTTP or HTTPS URL/);
    assert.equal(requests.length, 0);
  });

  test(command + ' packages without a token and sends nothing', { timeout }, async () => {
    const { output } = await pack(false);
    assert.equal(requests.length, 0);
    assert.equal(output.split('DUCKPANEL_UPLOAD_TOKEN is not set').length, 2, output);
  });

  test(command + ' packages with one warning when registration is unavailable', { timeout }, async () => {
    await closeServer();
    const { output } = await pack(true);
    assert.equal(output.split(/\r?\n/).filter(line => line.includes('not registered')).length, 1, output);
  });
}
