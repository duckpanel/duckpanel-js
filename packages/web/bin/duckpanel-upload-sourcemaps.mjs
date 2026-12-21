#!/usr/bin/env node
// The web SDK's bin. The command is `src/upload/index.ts`, shared with the React Native SDK,
// which bundles its own copy of it into its tarball so one command serves both.
import { runUpload } from '../dist/upload/index.js';

process.exit(await runUpload(process.argv.slice(2), process.env));
