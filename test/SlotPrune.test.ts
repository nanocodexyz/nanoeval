import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'

const slotScript = Path.resolve(import.meta.dirname, '../sandbox/slot.sh')

async function createCachedDisk(disksDir: string, hash: string): Promise<string> {
  const base = Path.join(disksDir, hash)
  await Fs.writeFile(base + '.ext4', 'fake-ext4')
  await Fs.writeFile(base + '.env', '')
  await Fs.writeFile(base + '.user', '0:0')
  await Fs.writeFile(base + '.workdir', '/app')
  return base
}

async function exists(path: string): Promise<boolean> {
  return Fs.access(path).then(
    () => true,
    () => false,
  )
}

test('slot.sh prune keeps unlocked disks referenced by active slots (separate/up, disk, compose/*.disk) and removes unreferenced ones', async () => {
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-slot-prune-'))
  const home = Path.join(root, 'home')
  const cache = Path.join(root, 'cache')
  const disks = Path.join(cache, 'disks')
  const slotDir = Path.join(home, 'slots', 's0')
  await Fs.mkdir(Path.join(slotDir, 'separate'), { recursive: true })
  await Fs.mkdir(Path.join(slotDir, 'compose'), { recursive: true })
  await Fs.mkdir(disks, { recursive: true })

  const verifierHash = 'a'.repeat(64)
  const mainHash = 'b'.repeat(64)
  const composeHash = 'c'.repeat(64)
  const lockedHash = 'd'.repeat(64)
  const unusedHash = 'e'.repeat(64)

  const verifierBase = await createCachedDisk(disks, verifierHash)
  const mainBase = await createCachedDisk(disks, mainHash)
  const composeBase = await createCachedDisk(disks, composeHash)
  const lockedBase = await createCachedDisk(disks, lockedHash)
  const unusedBase = await createCachedDisk(disks, unusedHash)

  await Fs.writeFile(Path.join(slotDir, 'disk'), mainBase + '\n')
  await Fs.writeFile(Path.join(slotDir, 'separate', 'up'), '2 1024 4096 ' + verifierBase + '\n')
  await Fs.writeFile(Path.join(slotDir, 'compose', 'db.disk'), composeBase + '\n')

  const locker = spawn('flock', ['-s', lockedBase + '.use', 'sleep', '30'], { stdio: 'ignore' })
  await new Promise((resolve) => setTimeout(resolve, 150))

  try {
    const env = { ...process.env, NANOEVAL_CACHE: cache, NANOEVAL_HOME: home }
    const dryRun = execFileSync('bash', [slotScript, 'prune', 'dry-run'], { encoding: 'utf8', env })
    assert.ok(dryRun.includes('used disk ' + verifierBase + '.ext4'), dryRun)
    assert.ok(dryRun.includes('used disk ' + mainBase + '.ext4'), dryRun)
    assert.ok(dryRun.includes('used disk ' + composeBase + '.ext4'), dryRun)
    assert.ok(dryRun.includes('used disk ' + lockedBase + '.ext4'), dryRun)
    assert.ok(dryRun.includes('unused disk ' + unusedBase + '.ext4'), dryRun)

    const removed = execFileSync('bash', [slotScript, 'prune'], { encoding: 'utf8', env })
    assert.ok(removed.includes('kept disk ' + verifierBase + '.ext4'), removed)
    assert.ok(removed.includes('kept disk ' + mainBase + '.ext4'), removed)
    assert.ok(removed.includes('kept disk ' + composeBase + '.ext4'), removed)
    assert.ok(removed.includes('kept disk ' + lockedBase + '.ext4'), removed)
    assert.ok(removed.includes('removed disk ' + unusedBase + '.ext4'), removed)

    assert.equal(await exists(verifierBase + '.ext4'), true)
    assert.equal(await exists(mainBase + '.ext4'), true)
    assert.equal(await exists(composeBase + '.ext4'), true)
    assert.equal(await exists(lockedBase + '.ext4'), true)
    assert.equal(await exists(unusedBase + '.ext4'), false)

    execFileSync('bash', [slotScript, 'drop', verifierBase], { encoding: 'utf8', env })
    assert.equal(await exists(verifierBase + '.ext4'), true)

    await Fs.rm(slotDir, { force: true, recursive: true })
    const afterCleanup = execFileSync('bash', [slotScript, 'prune'], { encoding: 'utf8', env })
    assert.ok(afterCleanup.includes('removed disk ' + verifierBase + '.ext4'), afterCleanup)
    assert.equal(await exists(verifierBase + '.ext4'), false)
  } finally {
    locker.kill('SIGKILL')
    await Fs.rm(root, { force: true, recursive: true })
  }
})


test('slot.sh prune, drop, and down guard sibling runner homes sharing a cache and release unreferenced separate verifier disks', async () => {
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-slot-sibling-'))
  const homes = Path.join(root, 'homes')
  const homeA = Path.join(homes, 'runner-a')
  const homeB = Path.join(homes, 'runner-b')
  const cache = Path.join(root, 'cache')
  const disks = Path.join(cache, 'disks')
  const slotA = Path.join(homeA, 'slots', 's0')
  const slotB = Path.join(homeB, 'slots', 's0')
  await Fs.mkdir(Path.join(slotA, 'separate'), { recursive: true })
  await Fs.mkdir(Path.join(slotB, 'separate'), { recursive: true })
  await Fs.mkdir(disks, { recursive: true })

  const sharedAgent = await createCachedDisk(disks, '1'.repeat(64))
  const sharedVerifier = await createCachedDisk(disks, '2'.repeat(64))
  const uniqueVerifier = await createCachedDisk(disks, '3'.repeat(64))

  await Fs.writeFile(Path.join(slotA, 'disk'), sharedAgent + '\n')
  await Fs.writeFile(Path.join(slotA, 'separate', 'up'), '2 1024 4096 ' + uniqueVerifier + '\n')
  await Fs.writeFile(Path.join(slotB, 'disk'), sharedAgent + '\n')
  await Fs.writeFile(Path.join(slotB, 'separate', 'up'), '2 1024 4096 ' + sharedVerifier + '\n')

  try {
    const envA = { ...process.env, NANOEVAL_CACHE: cache, NANOEVAL_HOME: homeA }
    const envB = { ...process.env, NANOEVAL_CACHE: cache, NANOEVAL_HOME: homeB }

    const pruned = execFileSync('bash', [slotScript, 'prune'], { encoding: 'utf8', env: envA })
    assert.ok(pruned.includes('kept disk ' + sharedVerifier + '.ext4'), pruned)
    assert.equal(await exists(sharedVerifier + '.ext4'), true)

    execFileSync('bash', [slotScript, 'drop', sharedVerifier], { encoding: 'utf8', env: envA })
    assert.equal(await exists(sharedVerifier + '.ext4'), true)

    execFileSync('bash', [slotScript, 'down', 's0', 'remove'], { encoding: 'utf8', env: envA })
    assert.equal(await exists(sharedAgent + '.ext4'), true)
    assert.equal(await exists(uniqueVerifier + '.ext4'), false)

    execFileSync('bash', [slotScript, 'down', 's0', 'remove'], { encoding: 'utf8', env: envB })
    assert.equal(await exists(sharedAgent + '.ext4'), false)
    assert.equal(await exists(sharedVerifier + '.ext4'), false)
  } finally {
    await Fs.rm(root, { force: true, recursive: true })
  }
})
