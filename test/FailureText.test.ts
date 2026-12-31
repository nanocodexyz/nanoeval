import assert from 'node:assert/strict'
import test from 'node:test'
import { failureText } from '../src/Protocol.ts'

test('failureText keeps strings and turns other failure messages into text', () => {
  assert.equal(failureText('agent exited 1'), 'agent exited 1')
  assert.equal(failureText({ message: 'session failed' }), 'session failed')
  assert.equal(failureText(new Error('boom')), 'boom')
  assert.equal(failureText({ code: 7 }), '{"code":7}')
  assert.equal(failureText(undefined), 'undefined')
})
