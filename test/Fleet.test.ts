import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Fleet from '../src/Fleet.ts'

const shape = (
  template: string,
  cpus: number,
  memoryMb: number,
  usdPerHour: number,
): Fleet.Shape => ({
  cpus,
  diskMb: 20_000,
  memoryMb,
  slots: cpus * 2,
  template,
  usdPerSec: usdPerHour / 3600,
})
const shapes = [
  shape('base', 2, 378, 0.1035),
  shape('code-interpreter-v1', 2, 1585, 0.1265),
  shape('opencode', 2, 3144, 0.1573),
  shape('desktop', 8, 6364, 0.5062),
]
const row = (memoryMb: number, cpus = 1, diskMb = 1000): Fleet.Need => ({
  cpus,
  diskMb,
  memoryMb,
  sec: 600,
  slots: 1,
})

test('a row goes to the template that runs it for the fewest dollars, the smallest of those that tie', () => {
  assert.equal(Fleet.choose(row(300, 2), shapes)?.template, 'base')
  assert.equal(Fleet.choose(row(300), shapes)?.template, 'code-interpreter-v1')
  assert.equal(Fleet.choose(row(1024), shapes)?.template, 'opencode')
  assert.equal(Fleet.choose(row(2048), shapes)?.template, 'opencode')
  assert.equal(Fleet.choose(row(150, 1, 0), shapes)?.template, 'base')
  assert.equal(Fleet.choose(row(4096, 4), shapes)?.template, 'desktop')
  assert.equal(Fleet.choose(row(200, 1, 25_000), shapes), undefined)
  assert.equal(Fleet.choose(row(8192), shapes), undefined)
  assert.equal(Fleet.per(row(100, 1, 0), shapes[3]!), 8)
  assert.equal(Fleet.per(row(100, 16, 0), shapes[3]!), 1, 'a row wider than the sandbox runs alone')
})

test('rows are packed into as few sandboxes of their templates as their memory, CPUs, disk and slots allow', () => {
  const planned = Fleet.plan(
    [
      row(300, 2),
      row(300, 2),
      row(300),
      row(300),
      row(300),
      row(1024),
      row(1024),
      row(200, 1, 25_000),
    ],
    shapes,
  )
  assert.deepEqual(planned.rows, { base: 2, 'code-interpreter-v1': 3, opencode: 2 })
  assert.deepEqual(planned.sandboxes, { base: 2, 'code-interpreter-v1': 2, opencode: 1 })
  assert.equal(planned.unfit, 1)
  assert.equal(Fleet.pack([row(100), row(100), row(100)], shapes[3]!), 1)
  assert.equal(
    Fleet.pack(
      Array.from({ length: 9 }, () => row(100)),
      shapes[3]!,
    ),
    2,
  )
  assert.equal(Fleet.pack([row(100, 1, 12_000), row(100, 1, 12_000)], shapes[3]!), 2)
})

test('a row whose worst case the budget left cannot pay for on a template is not planned there', () => {
  const long = { ...row(300), sec: 7200 }
  assert.equal(Fleet.choose(long, shapes)?.template, 'code-interpreter-v1')
  assert.equal(Fleet.choose(long, shapes, 0.25)?.template, 'base')
  assert.equal(Fleet.choose(long, shapes, 0.1), undefined)
  assert.equal(Fleet.plan([long, long], shapes, 0.1).unfit, 2)
})
