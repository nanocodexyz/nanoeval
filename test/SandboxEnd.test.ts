import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Admission from '../src/Admission.ts'

const sandbox = { createdAt: 0, expiresAt: 4_800_000, paidUntil: 3_600_000 }

test('a leased sandbox the run can extend lives to the longest its provider keeps one', () => {
  assert.equal(Admission.sandboxEnd(sandbox, { longestSec: 86_400, renews: true }), 86_400_000)
  assert.equal(Admission.sandboxEnd(sandbox, { renews: true }), 4_800_000)
  assert.equal(
    Admission.sandboxEnd(
      { ...sandbox, expiresAt: 90_000_000 },
      { longestSec: 86_400, renews: true },
    ),
    90_000_000,
  )
  const life = { endsAt: 86_400_000, startedAt: 0 }
  assert.equal(Admission.fits({ life, now: 1_200_000, rowSec: 29_400, setupSec: 600 }), true)
  const planned = { endsAt: 4_800_000, startedAt: 0 }
  assert.equal(
    Admission.fits({ life: planned, now: 1_200_000, rowSec: 29_400, setupSec: 600 }),
    false,
  )
})

test('a leased sandbox the run cannot extend ends with its lease', () => {
  assert.equal(Admission.sandboxEnd(sandbox, { longestSec: 86_400, renews: false }), 3_600_000)
  assert.equal(
    Admission.sandboxEnd({ ...sandbox, expiresAt: 1_800_000 }, { renews: false }),
    1_800_000,
  )
  assert.equal(
    Admission.sandboxEnd({ ...sandbox, paidUntil: null }, { longestSec: 86_400, renews: false }),
    4_800_000,
  )
})
