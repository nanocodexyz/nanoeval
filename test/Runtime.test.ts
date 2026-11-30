import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as Runtime from '../cli/Runtime.ts'

const binary = (...names: string[]) =>
  new Uint8Array(Buffer.from('\x7fELF\0' + names.join('\0') + '\0', 'latin1'))

test('the glibc a hand needs is the newest version it names, and a static hand names none', () => {
  assert.equal(Runtime.glibc(binary('GLIBC_2.2.5', 'GLIBC_2.30', 'GLIBC_2.17')), '2.30')
  assert.equal(Runtime.glibc(binary('GLIBC_2.39', 'GLIBC_2.4', 'GLIBC_2.35')), '2.39')
  assert.equal(Runtime.glibc(binary('GLIBC_2.35', 'GLIBC_2.34', 'GLIBCXX_3.4')), '2.35')
  assert.equal(Runtime.glibc(binary('musl', 'GCC_3.0')), undefined)
})

test('glibc versions are ordered by their numbers, not their text', () => {
  assert.ok(Runtime.newer('2.39', '2.35') > 0)
  assert.ok(Runtime.newer('2.4', '2.35') < 0)
  assert.ok(Runtime.newer('2.2.5', '2.2') > 0)
  assert.equal(Runtime.newer('2.35', '2.35'), 0)
})

test('the bundled runner starts under Node with the CommonJS of its dependencies', async () => {
  const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-bundle-'))
  try {
    const file = Path.join(directory, 'runner.mjs')
    await Runtime.bundle(file)
    const ran = spawnSync(process.execPath, [file], { encoding: 'utf8' })
    assert.doesNotMatch(ran.stderr, /Dynamic require/)
    assert.match(ran.stderr + ran.stdout, /usage: runner --config FILE/)
  } finally {
    await Fs.rm(directory, { force: true, recursive: true })
  }
})
