import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Spend from '../src/Spend.ts'

test('what a sandbox cost is shared by the rows that ran in it, by how long each held it', () => {
  const shares = Spend.sandboxes({
    claims: [
      { attempt: 'a00001', claimedAt: 0, endedAt: 3_000, runner: 1 },
      { attempt: 'a00002', claimedAt: 0, endedAt: 1_000, runner: 1 },
      { attempt: 'a00003', claimedAt: 0, endedAt: null, runner: 2 },
      { attempt: 'a00004', claimedAt: 0, endedAt: 5_000, runner: 3 },
      { attempt: 'a00001', claimedAt: 4_000, endedAt: 6_000, runner: 2 },
    ],
    now: 6_000,
    paid: [
      { sandbox: 10, usd: 0.4 },
      { sandbox: 11, usd: 0.2 },
      { sandbox: 11, usd: 0.6 },
    ],
    sandboxOf: new Map([
      [1, 10],
      [2, 11],
    ]),
  })
  assert.equal(shares.tiedUsd.toFixed(6), '1.200000')
  assert.deepEqual(
    Object.fromEntries(Object.entries(shares.attempts).map(([id, usd]) => [id, usd.toFixed(6)])),
    { a00001: '0.500000', a00002: '0.100000', a00003: '0.600000' },
    'a row that ran in two sandboxes pays its part of each, and a row on no sandbox pays none',
  )
})
