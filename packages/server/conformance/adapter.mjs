import { execute } from './commands.mjs';
import { run } from './protocol.mjs';

await run('signals', execute);
