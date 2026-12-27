import http from 'node:http';
import https from 'node:https';
import { main } from './cli';
import { CLI_VERSION } from './version';

// After an early 429 before the upload body is read, Bun reuses the connection
// and the retry fails. Node closes it. Use one connection per request.
Object.assign(http.globalAgent, { keepAlive: false });
Object.assign(https.globalAgent, { keepAlive: false });

// Identify the standalone build in version output.
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') {
  process.stdout.write(`${CLI_VERSION} (standalone)\n`);
  process.exit(0);
}
process.exit(await main(args, process.env));
