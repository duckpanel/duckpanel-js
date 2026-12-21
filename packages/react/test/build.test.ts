// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test('the React bundle starts with the client directive before imports', () => {
  execFileSync('npm', ['run', 'build']);
  const bundle = readFileSync('dist/index.js', 'utf8');
  expect(bundle.split('\n')[0]).toBe("'use client';");
}, 30_000);
