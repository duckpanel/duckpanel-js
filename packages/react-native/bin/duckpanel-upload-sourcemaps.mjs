#!/usr/bin/env node
// The React Native SDK's bin. The command is the web SDK's `src/upload/index.ts`, shared with
// this package: tsup bundles it in here, so the tarball still stands on its own.
import { runUpload } from '../../web/src/upload/index';

process.exit(await runUpload(process.argv.slice(2), process.env));
