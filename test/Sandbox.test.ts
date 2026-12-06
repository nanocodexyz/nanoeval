import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { after, before, test } from 'node:test'
import { loadTask } from '../cli/nanoeval.ts'
import * as Converter from '../sandbox/Converter.ts'
import * as Store from '../sandbox/Store.ts'
import * as Host from '../sandbox/Host.ts'
import * as Sandboxd from '../sandbox/Sandboxd.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Local from '../src/Local.ts'
import * as Sandbox from '../src/Sandbox.ts'
import * as Slot from '../src/Slot.ts'
import * as Tar from '../src/Tar.ts'
import * as Krun from './Krun.ts'

const token = 'test-token'
const script = Fs.readFileSync(new URL('../sandbox/slot.sh', import.meta.url))
let root: string
let server: Sandboxd.Server

before(async () => {
  root = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-sandboxd-'))
  server = await Sandboxd.start({ execTimeoutMs: 30_000, host: '127.0.0.1', port: 0, root, token })
})

after(async () => {
  await server.close()
  Fs.rmSync(root, { force: true, recursive: true })
})

const wait = async (read: () => Promise<Slot.Phase>, tries = 200): Promise<Slot.Phase> => {
  for (; tries > 0; tries--) {
    const phase = await read()
    if (phase !== 'running' && phase !== 'none') return phase
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('the slot phase did not finish')
}

test('the local provider creates, drives and removes a sandbox', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  assert.equal(created.expiresAt, null)
  assert.ok(created.handle.home.startsWith(root))

  const sandbox = provider.connect(created.handle)
  await sandbox.write(created.handle.home + '/nested/file.txt', Bytes.fromText('hello'))
  assert.deepEqual(await sandbox.exec('cat nested/file.txt; echo warn >&2; exit 3'), {
    exitCode: 3,
    stderr: 'warn\n',
    stdout: 'hello',
  })
  await assert.rejects(Sandbox.run(sandbox, 'echo broken >&2; exit 9'), Sandbox.CommandError)
  await assert.rejects(
    sandbox.write('/etc/nanoeval-escape', Bytes.fromText('x')),
    Local.RequestError,
  )

  await provider.kill(created.handle)
  assert.ok(!Fs.existsSync(created.handle.home))
  await assert.rejects(sandbox.exec('true'), Local.RequestError)
  await assert.rejects(
    Local.create({ token: 'wrong', url: server.url }).create({
      metadata: {},
      template: undefined,
      timeoutSec: 60,
    }),
    Local.RequestError,
  )
})

test('shell quoting keeps arguments whole', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const value = 'it\'s a "test" $HOME \\ \n end'
  const output = await Sandbox.run(
    provider.connect(created.handle),
    'printf %s ' + Sandbox.quote(value),
  )
  assert.equal(output, value)
  await provider.kill(created.handle)
})

test('slots in one sandbox verify their own workspaces with the dir backend', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots'))
  await sandbox.write(slots.script, script)

  const capabilities = JSON.parse(await Sandbox.run(sandbox, slots.probe())) as Sandbox.Capabilities
  assert.ok(capabilities.cpus >= 1)
  assert.ok(capabilities.memory_mb > 0)
  assert.equal(typeof capabilities.kvm, 'boolean')
  assert.equal(capabilities.ca_bundle, false)
  assert.equal(capabilities.network, 'none')
  assert.equal(capabilities.slot_env, false)
  assert.equal(capabilities.slot_forward, false)
  const empty = Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.ok(empty.disk_mb > 0)
  assert.deepEqual(empty, { disk_mb: empty.disk_mb, setup: 'none', slots: {} })
  assert.throws(() => Slot.parseStatus('{"setup":"none","slots":{}}'))

  const task = await loadTask('tasks/extract-todos')
  const archive = Tar.pack(
    Object.entries(task.files).map(([path, data]) => ({
      data: Bytes.fromBase64(data),
      executable: task.executable.includes(path),
      path,
    })),
  )
  for (const slot of ['right', 'wrong']) {
    await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/' + slot))
    await sandbox.write(slots.taskFile(slot), archive)
    await Sandbox.run(
      sandbox,
      slots.up(slot, {
        backend: 'dir',
        cpus: 1,
        memoryMb: 256,
        network: 'host',
        storageMb: 1024,
      }),
    )
  }
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  for (const slot of ['right', 'wrong'])
    assert.equal(await wait(async () => (await status()).slots[slot]!.up), 'exit:0')

  const work = (slot: string) => created.handle.home + '/slots/' + slot + '/work'
  assert.equal(await Sandbox.run(sandbox, 'ls ' + Sandbox.quote(work('right'))), 'notes.md\n')
  await sandbox.write(
    work('right') + '/todos.txt',
    Bytes.fromText('publish benchmarks\nverify trajectories\n'),
  )
  await sandbox.write(work('wrong') + '/todos.txt', Bytes.fromText('nothing\n'))

  for (const slot of ['right', 'wrong']) await Sandbox.run(sandbox, slots.verify(slot, 30))
  assert.equal(await wait(async () => (await status()).slots['right']!.verify), 'exit:0')
  assert.equal(await wait(async () => (await status()).slots['wrong']!.verify), 'exit:1')
  const final = await status()
  assert.equal(final.slots['right']!.reward, 1)
  assert.equal(final.slots['wrong']!.reward, 0)
  assert.equal(
    await Sandbox.run(sandbox, slots.log('right', 'verify', 4096)),
    'todos.txt is correct\n',
  )
  assert.equal(
    await Sandbox.run(sandbox, slots.log('right', 'verify', 5)),
    'nanoeval-slot: the last 5 of the 21 bytes of this log follow\nrect\n',
  )
  assert.equal(Slot.exit(final.slots['wrong']!.verify), 1)

  await Sandbox.run(sandbox, slots.down('right', 'keep'))
  assert.deepEqual(Object.keys((await status()).slots), ['wrong'])
  await assert.rejects(
    Sandbox.run(
      sandbox,
      slots.up('Bad Slot', {
        backend: 'dir',
        cpus: 1,
        memoryMb: 1,
        network: 'host',
        storageMb: 1024,
      }),
    ),
    Sandbox.CommandError,
  )
  await provider.kill(created.handle)
  assert.ok(!Fs.existsSync(created.handle.home))
})

test('a slot runs the task solution in its workspace before the verifier', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/solved'))
  await sandbox.write(slots.script, script)

  const task = await loadTask('tasks/extract-todos', { solution: true })
  await sandbox.write(
    slots.taskFile('solved'),
    Tar.pack(
      Object.entries(task.files).map(([path, data]) => ({
        data: Bytes.fromBase64(data),
        executable: task.executable.includes(path),
        path,
      })),
    ),
  )
  const up = slots.up('solved', {
    backend: 'dir',
    cpus: 1,
    memoryMb: 256,
    network: 'host',
    storageMb: 1024,
  })
  await assert.rejects(Sandbox.run(sandbox, slots.solve('solved', 30)), Sandbox.CommandError)
  await Sandbox.run(sandbox, up)
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['solved']!.up), 'exit:0')
  assert.equal((await status()).slots['solved']!.solve, 'none')

  await Sandbox.run(sandbox, slots.solve('solved', 30))
  assert.equal(await wait(async () => (await status()).slots['solved']!.solve), 'exit:0')
  await Sandbox.run(sandbox, slots.verify('solved', 30))
  assert.equal(await wait(async () => (await status()).slots['solved']!.verify), 'exit:0')
  assert.equal((await status()).slots['solved']!.reward, 1)
  await provider.kill(created.handle)
})

test('a slot lists and returns every file its verifier wrote', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/files'))
  await sandbox.write(slots.script, script)
  await sandbox.write(
    slots.taskFile('files'),
    Tar.pack([
      {
        data: Bytes.fromText(
          [
            '#!/bin/sh',
            'logs=$NANOEVAL_VERIFIER_LOGS',
            'mkdir -p "$logs/nested"',
            'printf \'{}\' >"$logs/ctrf.json"',
            'printf \'\\377\\000\\376\' >"$logs/nested/data.bin"',
            'ln -s /etc/passwd "$logs/link"',
            'printf \'1\\n\' >"$logs/reward.txt"',
            '',
          ].join('\n'),
        ),
        executable: true,
        path: 'tests/test.sh',
      },
    ]),
  )
  assert.equal(await Sandbox.run(sandbox, slots.files('files')), '')
  await Sandbox.run(
    sandbox,
    slots.up('files', {
      backend: 'dir',
      cpus: 1,
      memoryMb: 1,
      network: 'host',
      storageMb: 1024,
    }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['files']!.up), 'exit:0')
  await Sandbox.run(sandbox, slots.verify('files', 30))
  assert.equal(await wait(async () => (await status()).slots['files']!.verify), 'exit:0')

  assert.deepEqual(Slot.parseFiles(await Sandbox.run(sandbox, slots.files('files'))), [
    { bytes: 2, path: 'ctrf.json' },
    { bytes: 3, path: 'nested/data.bin' },
    { bytes: 2, path: 'reward.txt' },
  ])
  assert.deepEqual(
    [...Bytes.fromBase64(await Sandbox.run(sandbox, slots.file('files', 'nested/data.bin')))],
    [0xff, 0x00, 0xfe],
  )
  for (const path of ['link', '../verify.log', 'missing.txt'])
    await assert.rejects(Sandbox.run(sandbox, slots.file('files', path)), Sandbox.CommandError)
  assert.throws(() => Slot.parseFiles('12 no-tab\n'))
  await provider.kill(created.handle)
})

test('pruning removes the environment disks that no microVM holds', async () => {
  const cache = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-cache-'))
  const base = Path.join(cache, 'disks', 'disk-128')
  const files = ['.ext4', '.env', '.user', '.workdir'].map((suffix) => base + suffix)
  Fs.mkdirSync(Path.dirname(base), { recursive: true })
  for (const file of files) Fs.writeFileSync(file, '')
  const prune = (...mode: string[]) =>
    execFileSync('bash', ['sandbox/slot.sh', 'prune', ...mode], {
      env: { ...process.env, NANOEVAL_CACHE: cache },
    }).toString()
  const holder = spawn('flock', ['-s', base + '.use', 'sleep', '300.25'])
  try {
    for (let tries = 0; tries < 100 && !Fs.existsSync(base + '.use'); tries++)
      await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(prune('dry-run'), 'used disk ' + base + '.ext4\n')
    assert.equal(prune(), 'kept disk ' + base + '.ext4\n')
    assert.ok(files.every((file) => Fs.existsSync(file)))
  } finally {
    const exited = new Promise((resolve) => holder.once('exit', resolve))
    holder.kill('SIGKILL')
    await exited
    spawnSync('pkill', ['-KILL', '-f', 'sleep 300.2[5]'])
  }
  assert.equal(prune('dry-run'), 'unused disk ' + base + '.ext4\n')
  assert.ok(files.every((file) => Fs.existsSync(file)))
  assert.equal(prune(), 'removed disk ' + base + '.ext4\n')
  assert.ok(files.every((file) => !Fs.existsSync(file)))
  assert.equal(prune(), '')
  Fs.rmSync(cache, { force: true, recursive: true })
})

test('taking a slot down ends the work it still runs', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/busy'))
  await sandbox.write(slots.script, script)
  await sandbox.write(
    slots.taskFile('busy'),
    Tar.pack([
      {
        data: Bytes.fromText('#!/bin/sh\nsleep 300.125\n'),
        executable: true,
        path: 'tests/test.sh',
      },
    ]),
  )
  await Sandbox.run(
    sandbox,
    slots.up('busy', {
      backend: 'dir',
      cpus: 1,
      memoryMb: 1,
      network: 'host',
      storageMb: 1024,
    }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['busy']!.up), 'exit:0')

  await Sandbox.run(sandbox, slots.verify('busy', 300))
  const sleeping = async () => (await sandbox.exec('pgrep -f "sleep 300.12[5]"')).stdout.trim()
  for (let tries = 0; tries < 100 && !(await sleeping()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 50))
  assert.notEqual(await sleeping(), '')
  assert.equal((await status()).slots['busy']!.verify, 'running')

  await Sandbox.run(sandbox, slots.down('busy', 'keep'))
  for (let tries = 0; tries < 100 && (await sleeping()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(await sleeping(), '')
  await provider.kill(created.handle)
})

test('deleting a sandbox ends the work its slots still run', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/left'))
  await sandbox.write(slots.script, script)
  await sandbox.write(
    slots.taskFile('left'),
    Tar.pack([
      {
        data: Bytes.fromText('#!/bin/sh\nsleep 300.375\n'),
        executable: true,
        path: 'tests/test.sh',
      },
    ]),
  )
  await Sandbox.run(
    sandbox,
    slots.up('left', {
      backend: 'dir',
      cpus: 1,
      memoryMb: 1,
      network: 'host',
      storageMb: 1024,
    }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['left']!.up), 'exit:0')
  await Sandbox.run(sandbox, slots.verify('left', 300))
  const sleeping = () => execFileSync('pgrep', ['-f', 'sleep 300.37[5]']).toString().trim()
  const idle = () => {
    try {
      return sleeping() === ''
    } catch {
      return true
    }
  }
  for (let tries = 0; tries < 100 && idle(); tries++)
    await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(!idle())

  await provider.kill(created.handle)
  for (let tries = 0; tries < 100 && !idle(); tries++)
    await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(idle())
})

test('a slot refuses a network its backend does not have', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/alone'))
  await sandbox.write(slots.script, script)
  await sandbox.write(slots.taskFile('alone'), Tar.pack([]))
  await Sandbox.run(
    sandbox,
    slots.up('alone', {
      backend: 'dir',
      cpus: 1,
      memoryMb: 256,
      network: 'private',
      storageMb: 1024,
    }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['alone']!.up), 'exit:2')
  assert.match(
    await Sandbox.run(sandbox, slots.log('alone', 'up', 4096)),
    /the dir backend has no private network/,
  )
  await provider.kill(created.handle)
})

test('a slot that cannot close its network refuses a task that asks for it', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(created.handle.home + '/slots/alone'))
  await sandbox.write(slots.script, script)
  await sandbox.write(slots.taskFile('alone'), Tar.pack([]))
  await sandbox.write(slots.offlineFile('alone'), Buffer.from('agent\n'))
  await Sandbox.run(
    sandbox,
    slots.up('alone', { backend: 'dir', cpus: 1, memoryMb: 256, network: 'host', storageMb: 1024 }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['alone']!.up), 'exit:2')
  assert.match(
    await Sandbox.run(sandbox, slots.log('alone', 'up', 4096)),
    /a dir slot on the host network cannot close its network/,
  )
  await provider.kill(created.handle)
})

test('a slot that its machine cannot bring up says so with the exit status of up', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const home = created.handle.home
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home })
  const machine = 'exit:' + Slot.machineExit
  const up = async (
    slot: string,
    input: { backend: Slot.Backend; disk?: string; env?: string },
  ): Promise<[Slot.Phase, string]> => {
    const called = await sandbox.exec(
      (input.env ? input.env + ' ' : '') +
        slots.up(slot, {
          backend: input.backend,
          cpus: 1,
          ...(input.disk ? { disk: input.disk } : {}),
          memoryMb: 256,
          network: 'host',
          storageMb: 1024,
        }),
    )
    if (called.exitCode !== 0) return [`exit:${called.exitCode}`, called.stderr]
    return [
      await wait(
        async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status())).slots[slot]!.up,
      ),
      await Sandbox.run(sandbox, slots.log(slot, 'up', 4096)),
    ]
  }
  try {
    await sandbox.write(slots.script, script)
    await Sandbox.run(
      sandbox,
      'mkdir -p cache rt/krun slots/archive slots/blocked slots/disk slots/none slots/policy && ' +
        'touch slots/blocked/work && printf x > slots/archive/tests.tar && ' +
        "printf '#!/bin/sh\n' > rt/krun/nanoeval-krun && chmod +x rt/krun/nanoeval-krun",
    )

    const absent = await up('absent', { backend: 'dir' })
    assert.equal(absent[0], machine, 'a slot directory that cannot be written is the machine')
    assert.match(absent[1], /up\.status: No such file or directory/)

    const blocked = await up('blocked', { backend: 'dir' })
    assert.equal(blocked[0], machine, 'a workspace that cannot be made is the machine')
    assert.match(blocked[1], /mkdir: cannot create directory .*work.: File exists/)

    const policy = await up('policy', {
      backend: 'ns',
      disk: home + '/cache/disk',
      env: 'NANOEVAL_SLOT_ENV=' + Sandbox.quote(home + '/missing.env'),
    })
    assert.equal(policy[0], machine, 'host policy that names no file is the machine')
    assert.match(policy[1], /NANOEVAL_SLOT_ENV is not a file/)

    const archive = await up('archive', { backend: 'dir' })
    assert.equal(archive[0], 'exit:2', 'an archive of the task that does not unpack is the task')
    assert.match(archive[1], /tar: /)

    const disk = await up('disk', { backend: 'ns', disk: home + '/cache/disk' })
    assert.equal(disk[0], 'exit:2', 'a disk of the task that is not in the cache is the task')
    assert.match(disk[1], /the environment disk .* is not in the cache/)

    const none = await up('none', { backend: 'krun' })
    assert.equal(none[0], 'exit:2', 'a row without a disk for a slot that boots one is the row')
    assert.match(none[1], /boots an environment disk and was given none/)
  } finally {
    await provider.kill(created.handle)
  }
})

test('a finished setup runs again for another pin or another boot, and not for the same', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const home = created.handle.home
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home })
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  const setup = async (sha256: string) => {
    await Sandbox.run(
      sandbox,
      'NANOEVAL_NANOCODE="$(command -v bash)" ' +
        slots.setup({ backend: 'dir', network: 'host', runtime: { ...Slot.runtime, sha256 } }),
    )
    assert.equal(
      await wait(async () => (await status()).setup),
      'exit:0',
      await Sandbox.run(sandbox, slots.log('-', 'setup', 4096)),
    )
    return Sandbox.run(sandbox, 'cat setup.status.pid')
  }
  let hand = ''
  try {
    await sandbox.write(slots.script, script)
    const first = await setup(Slot.runtime.sha256)
    assert.equal(await setup(Slot.runtime.sha256), first, 'the same setup does not run again')

    await Sandbox.run(sandbox, 'mkdir slots/kept && mkfifo hold')
    hand = (
      await Sandbox.run(
        sandbox,
        'cd rt && { if [ -x ld.so ]; then exec ./ld.so --library-path lib ./nanocode -c "read <../hold"; ' +
          'else exec ./nanocode -c "read <../hold"; fi; } >/dev/null 2>&1 </dev/null & echo $!',
      )
    ).trim()
    const second = await setup('another')
    assert.notEqual(second, first, 'a setup for another pin of the hand runs again')
    await Sandbox.run(sandbox, 'kill -0 ' + hand)
    assert.deepEqual(
      Object.keys((await status()).slots),
      ['kept'],
      'a setup of the same boot keeps the slots of the sandbox',
    )

    await Sandbox.run(sandbox, "sed -i '1s/.*/earlier/' setup.for")
    const third = await setup('another')
    assert.notEqual(third, second, 'a setup made in an earlier boot runs again')
    assert.deepEqual((await status()).slots, {}, 'and removes the slots that ended with that boot')
    assert.equal(await setup('another'), third, 'and is not run again in this boot')
  } finally {
    if (hand) await sandbox.exec('kill ' + hand)
    await provider.kill(created.handle)
  }
})

test('a setup gives slots the names the machine maps to the addresses of its forwards', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  const setup = async (forward: string) => {
    await Sandbox.run(
      sandbox,
      'NANOEVAL_NANOCODE="$(command -v bash)" NANOEVAL_SLOT_FORWARD=' +
        Sandbox.quote(forward) +
        ' ' +
        slots.setup({ backend: 'dir', network: 'host', runtime: Slot.runtime }),
    )
    return wait(async () => (await status()).setup)
  }
  const kept = ['127.0.0.1', '127.0.0.2'].flatMap((address) => [address, '::ffff:' + address])
  const mapped = Fs.readFileSync('/etc/hosts', 'utf8')
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim().split(/\s+/))
    .filter(([address, ...names]) => kept.includes(address!) && names.length > 0)
    .map(([address, ...names]) => address + '\t' + names.join(' ') + '\n')
    .join('')
  try {
    await sandbox.write(slots.script, script)
    assert.ok(mapped, 'the machine names 127.0.0.1 in /etc/hosts')
    assert.equal(await setup('127.0.0.1:9 127.0.0.2:443'), 'exit:0')
    assert.equal(await Sandbox.run(sandbox, 'cat rt/krun/hosts'), mapped)
    assert.equal(await setup(''), 'exit:0', 'a setup for other forwards runs again')
    assert.equal(await Sandbox.run(sandbox, 'cat rt/krun/hosts'), '')
    assert.equal(await setup('10.0.0.1:443'), 'exit:2', 'a forward off the loopback is refused')
  } finally {
    await provider.kill(created.handle)
  }
})

test(
  'a krun slot runs the solution and the verifier in a microVM',
  { skip: Krun.missing() ?? false },
  async () => {
    const provider = Local.create({ token, url: server.url })
    const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
    const home = created.handle.home
    const sandbox = provider.connect(created.handle)
    const slots = Slot.create({ home })
    const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
    const cache = home + '/cache'
    const cached = (command: string) => 'NANOEVAL_CACHE=' + Sandbox.quote(cache) + ' ' + command
    const guest = (command: string) =>
      sandbox.exec(
        'cd ' +
          Sandbox.quote(home + '/slots/vm') +
          ' && ' +
          Sandbox.quote(home + '/rt/krun/nanoeval-krun') +
          ' exec --socket vm.sock --cwd /app -- sh -c ' +
          Sandbox.quote(command),
      )

    try {
      await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(home + '/slots/vm'))
      await sandbox.write(slots.script, script)
      await Sandbox.run(
        sandbox,
        cached(
          'NANOEVAL_SLOT_FORWARD=127.0.0.1:9 ' +
            slots.setup({ backend: 'krun', network: 'host', runtime: Slot.runtime }),
        ),
      )
      assert.equal(await wait(async () => (await status()).setup, 12_000), 'exit:0')
      const capabilities = JSON.parse(
        await Sandbox.run(sandbox, slots.probe()),
      ) as Sandbox.Capabilities
      assert.equal(capabilities.krun, true)

      const task = await loadTask('tasks/extract-todos', { solution: true })
      task.files['solution/solve.sh'] = Bytes.toBase64(
        Bytes.fromText(
          Bytes.toText(Bytes.fromBase64(task.files['solution/solve.sh']!)) +
            'printf "%s\\n" "$OMP_THREAD_LIMIT" >/tmp/omp-thread-limit\n',
        ),
      )
      await sandbox.write(
        slots.taskFile('vm'),
        Tar.pack(
          Object.entries(task.files).map(([path, data]) => ({
            data: Bytes.fromBase64(data),
            executable: task.executable.includes(path),
            path,
          })),
        ),
      )
      const disk = cache + '/disks/fixture'
      Fs.mkdirSync(cache + '/disks', { recursive: true })
      await Host.describe(
        disk,
        await Converter.create({
          home: cache + '/converter',
          layers: Converter.defaultLayers(Store.defaultCache()),
        }).convert(
          { context: 'tasks/extract-todos/environment', storageMb: task.environment.storageMb },
          disk + '.ext4',
        ),
      )
      await Sandbox.run(
        sandbox,
        cached(
          slots.up('vm', {
            backend: 'krun',
            cpus: task.environment.cpus,
            disk,
            memoryMb: task.environment.memoryMb,
            network: 'host',
            storageMb: task.environment.storageMb,
          }),
        ),
      )
      assert.equal(await wait(async () => (await status()).slots['vm']!.up, 2_400), 'exit:0')
      assert.equal(Krun.machines(root).length, 1)

      assert.deepEqual(await guest('nproc; ls; ls -d /tests /solution; echo warn >&2; exit 7'), {
        exitCode: 7,
        stderr:
          'ls: /tests: No such file or directory\nls: /solution: No such file or directory\nwarn\n',
        stdout: '1\nnotes.md\n',
      })
      assert.equal((await guest('cat /proc/sys/kernel/pid_max')).stdout, '32768\n')
      const forwarded = await Sandbox.run(sandbox, 'cat rt/krun/hosts')
      assert.ok(forwarded, 'the machine names the address of the forward')
      assert.equal(
        (await guest('cat /etc/hosts')).stdout,
        '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n' + forwarded,
        'a guest maps the names the machine maps to the address of a forward',
      )
      assert.equal(
        (await guest('if (: </dev/tty) 2>/dev/null; then echo terminal; else echo none; fi'))
          .stdout,
        'none\n',
      )
      const memoryKb = Number((await guest("awk '/MemTotal/ { print $2 }' /proc/meminfo")).stdout)
      assert.ok(memoryKb > 0 && memoryKb < 2 * task.environment.memoryMb * 1024, memoryKb + ' kB')

      await Sandbox.run(sandbox, slots.solve('vm', 30))
      assert.equal(await wait(async () => (await status()).slots['vm']!.solve), 'exit:0')
      assert.equal(
        (await guest('cat /tmp/omp-thread-limit')).stdout,
        '1\n',
        'OpenMP in the slot runs no more threads than the slot has vCPUs',
      )
      await Sandbox.run(sandbox, slots.verify('vm', 30))
      assert.equal(await wait(async () => (await status()).slots['vm']!.verify), 'exit:0')
      assert.equal((await status()).slots['vm']!.reward, 1)
      assert.equal((await guest('ls /tests')).stdout, 'test.sh\n')

      const disks = () => Fs.readdirSync(cache + '/disks').filter((name) => name.endsWith('.ext4'))
      const prune = (mode: string) =>
        Sandbox.run(sandbox, cached('bash ' + Sandbox.quote(slots.script) + ' prune ' + mode))
      assert.equal(disks().length, 1)
      assert.match(await prune('dry-run'), /^used disk .*\.ext4$/m)
      assert.match(await prune('remove'), /^kept disk .*\.ext4$/m)
      assert.equal(disks().length, 1)

      await Sandbox.run(sandbox, cached(slots.down('vm', 'remove')))
      assert.deepEqual(Krun.machines(root), [])
      assert.deepEqual(disks(), [])
      assert.deepEqual((await status()).slots, {})
    } finally {
      await provider.kill(created.handle)
    }
    assert.deepEqual(Krun.machines(root), [])
  },
)

test('a dir slot forks into branches that start from what its workspace held and verify alone', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  const home = created.handle.home
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(home + '/slots/trunk'))
  await sandbox.write(slots.script, script)
  const task = await loadTask('tasks/extract-todos', { solution: true })
  await sandbox.write(
    slots.taskFile('trunk'),
    Tar.pack(
      Object.entries(task.files).map(([path, data]) => ({
        data: Bytes.fromBase64(data),
        executable: task.executable.includes(path),
        path,
      })),
    ),
  )
  await assert.rejects(
    Sandbox.run(sandbox, slots.fork('trunk', { branch: 'trunk-b1', when: 'start' })),
    /is not up/,
  )
  await Sandbox.run(
    sandbox,
    slots.up('trunk', { backend: 'dir', cpus: 1, memoryMb: 256, network: 'host', storageMb: 1024 }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['trunk']!.up), 'exit:0')
  await Sandbox.run(
    sandbox,
    'echo before-the-fork > ' + Sandbox.quote(home + '/slots/trunk/work/state'),
  )
  for (const branch of ['trunk-b1', 'trunk-b2'])
    await Sandbox.run(sandbox, slots.fork('trunk', { branch, when: 'start' }))
  for (const branch of ['trunk-b1', 'trunk-b2']) {
    assert.equal(await wait(async () => (await status()).slots[branch]!.up), 'exit:0')
    assert.equal(
      await Sandbox.run(sandbox, 'cat ' + Sandbox.quote(home + '/slots/' + branch + '/work/state')),
      'before-the-fork\n',
    )
    assert.equal(
      await Sandbox.run(sandbox, 'cat ' + Sandbox.quote(home + '/slots/' + branch + '/workdir')),
      home + '/slots/' + branch + '/work\n',
    )
  }
  await Sandbox.run(sandbox, slots.solve('trunk-b2', 30))
  assert.equal(await wait(async () => (await status()).slots['trunk-b2']!.solve), 'exit:0')
  for (const slot of ['trunk', 'trunk-b1', 'trunk-b2']) {
    await Sandbox.run(sandbox, slots.verify(slot, 30))
    await wait(async () => (await status()).slots[slot]!.verify)
  }
  const after = await status()
  assert.deepEqual(
    ['trunk', 'trunk-b1', 'trunk-b2'].map((slot) => after.slots[slot]!.reward),
    [0, 0, 1],
  )
  await provider.kill(created.handle)
})

test('deleting a sandbox with a bundled runtime runs slot.sh destroy from NANOEVAL_CACHE and removes the directory', async () => {
  const base = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-sandboxd-bundled-'))
  const sandboxes = Path.join(base, 'sandboxes')
  const cache = Path.join(base, 'cache')
  const runtimeDir = Path.join(cache, 'runtime', 'digest123')
  const marker = Path.join(base, 'destroyed.txt')
  Fs.mkdirSync(runtimeDir, { recursive: true })
  Fs.writeFileSync(
    Path.join(runtimeDir, 'slot.sh'),
    '#!/usr/bin/env bash\nset -eu\nprintf "%s %s\\n" "$1" "$NANOEVAL_HOME" >> ' +
      Sandbox.quote(marker) +
      '\nrm -rf "$NANOEVAL_HOME"\n',
    { mode: 0o755 },
  )
  for (const useMachine of [false, true]) {
    Fs.rmSync(marker, { force: true })
    const bundled = await Sandboxd.start({
      env: { NANOEVAL_CACHE: cache },
      execTimeoutMs: 30_000,
      host: '127.0.0.1',
      ...(useMachine
        ? {
            machine: {
              exec: async (command, opts) => {
                const out = spawnSync('bash', ['-c', command], {
                  cwd: opts.cwd,
                  env: { ...process.env, ...opts.env },
                  input: opts.input,
                  timeout: opts.timeoutMs,
                })
                return {
                  exitCode: out.status ?? 1,
                  stderr: out.stderr?.toString() ?? '',
                  stdout: out.stdout?.toString() ?? '',
                }
              },
            },
          }
        : {}),
      port: 0,
      root: sandboxes,
      token,
    })
    try {
      const provider = Local.create({ token, url: bundled.url })
      const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
      assert.ok(Fs.existsSync(created.handle.home))
      await provider.kill(created.handle)
      assert.ok(!Fs.existsSync(created.handle.home), 'sandbox directory was not removed')
      assert.equal(Fs.readFileSync(marker, 'utf8').trim(), 'destroy ' + created.handle.home)
    } finally {
      await bundled.close()
    }
  }
  Fs.rmSync(base, { force: true, recursive: true })
})

test('deleting a sandbox kills a detached runner process group and its child mutating slots before removing the directory', async () => {
  const base = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-sandboxd-race-'))
  const sandboxes = Path.join(base, 'sandboxes')
  for (const useMachine of [false, true]) {
    const raceServer = await Sandboxd.start({
      execTimeoutMs: 30_000,
      host: '127.0.0.1',
      ...(useMachine
        ? {
            machine: {
              exec: async (command, opts) => {
                const out = spawnSync('bash', ['-c', command], {
                  cwd: opts.cwd,
                  env: { ...process.env, ...opts.env },
                  input: opts.input,
                  timeout: opts.timeoutMs,
                })
                return {
                  exitCode: out.status ?? 1,
                  stderr: out.stderr?.toString() ?? '',
                  stdout: out.stdout?.toString() ?? '',
                }
              },
            },
          }
        : {}),
      port: 0,
      root: sandboxes,
      token,
    })
    let childPid: number | undefined
    try {
      const provider = Local.create({ token, url: raceServer.url })
      const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
      const runtimeDir = Path.join(created.handle.home, 'cache', 'runtime', 'digest-race')
      Fs.mkdirSync(runtimeDir, { recursive: true })
      Fs.writeFileSync(Path.join(runtimeDir, 'slot.sh'), script, { mode: 0o755 })
      const childPidFile = Path.join(base, 'child-' + String(useMachine) + '.pid')
      const runner = spawn(
        'bash',
        [
          '-c',
          'bash -c ' +
            Sandbox.quote(
              'echo $$ > "$CHILD_PID_FILE"; while :; do mkdir -p slots/active && printf x > slots/active/phase; sleep 0.01; done',
            ) +
            ' & wait',
        ],
        {
          cwd: created.handle.home,
          detached: true,
          env: { ...process.env, CHILD_PID_FILE: childPidFile },
          stdio: 'ignore',
        },
      )
      assert.ok(runner.pid)
      Fs.writeFileSync(Path.join(created.handle.home, 'runner.pid'), String(runner.pid) + '\n')
      for (let i = 0; i < 100 && !Fs.existsSync(childPidFile); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.ok(Fs.existsSync(childPidFile), 'child mutator process never started')
      childPid = Number(Fs.readFileSync(childPidFile, 'utf8').trim())
      assert.ok(Number.isInteger(childPid) && childPid > 1 && childPid !== runner.pid)
      await provider.kill(created.handle)
      assert.ok(!Fs.existsSync(created.handle.home), 'sandbox directory was not removed')
      assert.throws(
        () => process.kill(childPid!, 0),
        'runner child process outlived sandbox delete',
      )
    } finally {
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {}
      }
      await raceServer.close()
    }
  }
  Fs.rmSync(base, { force: true, recursive: true })
})

test('dir backend loads slot env before phase overrides across preflight, agent, solve, and verify', async () => {
  const provider = Local.create({ token, url: server.url })
  const created = await provider.create({ metadata: {}, template: undefined, timeoutSec: 60 })
  const sandbox = provider.connect(created.handle)
  const slots = Slot.create({ home: created.handle.home })
  const dir = created.handle.home + '/slots/envcheck'
  await Sandbox.run(sandbox, 'mkdir -p ' + Sandbox.quote(dir + '/agent'))
  await sandbox.write(slots.script, script)

  const taskArchive = Tar.pack([
    {
      data: Bytes.fromText(
        '#!/bin/sh\nprintf "solve:%s:%s\n" "$BASE_VAR" "$PHASE_VAR" > solve.out\n',
      ),
      executable: true,
      path: 'solution/solve.sh',
    },
    {
      data: Bytes.fromText(
        '#!/bin/sh\nprintf "verify:%s:%s\n" "$BASE_VAR" "$PHASE_VAR" > "$NANOEVAL_VERIFIER_LOGS/verify.out"\n',
      ),
      executable: true,
      path: 'tests/test.sh',
    },
  ])
  await sandbox.write(slots.taskFile('envcheck'), taskArchive)
  await sandbox.write(
    slots.envFile('envcheck', 'env'),
    Bytes.fromText(Slot.envFile({ BASE_VAR: 'from-env', PHASE_VAR: 'base' })),
  )
  await sandbox.write(
    slots.envFile('envcheck', 'solution.env'),
    Bytes.fromText(Slot.envFile({ PHASE_VAR: 'solution-override' })),
  )
  await sandbox.write(
    slots.envFile('envcheck', 'verifier.env'),
    Bytes.fromText(Slot.envFile({ PHASE_VAR: 'verifier-override' })),
  )
  await Sandbox.run(
    sandbox,
    slots.up('envcheck', {
      backend: 'dir',
      cpus: 1,
      memoryMb: 256,
      network: 'host',
      storageMb: 1024,
    }),
  )
  const status = async () => Slot.parseStatus(await Sandbox.run(sandbox, slots.status()))
  assert.equal(await wait(async () => (await status()).slots['envcheck']!.up), 'exit:0')

  const preflightOut = await Sandbox.run(
    sandbox,
    'printf %s ' +
      Sandbox.quote('printf %s:%s "$BASE_VAR" "$PHASE_VAR"\n') +
      ' | ' +
      slots.preflight('envcheck', 10),
  )
  assert.equal(preflightOut, 'from-env:base')

  await sandbox.write(
    dir + '/agent/run.sh',
    Bytes.fromText('printf "agent:%s:%s\n" "$BASE_VAR" "$PHASE_VAR"'),
  )
  await sandbox.write(dir + '/agent/instruction.md', Bytes.fromText('hi'))
  await Sandbox.run(
    sandbox,
    'printf "tok\n" | ' +
      slots.agent('envcheck', { timeoutSec: 10, url: 'http://127.0.0.1:8787/model' }),
  )
  assert.equal(
    await wait(async () => {
      const value = (
        await Sandbox.run(
          sandbox,
          'cat ' + Sandbox.quote(dir + '/agent.status') + ' 2>/dev/null || true',
        )
      ).trim()
      return value ? (value as Slot.Phase) : 'none'
    }),
    'exit:0',
  )
  assert.equal(
    await Sandbox.run(sandbox, 'cat ' + Sandbox.quote(dir + '/agent.out')),
    'agent:from-env:base\n',
  )

  await Sandbox.run(sandbox, slots.solve('envcheck', 10))
  assert.equal(await wait(async () => (await status()).slots['envcheck']!.solve), 'exit:0')
  assert.equal(
    await Sandbox.run(sandbox, 'cat ' + Sandbox.quote(dir + '/work/solve.out')),
    'solve:from-env:solution-override\n',
  )

  await Sandbox.run(sandbox, slots.verify('envcheck', 10))
  assert.equal(await wait(async () => (await status()).slots['envcheck']!.verify), 'exit:0')
  assert.equal(
    await Sandbox.run(sandbox, 'cat ' + Sandbox.quote(dir + '/verifier/verify.out')),
    'verify:from-env:verifier-override\n',
  )

  await provider.kill(created.handle)
})

test('separate verifier krun mode clears stale directory artifacts while preserving excluded paths and root', async () => {
  const tmp = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-sep-krun-'))
  try {
    const home = Path.join(tmp, 'home')
    const dir = Path.join(home, 'slots', 'sep')
    const base = Path.join(tmp, 'verifier-disk')
    const agentRoot = Path.join(tmp, 'agent-fs')
    const verifierRoot = Path.join(tmp, 'verifier-fs')
    const execLog = Path.join(tmp, 'exec.log')
    Fs.mkdirSync(Path.join(home, 'rt', 'krun'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'separate'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'task', 'tests'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'io'), { recursive: true })
    Fs.mkdirSync(Path.join(agentRoot, 'components'), { recursive: true })
    Fs.mkdirSync(Path.join(agentRoot, 'work'), { recursive: true })
    Fs.mkdirSync(Path.join(verifierRoot, 'components'), { recursive: true })
    Fs.mkdirSync(Path.join(verifierRoot, 'work', 'node_modules', 'pkg'), { recursive: true })
    Fs.mkdirSync(Path.join(verifierRoot, 'work', 'stale-dir'), { recursive: true })

    Fs.writeFileSync(Path.join(agentRoot, 'components', 'kept.tsx'), 'edited')
    Fs.writeFileSync(Path.join(agentRoot, 'components', 'added.tsx'), 'new')
    Fs.writeFileSync(Path.join(agentRoot, 'work', 'updated.ts'), 'v2')
    Fs.writeFileSync(Path.join(agentRoot, 'work', 'agent.tmp'), 'ignored')

    Fs.writeFileSync(Path.join(verifierRoot, 'components', 'deleted.tsx'), 'stale')
    Fs.writeFileSync(Path.join(verifierRoot, 'components', 'kept.tsx'), 'original')
    Fs.writeFileSync(
      Path.join(verifierRoot, 'work', 'node_modules', 'pkg', 'index.js'),
      'preinstalled',
    )
    Fs.writeFileSync(Path.join(verifierRoot, 'work', 'preexisting.tmp'), 'keep-tmp')
    Fs.writeFileSync(Path.join(verifierRoot, 'work', 'stale.ts'), 'stale')
    Fs.writeFileSync(Path.join(verifierRoot, 'work', 'stale-dir', 'dead.ts'), 'stale')
    Fs.writeFileSync(Path.join(verifierRoot, 'work', 'updated.ts'), 'v1')

    Fs.writeFileSync(base + '.ext4', '')
    Fs.writeFileSync(base + '.env', '')
    Fs.writeFileSync(base + '.user', '0\n')
    Fs.writeFileSync(base + '.workdir', '/\n')
    Fs.writeFileSync(Path.join(dir, 'backend'), 'krun\n')
    Fs.writeFileSync(Path.join(dir, 'workdir'), '/\n')
    Fs.writeFileSync(Path.join(dir, 'up.args'), 'sep\nkrun\n1\n256\nhost\n')
    Fs.writeFileSync(Path.join(dir, 'separate', 'up'), '1 256 1 ' + base + '\n')
    Fs.writeFileSync(Path.join(dir, 'separate', 'hooks'), '')
    Fs.writeFileSync(
      Path.join(dir, 'separate', 'artifacts'),
      [
        ['main', Path.join(verifierRoot, 'components')].join('\t'),
        ['main', Path.join(verifierRoot, 'work'), 'node_modules', '*.tmp'].join('\t'),
        ['main', '/'].join('\t'),
      ].join('\n') + '\n',
    )
    Fs.writeFileSync(
      Path.join(dir, 'task', 'tests', 'test.sh'),
      [
        '#!/bin/sh',
        'set -eu',
        'test ! -e ' + Sandbox.quote(Path.join(verifierRoot, 'components', 'deleted.tsx')),
        'test "$(cat ' +
          Sandbox.quote(Path.join(verifierRoot, 'components', 'kept.tsx')) +
          ')" = edited',
        'test "$(cat ' +
          Sandbox.quote(Path.join(verifierRoot, 'components', 'added.tsx')) +
          ')" = new',
        'test ! -e ' + Sandbox.quote(Path.join(verifierRoot, 'work', 'stale.ts')),
        'test ! -e ' + Sandbox.quote(Path.join(verifierRoot, 'work', 'stale-dir')),
        'test ! -e ' + Sandbox.quote(Path.join(verifierRoot, 'work', 'agent.tmp')),
        'test "$(cat ' + Sandbox.quote(Path.join(verifierRoot, 'work', 'updated.ts')) + ')" = v2',
        'test "$(cat ' +
          Sandbox.quote(Path.join(verifierRoot, 'work', 'node_modules', 'pkg', 'index.js')) +
          ')" = preinstalled',
        'test "$(cat ' +
          Sandbox.quote(Path.join(verifierRoot, 'work', 'preexisting.tmp')) +
          ')" = keep-tmp',
        'printf "1\\n" > ' +
          Sandbox.quote(Path.join(verifierRoot, 'logs', 'verifier', 'reward.txt')),
        '',
      ].join('\n'),
      { mode: 0o755 },
    )

    const fakeKrun = Path.join(home, 'rt', 'krun', 'nanoeval-krun')
    Fs.writeFileSync(
      fakeKrun,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'AGENT_ROOT=' + Sandbox.quote(agentRoot),
        'VERIFIER_ROOT=' + Sandbox.quote(verifierRoot),
        'EXEC_LOG=' + Sandbox.quote(execLog),
        'cmd=$1; shift',
        'case $cmd in',
        '  vm) sleep 30 ;;',
        '  ready) exit 0 ;;',
        '  copy-out)',
        '    while [ "$1" = --socket ]; do shift 2; done',
        '    src=$1; dst=$2',
        '    if [ "$src" = /logs/verifier ]; then',
        '      cp -a "$VERIFIER_ROOT/logs/verifier" "$PWD/io/$dst"',
        '    elif [ "$src" = / ]; then',
        '      mkdir -p "$PWD/io/$dst"',
        '    else',
        '      rel=${src#"$VERIFIER_ROOT"}',
        '      cp -a "$AGENT_ROOT$rel" "$PWD/io/$dst"',
        '    fi',
        '    ;;',
        '  copy-in)',
        '    while [ "$1" = --socket ]; do shift 2; done',
        '    src=$1; dst=$2',
        '    if [ "$dst" = /tests ]; then',
        '      mkdir -p "$VERIFIER_ROOT/tests" && cp -a "$PWD/io/$src/." "$VERIFIER_ROOT/tests/"',
        '    elif [ "$dst" = / ]; then',
        '      exit 0',
        '    else',
        '      mkdir -p "$dst" && cp -a "$PWD/io/$src/." "$dst/"',
        '    fi',
        '    ;;',
        '  exec)',
        '    while [ "$#" -gt 0 ]; do arg=$1; shift; [ "$arg" = -- ] && break; done',
        '    printf "%s\\n" "$*" >>"$EXEC_LOG"',
        '    if [ "$1" = /tests/test.sh ]; then',
        '      exec "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = test ] && [ "$2" = -f ] && [ "$3" = /tests/test.sh ]; then',
        '      test -f "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = test ] && [ "$2" = -x ] && [ "$3" = /tests/test.sh ]; then',
        '      test -x "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = chmod ] && [ "${!#}" = /tests/test.sh ]; then',
        '      chmod +x "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = chmod ] && [ "${!#}" = / ]; then',
        '      exit 0',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [[ "$3" == *"/logs/verifier"* ]]; then',
        '      rm -rf "$VERIFIER_ROOT/logs/verifier" && mkdir -p "$VERIFIER_ROOT/logs/verifier"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [ "${5:-}" = /tests ]; then',
        '      rm -rf "$VERIFIER_ROOT/tests"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [ "${5:-}" = / ]; then',
        '      exit 0',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [[ "${5:-}" == "$VERIFIER_ROOT"* ]]; then',
        '      exec "$@"',
        '    elif [ "$1" = chmod ] && [[ "${!#}" == "$VERIFIER_ROOT"* ]]; then',
        '      exec "$@"',
        '    fi',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )

    const slotScript = Path.join(home, 'slot.sh')
    Fs.writeFileSync(slotScript, script, { mode: 0o755 })
    const result = spawnSync('bash', [slotScript, '_verify', 'sep', '30'], {
      encoding: 'utf8',
      env: { ...process.env, NANOEVAL_HOME: home },
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(Fs.readFileSync(Path.join(dir, 'verifier', 'reward.txt'), 'utf8').trim(), '1')
    const logged = Fs.readFileSync(execLog, 'utf8')
    const rootLines = logged.split('\n').filter((line) => line.endsWith(' sh /'))
    assert.equal(rootLines.length, 1)
    assert.doesNotMatch(rootLines[0]!, /rm -rf/)
  } finally {
    Fs.rmSync(tmp, { force: true, recursive: true })
  }
})

test('separate verifier krun mode preserves baked /tests files and permissions when /tests/test.sh exists in the verifier image', async () => {
  const tmp = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-sep-baked-'))
  try {
    const home = Path.join(tmp, 'home')
    const dir = Path.join(home, 'slots', 'sep')
    const base = Path.join(tmp, 'verifier-disk')
    const agentRoot = Path.join(tmp, 'agent-fs')
    const verifierRoot = Path.join(tmp, 'verifier-fs')
    const execLog = Path.join(tmp, 'exec.log')
    const bakedZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03])
    Fs.mkdirSync(Path.join(home, 'rt', 'krun'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'separate'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'task', 'tests'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'io'), { recursive: true })
    Fs.mkdirSync(Path.join(agentRoot, 'app'), { recursive: true })
    Fs.mkdirSync(Path.join(verifierRoot, 'tests', 'eval', 'node_modules', 'pkg'), {
      recursive: true,
    })
    Fs.writeFileSync(Path.join(agentRoot, 'app', 'filter.py'), 'print("ok")\n')
    Fs.writeFileSync(Path.join(verifierRoot, 'tests', 'html-sanitizer-testbed.zip'), bakedZip)
    Fs.writeFileSync(
      Path.join(verifierRoot, 'tests', 'eval', 'node_modules', 'pkg', 'index.js'),
      'module.exports = 1\n',
    )
    Fs.writeFileSync(
      Path.join(verifierRoot, 'tests', 'test.sh'),
      [
        '#!/bin/sh',
        'set -eu',
        'test -f ' + Sandbox.quote(Path.join(verifierRoot, 'tests', 'html-sanitizer-testbed.zip')),
        'test "$(wc -c < ' +
          Sandbox.quote(Path.join(verifierRoot, 'tests', 'html-sanitizer-testbed.zip')) +
          ')" -eq 8',
        'test -f ' +
          Sandbox.quote(
            Path.join(verifierRoot, 'tests', 'eval', 'node_modules', 'pkg', 'index.js'),
          ),
        'test ! -e ' + Sandbox.quote(Path.join(verifierRoot, 'tests', 'task-only.txt')),
        'test "$(stat -c %a ' + Sandbox.quote(Path.join(verifierRoot, 'tests')) + ')" = 700',
        'test "$(stat -c %a ' +
          Sandbox.quote(Path.join(verifierRoot, 'tests', 'test.sh')) +
          ')" = 700',
        'printf "1\n" > ' +
          Sandbox.quote(Path.join(verifierRoot, 'logs', 'verifier', 'reward.txt')),
        '',
      ].join('\n'),
      { mode: 0o700 },
    )
    Fs.chmodSync(Path.join(verifierRoot, 'tests'), 0o700)
    Fs.writeFileSync(Path.join(dir, 'task', 'tests', 'test.sh'), '#!/bin/sh\nexit 99\n', {
      mode: 0o644,
    })
    Fs.writeFileSync(Path.join(dir, 'task', 'tests', 'task-only.txt'), 'not-baked')
    Fs.writeFileSync(base + '.ext4', '')
    Fs.writeFileSync(base + '.env', '')
    Fs.writeFileSync(base + '.user', '0\n')
    Fs.writeFileSync(base + '.workdir', '/\n')
    Fs.writeFileSync(Path.join(dir, 'backend'), 'krun\n')
    Fs.writeFileSync(Path.join(dir, 'workdir'), '/\n')
    Fs.writeFileSync(Path.join(dir, 'up.args'), 'sep\nkrun\n1\n256\nhost\n')
    Fs.writeFileSync(Path.join(dir, 'separate', 'up'), '1 256 1 ' + base + '\n')
    Fs.writeFileSync(Path.join(dir, 'separate', 'hooks'), '')
    Fs.writeFileSync(
      Path.join(dir, 'separate', 'artifacts'),
      ['main', Path.join(verifierRoot, 'app', 'filter.py')].join('\t') + '\n',
    )

    const fakeKrun = Path.join(home, 'rt', 'krun', 'nanoeval-krun')
    Fs.writeFileSync(
      fakeKrun,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'AGENT_ROOT=' + Sandbox.quote(agentRoot),
        'VERIFIER_ROOT=' + Sandbox.quote(verifierRoot),
        'EXEC_LOG=' + Sandbox.quote(execLog),
        'cmd=$1; shift',
        'case $cmd in',
        '  vm) sleep 30 ;;',
        '  ready) exit 0 ;;',
        '  copy-out)',
        '    while [ "$1" = --socket ]; do shift 2; done',
        '    src=$1; dst=$2',
        '    if [ "$src" = /logs/verifier ]; then',
        '      cp -a "$VERIFIER_ROOT/logs/verifier" "$PWD/io/$dst"',
        '    else',
        '      rel=${src#"$VERIFIER_ROOT"}',
        '      cp -a "$AGENT_ROOT$rel" "$PWD/io/$dst"',
        '    fi',
        '    ;;',
        '  copy-in)',
        '    while [ "$1" = --socket ]; do shift 2; done',
        '    src=$1; dst=$2',
        '    printf "copy-in %s %s\\n" "$src" "$dst" >>"$EXEC_LOG"',
        '    if [ "$dst" = /tests ]; then',
        '      mkdir -p "$VERIFIER_ROOT/tests" && cp -a "$PWD/io/$src/." "$VERIFIER_ROOT/tests/"',
        '    else',
        '      mkdir -p "$(dirname "$dst")" && cp -a "$PWD/io/$src" "$dst"',
        '    fi',
        '    ;;',
        '  exec)',
        '    while [ "$#" -gt 0 ]; do arg=$1; shift; [ "$arg" = -- ] && break; done',
        '    printf "%s\\n" "$*" >>"$EXEC_LOG"',
        '    if [ "$1" = /tests/test.sh ]; then',
        '      exec "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = test ] && [ "$2" = -f ] && [ "$3" = /tests/test.sh ]; then',
        '      test -f "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = test ] && [ "$2" = -x ] && [ "$3" = /tests/test.sh ]; then',
        '      test -x "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = chmod ] && [ "${!#}" = /tests/test.sh ]; then',
        '      chmod +x "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [[ "$3" == *"/logs/verifier"* ]]; then',
        '      rm -rf "$VERIFIER_ROOT/logs/verifier" && mkdir -p "$VERIFIER_ROOT/logs/verifier"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [ "${5:-}" = /tests ]; then',
        '      rm -rf "$VERIFIER_ROOT/tests"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [[ "${5:-}" == "$VERIFIER_ROOT"* ]]; then',
        '      exec "$@"',
        '    elif [ "$1" = chmod ] && [[ "${!#}" == "$VERIFIER_ROOT"* ]]; then',
        '      exec "$@"',
        '    fi',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )

    const slotScript = Path.join(home, 'slot.sh')
    Fs.writeFileSync(slotScript, script, { mode: 0o755 })
    const result = spawnSync('bash', [slotScript, '_verify', 'sep', '30'], {
      encoding: 'utf8',
      env: { ...process.env, NANOEVAL_HOME: home },
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(Fs.readFileSync(Path.join(dir, 'verifier', 'reward.txt'), 'utf8').trim(), '1')
    const logged = Fs.readFileSync(execLog, 'utf8')
    assert.doesNotMatch(logged, /copy-in tests \/tests/)
    assert.doesNotMatch(logged, /rm -rf.*\/tests/)
    assert.doesNotMatch(logged, /chmod \+x \/tests\/test\.sh/)
    assert.deepEqual(
      Fs.readFileSync(Path.join(verifierRoot, 'tests', 'html-sanitizer-testbed.zip')),
      bakedZip,
    )
  } finally {
    Fs.rmSync(tmp, { force: true, recursive: true })
  }
})

test('separate verifier krun mode copies task tests without wiping baked /tests files when /tests/test.sh is absent', async () => {
  const tmp = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-sep-fallback-'))
  try {
    const home = Path.join(tmp, 'home')
    const dir = Path.join(home, 'slots', 'sep')
    const base = Path.join(tmp, 'verifier-disk')
    const verifierRoot = Path.join(tmp, 'verifier-fs')
    const execLog = Path.join(tmp, 'exec.log')
    const bakedZip = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00])
    const taskFixture = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff])
    Fs.mkdirSync(Path.join(home, 'rt', 'krun'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'separate'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'task', 'tests'), { recursive: true })
    Fs.mkdirSync(Path.join(dir, 'io'), { recursive: true })
    Fs.mkdirSync(Path.join(verifierRoot, 'tests'), { recursive: true })
    Fs.writeFileSync(Path.join(verifierRoot, 'tests', 'baked.zip'), bakedZip)
    Fs.writeFileSync(Path.join(dir, 'task', 'tests', 'fixture.bin'), taskFixture)
    Fs.writeFileSync(
      Path.join(dir, 'task', 'tests', 'test.sh'),
      [
        '#!/bin/sh',
        'set -eu',
        'test -f ' + Sandbox.quote(Path.join(verifierRoot, 'tests', 'baked.zip')),
        'test -f ' + Sandbox.quote(Path.join(verifierRoot, 'tests', 'fixture.bin')),
        'printf "1\n" > ' +
          Sandbox.quote(Path.join(verifierRoot, 'logs', 'verifier', 'reward.txt')),
        '',
      ].join('\n'),
      { mode: 0o644 },
    )
    Fs.writeFileSync(base + '.ext4', '')
    Fs.writeFileSync(base + '.env', '')
    Fs.writeFileSync(base + '.user', '0\n')
    Fs.writeFileSync(base + '.workdir', '/\n')
    Fs.writeFileSync(Path.join(dir, 'backend'), 'krun\n')
    Fs.writeFileSync(Path.join(dir, 'workdir'), '/\n')
    Fs.writeFileSync(Path.join(dir, 'up.args'), 'sep\nkrun\n1\n256\nhost\n')
    Fs.writeFileSync(Path.join(dir, 'separate', 'up'), '1 256 1 ' + base + '\n')
    Fs.writeFileSync(Path.join(dir, 'separate', 'hooks'), '')
    Fs.writeFileSync(Path.join(dir, 'separate', 'artifacts'), '')

    const fakeKrun = Path.join(home, 'rt', 'krun', 'nanoeval-krun')
    Fs.writeFileSync(
      fakeKrun,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'VERIFIER_ROOT=' + Sandbox.quote(verifierRoot),
        'EXEC_LOG=' + Sandbox.quote(execLog),
        'cmd=$1; shift',
        'case $cmd in',
        '  vm) sleep 30 ;;',
        '  ready) exit 0 ;;',
        '  copy-out)',
        '    while [ "$1" = --socket ]; do shift 2; done',
        '    src=$1; dst=$2',
        '    if [ "$src" = /logs/verifier ]; then',
        '      cp -a "$VERIFIER_ROOT/logs/verifier" "$PWD/io/$dst"',
        '    fi',
        '    ;;',
        '  copy-in)',
        '    while [ "$1" = --socket ]; do shift 2; done',
        '    src=$1; dst=$2',
        '    printf "copy-in %s %s\\n" "$src" "$dst" >>"$EXEC_LOG"',
        '    if [ "$dst" = /tests ]; then',
        '      mkdir -p "$VERIFIER_ROOT/tests" && cp -a "$PWD/io/$src/." "$VERIFIER_ROOT/tests/"',
        '    fi',
        '    ;;',
        '  exec)',
        '    while [ "$#" -gt 0 ]; do arg=$1; shift; [ "$arg" = -- ] && break; done',
        '    printf "%s\\n" "$*" >>"$EXEC_LOG"',
        '    if [ "$1" = /tests/test.sh ]; then',
        '      exec "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = test ] && [ "$2" = -f ] && [ "$3" = /tests/test.sh ]; then',
        '      test -f "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = test ] && [ "$2" = -x ] && [ "$3" = /tests/test.sh ]; then',
        '      test -x "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = chmod ] && [ "${!#}" = /tests/test.sh ]; then',
        '      chmod +x "$VERIFIER_ROOT/tests/test.sh"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [[ "$3" == *"/logs/verifier"* ]]; then',
        '      rm -rf "$VERIFIER_ROOT/logs/verifier" && mkdir -p "$VERIFIER_ROOT/logs/verifier"',
        '    elif [ "$1" = sh ] && [ "$2" = -c ] && [ "${5:-}" = /tests ]; then',
        '      rm -rf "$VERIFIER_ROOT/tests"',
        '    fi',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )

    const slotScript = Path.join(home, 'slot.sh')
    Fs.writeFileSync(slotScript, script, { mode: 0o755 })
    const result = spawnSync('bash', [slotScript, '_verify', 'sep', '30'], {
      encoding: 'utf8',
      env: { ...process.env, NANOEVAL_HOME: home },
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(Fs.readFileSync(Path.join(dir, 'verifier', 'reward.txt'), 'utf8').trim(), '1')
    const logged = Fs.readFileSync(execLog, 'utf8')
    assert.match(logged, /copy-in tests \/tests/)
    assert.match(logged, /chmod \+x \/tests\/test\.sh/)
    assert.doesNotMatch(logged, /rm -rf.*\/tests/)
    assert.deepEqual(Fs.readFileSync(Path.join(verifierRoot, 'tests', 'baked.zip')), bakedZip)
    assert.deepEqual(Fs.readFileSync(Path.join(verifierRoot, 'tests', 'fixture.bin')), taskFixture)
  } finally {
    Fs.rmSync(tmp, { force: true, recursive: true })
  }
})
