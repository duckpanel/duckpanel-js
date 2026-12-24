import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const file = join(process.env.DUCKPANEL_CONFORMANCE_STATE_DIR, 'storage.json');
const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};

export default {
  getItemSync: key => data[key] ?? null,
  setItemSync(key, value) {
    data[key] = value;
    writeFileSync(file, JSON.stringify(data));
  },
  removeItem(key) {
    delete data[key];
    writeFileSync(file, JSON.stringify(data));
  },
};
