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

const opened = (template: string, given: Partial<Fleet.Opened> = {}): Fleet.Opened => ({
  backend: 'ns',
  capable: false,
  inFlight: false,
  refused: null,
  template,
  ...given,
})

test('a template whose runner was refused before it started is not opened again for that backend', () => {
  const refused = 'sandbox setup exited with 2: nanoeval-slot: the ns backend needs mke2fs'
  const records = [
    opened('code-interpreter-v1', { refused }),
    opened('desktop', { backend: 'krun', refused: 'the sandbox cannot start libkrun microVMs' }),
    opened('desktop', { capable: true }),
    opened('opencode', { refused }),
    opened('opencode', { capable: true }),
  ]
  assert.deepEqual([...Fleet.refused(records, 'ns')], [['code-interpreter-v1', refused]])
  assert.deepEqual([...Fleet.refused(records, 'krun').keys()], ['desktop'])
  assert.equal(Fleet.room(records, { backend: 'ns', template: 'code-interpreter-v1' }), 0)
  assert.equal(Fleet.room(records, { backend: 'ns', template: 'desktop' }), Infinity)
  assert.equal(Fleet.room(records, { backend: 'krun', template: 'desktop' }), 0)
  assert.equal(Fleet.room(records, { backend: 'ns', template: 'opencode' }), Infinity)
})

test('a template no runner has started on yet gets one sandbox at a time until one starts', () => {
  assert.equal(Fleet.room([], { backend: 'ns', template: 'base' }), 1)
  assert.equal(
    Fleet.room([opened('base', { inFlight: true })], { backend: 'ns', template: 'base' }),
    0,
  )
  assert.equal(Fleet.room([opened('base')], { backend: 'ns', template: 'base' }), 1)
  assert.equal(
    Fleet.room([opened('base', { inFlight: true }), opened('base', { capable: true })], {
      backend: 'ns',
      template: 'base',
    }),
    Infinity,
  )
  assert.equal(
    Fleet.room([opened('base', { backend: 'krun', capable: true })], {
      backend: 'ns',
      template: 'base',
    }),
    1,
  )
})

test('rows longer than a new sandbox can live are left out of the plan, and each template knows its shortest row', () => {
  const long = { ...row(300), sec: 29_400 }
  const { kept, outlived } = Fleet.lasting([row(300), long, row(1024)], 3000)
  assert.deepEqual(outlived, [long])
  assert.equal(kept.length, 2)
  assert.deepEqual(Fleet.lasting([long], Infinity).outlived, [])
  const planned = Fleet.plan(
    [{ ...row(300), sec: 900 }, row(300), { ...row(1024), sec: 1200 }],
    shapes,
  )
  assert.deepEqual(planned.shortestSec, { 'code-interpreter-v1': 600, opencode: 1200 })
})
