import assert from 'node:assert/strict'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as Subset from '../src/Subset.ts'

const entries = [
  { id: 'cancel-async-tasks', name: 'terminal-bench/cancel-async-tasks' },
  { id: 'fix-git', name: 'terminal-bench/fix-git' },
  { id: 'git-leak-recovery', name: 'terminal-bench/git-leak-recovery' },
  { id: 'q7', name: 'other/fix-git-twice' },
  { id: 'q8', name: 'other/shared' },
  { id: 'q9', name: 'more/shared' },
]

test('a task is named by its id, by its name as status prints it, by the last part of its name, or by a pattern', () => {
  const ids = (...wanted: string[]) => Subset.resolve(entries, { eval: 'bench', wanted })
  assert.deepEqual(ids('fix-git'), ['fix-git'])
  assert.deepEqual(ids('terminal-bench/fix-git'), ['fix-git'])
  assert.deepEqual(ids('fix-git-twice'), ['q7'])
  assert.deepEqual(ids('q7', 'cancel-async-tasks'), ['cancel-async-tasks', 'q7'])
  assert.deepEqual(ids('*git*'), ['fix-git', 'git-leak-recovery', 'q7'])
  assert.deepEqual(ids('terminal-bench/*'), ['cancel-async-tasks', 'fix-git', 'git-leak-recovery'])
  assert.deepEqual(ids('q?'), ['q7', 'q8', 'q9'])
  assert.deepEqual(ids('fix-git', 'fix-*', 'terminal-bench/fix-git'), ['fix-git', 'q7'])
  assert.deepEqual(ids('other/shared'), ['q8'])
  assert.deepEqual(ids(), [])
})

test('a name or a pattern that finds no task is refused, and so is a short name that two tasks share', () => {
  const refused = (...wanted: string[]) => {
    try {
      Subset.resolve(entries, { eval: 'bench', wanted })
    } catch (error) {
      return (error as Error).name + ': ' + (error as Error).message
    }
    return 'taken'
  }
  assert.equal(refused('fix-gti'), 'Subset.UnknownError: the eval bench has no task fix-gti')
  assert.equal(
    refused('fix-git', 'zz*'),
    'Subset.UnknownError: no task of the eval bench matches zz*',
  )
  assert.equal(
    refused('nope', 'x?'),
    'Subset.UnknownError: the eval bench has no task nope, and no task of the eval bench matches x?',
  )
  assert.equal(refused('fix'), 'Subset.UnknownError: the eval bench has no task fix')
  assert.equal(refused('FIX-GIT'), 'Subset.UnknownError: the eval bench has no task FIX-GIT')
  assert.equal(refused('fix.git'), 'Subset.UnknownError: the eval bench has no task fix.git')
  assert.equal(refused('fix-git|q7'), 'Subset.UnknownError: the eval bench has no task fix-git|q7')
  assert.equal(
    refused('shared'),
    'Subset.InvalidError: shared names 2 tasks: other/shared, more/shared',
  )
  assert.deepEqual(Subset.match(entries, ['fix-git', 'new-task', 'zz*']), {
    ids: ['fix-git'],
    unknown: ['new-task', 'zz*'],
  })
})

test('a file of tasks holds one a line, with comments', () => {
  assert.deepEqual(
    Subset.lines(
      '# the smoke set\nfix-git\n\n  terminal-bench/cancel-async-tasks  # slow\n*leak*\n',
    ),
    ['fix-git', 'terminal-bench/cancel-async-tasks', '*leak*'],
  )
  assert.deepEqual(Subset.lines(''), [])
})

test('a subset is named once in a file, by eval', () => {
  const file = 'subsets.json'
  const subsets = Subset.parse(
    JSON.stringify({ bench: { git: ['*git*'], smoke: ['fix-git', 'q8'] }, other: { all: ['*'] } }),
    file,
  )
  assert.deepEqual(Subset.named(subsets, { eval: 'bench', file, names: ['smoke'] }), [
    'fix-git',
    'q8',
  ])
  assert.deepEqual(Subset.named(subsets, { eval: 'bench', file, names: ['smoke', 'git'] }), [
    'fix-git',
    'q8',
    '*git*',
  ])
  assert.deepEqual(Subset.named(subsets, { eval: 'bench', file, names: [] }), [])
  assert.throws(() => Subset.named(subsets, { eval: 'bench', file, names: ['smok'] }), {
    name: 'Subset.UnknownError',
    message: 'subsets.json has no subset smok of the eval bench: it has git, smoke',
  })
  assert.throws(() => Subset.named(subsets, { eval: 'none', file, names: ['smoke'] }), {
    name: 'Subset.UnknownError',
    message: 'subsets.json has no subset smoke of the eval none',
  })
  assert.throws(() => Subset.parse('{', file), /^Subset\.InvalidError: subsets\.json is not JSON: /)
  for (const wrong of [
    '[]',
    '{"bench": ["fix-git"]}',
    '{"bench": {"smoke": "fix-git"}}',
    '{"bench": {"smoke": []}}',
  ])
    assert.throws(
      () => Subset.parse(wrong, file),
      /^Subset\.InvalidError: subsets\.json has to hold /,
    )
})

test('the lists of this checkout name each task once, and five-minute holds tasks of fifteen-minute only', async () => {
  const file = Path.join(import.meta.dirname, '..', 'subsets.json')
  const subsets = Subset.parse(await Fs.readFile(file, 'utf8'), file)
  for (const lists of Object.values(subsets))
    for (const tasks of Object.values(lists)) {
      assert.equal(new Set(tasks).size, tasks.length)
      assert.deepEqual(tasks, [...tasks].sort())
    }
  const list = (name: string) =>
    Subset.named(subsets, { eval: 'terminal-bench-2.1', file, names: [name] })
  const within = new Set(list('fifteen-minute'))
  assert.equal(within.size, 84)
  assert.equal(list('five-minute').length, 73)
  assert.deepEqual(
    list('five-minute').filter((task) => !within.has(task)),
    [],
  )
})

test('terminal-bench-4.1 sandboxless subsets are sorted and canary is a subset of sandboxless', async () => {
  const file = Path.join(import.meta.dirname, '..', 'subsets.json')
  const subsets = Subset.parse(await Fs.readFile(file, 'utf8'), file)
  for (const evalName of ['terminal-bench-4.1', 'terminal-bench-4.1-workspace']) {
    const full = new Set(Subset.named(subsets, { eval: evalName, file, names: ['sandboxless'] }))
    const live = Subset.named(subsets, { eval: evalName, file, names: ['sandboxless-live'] })
    const worker = Subset.named(subsets, { eval: evalName, file, names: ['sandboxless-worker'] })
    const canary = Subset.named(subsets, { eval: evalName, file, names: ['sandboxless-canary'] })
    assert.equal(full.size, 22)
    assert.equal(live.length, 19)
    assert.equal(worker.length, 15)
    assert.equal(canary.length, 3)
    assert.deepEqual(
      canary.filter((task) => !full.has(task)),
      [],
    )
    assert.deepEqual(
      worker.filter((task) => !live.includes(task)),
      [],
    )
  }
  const dsLive = Subset.named(subsets, {
    eval: 'deep-swe-1.1',
    file,
    names: ['sandboxless-live'],
  })
  const dsWorker = Subset.named(subsets, {
    eval: 'deep-swe-1.1',
    file,
    names: ['sandboxless-worker'],
  })
  assert.deepEqual(dsLive, ['cattrs-partial-structuring-recovery', 'textual-kitty-key-phases'])
  assert.deepEqual(dsWorker, dsLive)
})
