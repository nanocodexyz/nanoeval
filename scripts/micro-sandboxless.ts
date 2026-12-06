import { MemoryFileSystem } from 'nanocode-ts/bash'
import * as Workspace from '../src/Workspace.ts'
import * as WorkspacePython from '../src/WorkspacePython.ts'

export interface DiscriminatorCheck {
  readonly detail: string
  readonly ms: number
  readonly name: string
  readonly passed: boolean
}

export async function runSandboxlessDiscriminators(): Promise<readonly DiscriminatorCheck[]> {
  const checks: DiscriminatorCheck[] = []

  {
    const t0 = Date.now()
    let writeManyCalls = 0
    const base = MemoryFileSystem.create({ maxFileBytes: 8 * 1024 * 1024 })
    const tracked = {
      ...base,
      writeMany: async (
        dirs: readonly string[],
        files: readonly {
          readonly data: Uint8Array
          readonly mtime: number
          readonly path: string
        }[],
      ) => {
        writeManyCalls++
        for (const dir of dirs) {
          try {
            await base.mkdir(dir)
          } catch {}
        }
        const written: string[] = []
        for (const f of files) {
          await base.write(f.path, f.data)
          written.push(f.path)
        }
        return written
      },
    }
    const out = await Workspace.run({
      exec: {
        script: 'cat /app/a.txt /app/sub/b.txt',
        cwd: '/app',
        env: {},
        files: [
          ['/app/a.txt', Buffer.from('alpha\n').toString('base64')],
          ['/app/sub/b.txt', Buffer.from('beta\n').toString('base64')],
        ],
        timeoutMs: 10_000,
      },
      fs: tracked,
    })
    const passed = out.code === 0 && out.stdout === 'alpha\nbeta\n' && writeManyCalls === 0
    checks.push({
      detail: 'exit=' + out.code + ' writeManyCalls=' + writeManyCalls,
      ms: Date.now() - t0,
      name: 'streaming-file-seed',
      passed,
    })
  }

  {
    const t0 = Date.now()
    const out = await Workspace.run({
      exec: {
        script: 'apt-get update; echo "rc=$?"',
        cwd: '/app',
        env: {},
        files: [],
        timeoutMs: 10_000,
      },
      fs: MemoryFileSystem.create({ maxFileBytes: 8 * 1024 * 1024 }),
    })
    const passed =
      out.code === 0 &&
      out.stdout.includes('rc=1') &&
      out.stderr.includes('package installation is disabled')
    checks.push({
      detail: 'exit=' + out.code + ' stdout=' + out.stdout.trim(),
      ms: Date.now() - t0,
      name: 'cargo-flight-dispatch-apt-get-stub',
      passed,
    })
  }

  {
    const t0 = Date.now()
    const fs = MemoryFileSystem.create({ maxFileBytes: 16 * 1024 * 1024 })
    const seeded = Workspace.seed({
      environment: new Uint8Array(),
      task: {
        agent: { timeoutSec: 10 },
        checksum: '',
        description: '',
        id: 'micro',
        env: {},
        environment: {
          env: {},
          files: { bytes: 0, digest: '' },
          kind: 'workspace',
          workdir: '/app',
        },
        name: 'micro',
        network: { allowInternet: false },
        instruction: { bytes: 0, digest: '' },
        resources: { cpus: 1, memoryMb: 128, storageMb: 1024 },
        tests: { bytes: 0, digest: '' },
        verifier: { env: {}, timeoutSec: 10 },
      },
    })
    await Workspace.run({ exec: seeded, fs })
    const out = await Workspace.run({
      exec: {
        cwd: '/app',
        env: {},
        files: [],
        script:
          'command -v bun >/dev/null && command -v node >/dev/null && command -v apt-get >/dev/null && test -x /usr/bin/python3 && test -x /usr/local/bin/pytest',
        timeoutMs: 10_000,
      },
      fs,
    })
    checks.push({
      detail: 'exit=' + out.code + ' seededFiles=' + seeded.files.length,
      ms: Date.now() - t0,
      name: 'bun-node-apt-commands-present',
      passed: out.code === 0,
    })
  }

  {
    const t0 = Date.now()
    const raw = WorkspacePython.rawFiles()
    const sandbox = raw['/usr/local/lib/python3.14/site-packages/rewardkit/sandbox.py'] ?? ''
    const hasCorePatch =
      sandbox.includes('_posix._is_core') &&
      sandbox.includes('/usr/local/lib/python') &&
      sandbox.includes('run_ns.clear()')
    checks.push({
      detail: 'sandboxBytes=' + sandbox.length + ' hasCorePatch=' + hasCorePatch,
      ms: Date.now() - t0,
      name: 'html-js-filter-wasm-core-module-guard',
      passed: hasCorePatch,
    })
  }

  return checks
}

async function main(): Promise<void> {
  const checks = await runSandboxlessDiscriminators()
  const failed = checks.filter((c) => !c.passed)
  console.log(
    JSON.stringify({ checks, failedCount: failed.length, passed: failed.length === 0 }, null, 2),
  )
  if (failed.length > 0) process.exit(1)
}

if (import.meta.url === 'file://' + process.argv[1]) {
  await main()
}
