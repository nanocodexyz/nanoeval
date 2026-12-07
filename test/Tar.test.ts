import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Tar from '../src/Tar.ts'

test('system tar extracts a packed archive with contents and modes', () => {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-tar-'))
  const long = 'environment/' + 'nested/'.repeat(14) + 'file.txt'
  const archive = Tar.pack([
    { data: Bytes.fromText('#!/bin/sh\necho ok\n'), executable: true, path: 'tests/test.sh' },
    { data: Bytes.fromText('FROM alpine:3.21\n'), path: 'environment/Dockerfile' },
    { data: new Uint8Array(1500).fill(7), path: long },
    { data: new Uint8Array(0), path: 'environment/empty' },
  ])
  Fs.writeFileSync(Path.join(directory, 'task.tar'), archive)
  execFileSync('tar', ['-xf', 'task.tar'], { cwd: directory })

  assert.equal(
    Fs.readFileSync(Path.join(directory, 'tests/test.sh'), 'utf8'),
    '#!/bin/sh\necho ok\n',
  )
  assert.equal(Fs.statSync(Path.join(directory, 'tests/test.sh')).mode & 0o111, 0o111)
  assert.equal(Fs.statSync(Path.join(directory, 'environment/Dockerfile')).mode & 0o111, 0)
  assert.equal(Fs.readFileSync(Path.join(directory, long)).length, 1500)
  assert.equal(Fs.readFileSync(Path.join(directory, 'environment/empty')).length, 0)
  Fs.rmSync(directory, { recursive: true })
})

test('pack refuses paths that leave the archive', () => {
  for (const path of ['/etc/passwd', '../escape', 'a//b', ''])
    assert.throws(() => Tar.pack([{ data: new Uint8Array(0), path }]), Tar.PathError)
})

test('unpack reads a packed archive and the long names that system tar writes', () => {
  const entries = [
    {
      data: Bytes.fromText('FROM alpine:3.21\n'),
      executable: false,
      path: 'environment/Dockerfile',
    },
    { data: Bytes.fromText('#!/bin/sh\necho ok\n'), executable: true, path: 'tests/test.sh' },
    {
      data: new Uint8Array(1500).fill(7),
      executable: false,
      path: 'tests/' + 'nested/'.repeat(14) + 'file.bin',
    },
  ]
  assert.deepEqual(
    Tar.unpack(Tar.pack(entries)),
    entries.toSorted((left, right) => (left.path < right.path ? -1 : 1)),
  )

  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-tar-'))
  const long = 'tests/' + 'n'.repeat(120) + '.txt'
  Fs.mkdirSync(Path.join(directory, 'task/tests'), { recursive: true })
  Fs.writeFileSync(Path.join(directory, 'task', long), 'long\n')
  Fs.writeFileSync(Path.join(directory, 'task/tests/test.sh'), 'echo ok\n', { mode: 0o755 })
  for (const format of ['gnu', 'pax', 'ustar']) {
    if (format === 'ustar') Fs.rmSync(Path.join(directory, 'task', long))
    execFileSync('tar', ['--format=' + format, '-cf', format + '.tar', '-C', 'task', '.'], {
      cwd: directory,
    })
    const unpacked = Tar.unpack(Fs.readFileSync(Path.join(directory, format + '.tar')))
    assert.deepEqual(
      unpacked.map((entry) => [entry.path, entry.executable, Bytes.toText(entry.data)]).sort(),
      [
        ...(format === 'ustar' ? [] : [[long, false, 'long\n']]),
        ['tests/test.sh', true, 'echo ok\n'],
      ],
    )
  }
  Fs.rmSync(directory, { recursive: true })
})

test('a path too long for a ustar header travels in a pax header that system tar and unpack read', () => {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-tar-'))
  const long = 'tests/fixtures/files/' + 'é-recover-valid-lz-literals-'.repeat(5) + '.bin'
  const entries = [
    { data: Bytes.fromText('long\n'), executable: true, path: long },
    { data: Bytes.fromText('echo ok\n'), executable: true, path: 'tests/test.sh' },
  ]
  const archive = Tar.pack(entries)
  assert.deepEqual(Tar.unpack(archive), entries)
  Fs.writeFileSync(Path.join(directory, 'task.tar'), archive)
  execFileSync('tar', ['-xf', 'task.tar'], { cwd: directory })
  assert.equal(Fs.readFileSync(Path.join(directory, long), 'utf8'), 'long\n')
  assert.equal(Fs.statSync(Path.join(directory, long)).mode & 0o111, 0o111)
  Fs.rmSync(directory, { recursive: true })
})

test('unpack refuses an entry that leaves the archive, a link and a truncated archive', () => {
  const archive = Tar.pack([{ data: Bytes.fromText('x'), path: 'aa/escape' }])
  const escaping = archive.slice()
  escaping.set(Bytes.fromText('../'), 0)
  assert.throws(() => Tar.unpack(escaping), Tar.PathError)
  const link = archive.slice()
  link[156] = 0x32
  assert.throws(() => Tar.unpack(link), Tar.PathError)
  assert.throws(() => Tar.unpack(archive.subarray(0, 512)), Tar.PathError)
})

test('unpackStream matches unpack across misaligned chunks and filters skipped entries', async () => {
  const long = 'tests/fixtures/' + 'nested-segment/'.repeat(9) + 'payload.bin'
  const entries = [
    {
      data: Bytes.fromText('FROM alpine:3.21\n'),
      executable: false,
      path: 'environment/Dockerfile',
    },
    {
      data: new Uint8Array(4096).fill(0xab),
      executable: false,
      path: 'site-packages/music21/corpus/bach/bwv1.mxl',
    },
    { data: Bytes.fromText('#!/bin/sh\necho ok\n'), executable: true, path: 'tests/test.sh' },
    { data: new Uint8Array(1337).fill(7), executable: false, path: long },
  ]
  const archive = Tar.pack(entries)
  const chunked = (bytes: Uint8Array, size: number) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += size) {
          controller.enqueue(bytes.subarray(offset, Math.min(offset + size, bytes.length)))
        }
        controller.close()
      },
    })

  const all: Tar.Entry[] = []
  await Tar.unpackStream(chunked(archive, 7), (entry) => {
    all.push(entry)
  })
  assert.deepEqual(all, Tar.unpack(archive))

  const kept: string[] = []
  await Tar.unpackStream(
    chunked(archive, 13),
    (entry) => {
      kept.push(entry.path)
    },
    { filter: (path) => !path.startsWith('site-packages/music21/corpus/') },
  )
  assert.deepEqual(kept, ['environment/Dockerfile', long, 'tests/test.sh'])

  await assert.rejects(
    () => Tar.unpackStream(chunked(archive.subarray(0, 512), 11), () => {}),
    Tar.PathError,
  )
})
