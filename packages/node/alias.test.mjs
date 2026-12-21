import assert from 'node:assert/strict'
import test from 'node:test'
import * as alias from '@duckpanel/node'
import * as server from '@duckpanel/server'

test('the alias exposes every server export unchanged', () => {
  assert.deepEqual(Object.keys(alias), Object.keys(server))
  for (const name of Object.keys(server)) assert.equal(alias[name], server[name])
})
