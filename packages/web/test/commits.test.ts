// @vitest-environment node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { history } from './history';
import { commitList } from '../src/upload/commits';

function read(cwd: string, ...ids: string[]) {
  return commitList(cwd, ids, Date.now() + 30000);
}

test('linear history preserves text and paths in newest first order', () => {
  const { cwd, commit, base, date, name } = history();
  const message = 'a "\\\nline\t🚀';
  const file = 'é"\\\n\t🚀';
  const id = commit(message, file);
  const tip = commit('🚀'.repeat(4001));
  const result = read(cwd, base);
  expect(result?.partial).toBe(false);
  expect(result?.commits.map(c => c.id)).toEqual([tip, id]);
  expect(result?.commits[0]?.message).toBe('🚀'.repeat(4000));
  expect(result?.commits[1]).toEqual({ id, message, files: [file], time: date,
    author: { name, email: 'test@example.invalid' } });
}, 30000);

test('skips unrelated ids and includes merged history', () => {
  const { cwd, git, commit, base } = history();
  git('switch', '-c', 'side');
  const side = commit('other', 'other');
  git('switch', 'main');
  const tip = commit('tip');
  expect(read(cwd, '--bad', side, base)?.commits.map(c => c.id)).toEqual([tip]);
  git('merge', '--no-edit', 'side');
  const ids = read(cwd, base)?.commits.map(c => c.id);
  expect(ids?.[0]).toBe(git('rev-parse', 'HEAD'));
  expect(ids?.slice(1).sort()).toEqual([tip, side].sort());
}, 30000);

test('unknown base in full and shallow histories', () => {
  const { cwd, git, commit } = history();
  commit('tip');
  const result = read(cwd);
  expect(result?.partial).toBe(true);
  expect(result?.commits).toHaveLength(1);
  git('clone', '--depth', '1', 'file://' + cwd, 'clone');
  expect(read(cwd + '/clone')).toEqual(result);
}, 30000);

test('git failure and malformed fields discard the list', () => {
  const { cwd, git, commit } = history();
  commit('bad\x1ffield');
  expect(read(cwd)).toBeUndefined();
  git('update-ref', '-d', 'HEAD');
  expect(read(cwd)).toBeUndefined();
}, 30000);

test('ignores local signature display and log encoding settings', () => {
  const { cwd, git, commit, base } = history();
  const id = commit('café');
  git('config', 'log.showSignature', 'true');
  git('config', 'i18n.logOutputEncoding', 'UTF-16LE');
  expect(read(cwd, base)?.commits).toEqual([expect.objectContaining({ id, message: 'café' })]);
}, 30000);

test('reads the latest commit with a tracked file named HEAD', () => {
  const { cwd, git } = history();
  git('mv', 'file', 'HEAD');
  git('commit', '-m', 'rename');
  const id = git('rev-parse', '--verify', 'HEAD');
  expect(read(cwd)?.commits).toEqual([expect.objectContaining({ id, files: ['HEAD'] })]);
}, 30000);

test('trims trailing CRLF after the message limit and preserves interior CRLF', () => {
  const { cwd, git, base } = history();
  const message = 'first\r\nsecond';
  const file = join(cwd, 'message');
  writeFileSync(file, message + '\r\n\r\n');
  git('commit', '--allow-empty', '--cleanup=verbatim', '-F', file);
  const prefix = 'x'.repeat(3999);
  writeFileSync(file, prefix + '\r\nmore');
  git('commit', '--allow-empty', '--cleanup=verbatim', '-F', file);
  const messages = read(cwd, base)?.commits.map(c => c.message);
  expect(messages?.[1]).toBe(message);
  expect(messages?.[0]).toBe(prefix);
}, 30000);
