import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import * as WorkspaceJsDeps from '../cli/WorkspaceJsDeps.ts'
import * as Bytes from '../src/internal/Bytes.ts'

test('parseJsInstall detects npm, pnpm, corepack pnpm, and yarn install commands', () => {
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('npm ci', '/app'), {
    manager: 'npm',
    cwd: '/app',
  })
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('npm install --legacy-peer-deps', '/app'), {
    manager: 'npm',
    cwd: '/app',
  })
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('CI=true npm ci --prefer-offline', '/app'), {
    manager: 'npm',
    cwd: '/app',
    offline: true,
  })
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('npm --prefix web ci', '/app'), {
    manager: 'npm',
    cwd: '/app/web',
  })
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('pnpm install --frozen-lockfile', '/repo'), {
    manager: 'pnpm',
    cwd: '/repo',
  })
  assert.deepEqual(
    WorkspaceJsDeps.parseJsInstall('corepack pnpm install --offline -C packages/app', '/repo'),
    {
      manager: 'pnpm',
      cwd: '/repo/packages/app',
      offline: true,
    },
  )
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('yarn install', '/app'), {
    manager: 'yarn',
    cwd: '/app',
  })
  assert.deepEqual(WorkspaceJsDeps.parseJsInstall('yarn --frozen-lockfile', '/app'), {
    manager: 'yarn',
    cwd: '/app',
  })
  assert.deepEqual(
    WorkspaceJsDeps.parseJsInstall('corepack yarn --frozen-lockfile --offline --cwd sub', '/app'),
    {
      manager: 'yarn',
      cwd: '/app/sub',
      offline: true,
    },
  )
})

test('parseJsInstall ignores global installs, non-install commands, and single-package installs', () => {
  assert.equal(WorkspaceJsDeps.parseJsInstall('npm install -g typescript', '/app'), undefined)
  assert.equal(
    WorkspaceJsDeps.parseJsInstall('npm i --global jest-ctrf-json-reporter', '/app'),
    undefined,
  )
  assert.equal(WorkspaceJsDeps.parseJsInstall('npm install lodash', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('npm run build', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('npm test', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('pnpm test', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('pnpm install -g turbo', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('yarn build', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('yarn --version', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('yarn global add mocha', '/app'), undefined)
  assert.equal(WorkspaceJsDeps.parseJsInstall('echo npm install', '/app'), undefined)
})

test('pruning rules skip native bloat, dev/bundler/browser packages, and keep runtime packages', () => {
  const prunedPkgs = [
    '@esbuild/linux-x64',
    'esbuild',
    '@rollup/rollup-linux-x64-gnu',
    'rollup',
    '@swc/core',
    'playwright',
    'playwright-core',
    'puppeteer',
    'chromium',
    'electron',
    'fsevents',
    'sharp',
    'canvas',
    '@napi-rs/wasm-runtime',
    '@oxc-parser/binding-linux-x64-gnu',
    '@vitest/runner',
    'vitest',
    'jest',
    '@jest/core',
    'jest-cli',
    'jest-runner',
    'jest-worker',
    'jest-haste-map',
    'jest-runtime',
    'babel-jest',
    'ts-jest',
    '@babel/core',
    'eslint',
    '@typescript-eslint/parser',
    'prettier',
    'prettier-plugin-tailwindcss',
    'webpack',
    'turbo',
    'biome',
    '@biomejs/biome',
    'c8',
    '@istanbuljs/schema',
    'nyc',
    'mocha',
  ]
  for (const pkg of prunedPkgs) {
    assert.equal(WorkspaceJsDeps.shouldPrunePackage(pkg), true, 'expected prune: ' + pkg)
    assert.equal(
      WorkspaceJsDeps.shouldPruneNodeModulesPath('node_modules/' + pkg + '/index.js'),
      true,
      'expected prune path: ' + pkg,
    )
  }

  const keptPkgs = [
    'lib0',
    'mdn-data',
    'source-map-js',
    'copy-anything',
    'hotscript',
    'argparse',
    'nearley',
    'react',
    'react-dom',
    'happy-dom',
    '@testing-library/react',
    'tslib',
    'entities',
    'whatwg-mimetype',
    'ws',
    'h3',
    'ufo',
    'destr',
  ]
  for (const pkg of keptPkgs) {
    assert.equal(WorkspaceJsDeps.shouldPrunePackage(pkg), false, 'expected keep: ' + pkg)
    assert.equal(
      WorkspaceJsDeps.shouldPruneNodeModulesPath('node_modules/' + pkg + '/index.js'),
      false,
      'expected keep path: ' + pkg,
    )
  }

  for (const p of [
    'node_modules/ws/binding.node',
    'node_modules/pkg/libfoo.so',
    'node_modules/pkg/libfoo.so.1.2',
    'node_modules/pkg/libfoo.dylib',
    'node_modules/pkg/libfoo.dll',
    'node_modules/pkg/bin/tool.exe',
    'node_modules/lib0/index.js.map',
    'node_modules/lib0/index.d.ts.map',
    'node_modules/lib0/tsconfig.tsbuildinfo',
    'node_modules/lib0/README.md',
    'node_modules/lib0/CHANGELOG.md',
    'node_modules/lib0/HISTORY.md',
    'node_modules/lib0/LICENSE',
    'node_modules/lib0/AUTHORS',
    'node_modules/lib0/.github/workflows/ci.yml',
    'node_modules/lib0/test/foo.js',
    'node_modules/lib0/tests/foo.js',
    'node_modules/lib0/__tests__/foo.js',
    'node_modules/lib0/docs/api.md',
    'node_modules/lib0/examples/demo.js',
    'node_modules/.cache/babel/a.json',
    'node_modules/.pnpm/registry/a.js',
  ]) {
    assert.equal(WorkspaceJsDeps.shouldPruneNodeModulesPath(p), true, 'expected prune file: ' + p)
  }

  assert.equal(WorkspaceJsDeps.shouldPruneNodeModulesPath('node_modules/history/history.js'), false)

  assert.equal(
    WorkspaceJsDeps.shouldPruneNodeModulesPath(
      'node_modules/typescript/lib/typescript.js',
      8 * 1024 * 1024,
    ),
    false,
  )
  assert.equal(
    WorkspaceJsDeps.shouldPruneNodeModulesPath(
      'node_modules/typescript/lib/typescript.js',
      13 * 1024 * 1024,
    ),
    true,
  )
  assert.equal(
    WorkspaceJsDeps.shouldPruneNodeModulesPath('node_modules/typescript/lib/tsserver.js'),
    true,
  )
  assert.equal(
    WorkspaceJsDeps.shouldPruneNodeModulesPath('node_modules/typescript/lib/tsserverlibrary.js'),
    true,
  )
})

test('collectNodeModules resolves symlinks safely and skips circular symlinks and pruned files', async () => {
  const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-jsdeps-walk-'))
  try {
    await Fs.mkdir(Path.join(dir, 'node_modules', 'lib0', 'docs'), { recursive: true })
    await Fs.mkdir(Path.join(dir, 'node_modules', 'esbuild'), { recursive: true })
    await Fs.mkdir(Path.join(dir, 'linked-pkg'), { recursive: true })

    await Fs.writeFile(Path.join(dir, 'node_modules', 'lib0', 'index.js'), 'module.exports = 1\n')
    await Fs.writeFile(Path.join(dir, 'node_modules', 'lib0', 'README.md'), '# readme\n')
    await Fs.writeFile(Path.join(dir, 'node_modules', 'lib0', 'index.js.map'), '{}')
    await Fs.writeFile(Path.join(dir, 'node_modules', 'lib0', 'docs', 'guide.md'), '# doc\n')
    await Fs.writeFile(
      Path.join(dir, 'node_modules', 'esbuild', 'index.js'),
      'module.exports = 2\n',
    )
    await Fs.writeFile(Path.join(dir, 'linked-pkg', 'index.js'), 'module.exports = 3\n')

    await Fs.symlink(Path.join(dir, 'linked-pkg'), Path.join(dir, 'node_modules', 'linked-pkg'))
    await Fs.symlink(Path.join(dir, 'node_modules'), Path.join(dir, 'node_modules', 'lib0', 'loop'))
    await Fs.symlink('/nonexistent-nanoeval-target', Path.join(dir, 'node_modules', 'broken-pkg'))

    const files = await WorkspaceJsDeps.collectNodeModules(dir)
    const paths = files.map((f) => f.path).sort()
    assert.deepEqual(paths, ['node_modules/lib0/index.js', 'node_modules/linked-pkg/index.js'])
  } finally {
    await Fs.rm(dir, { force: true, recursive: true })
  }
})

test('ctrfReporterShims provides loadable jest and mocha CTRF reporter shims', async () => {
  const shims = WorkspaceJsDeps.ctrfReporterShims()
  const paths = shims.map((s) => s.path).sort()
  assert.deepEqual(paths, [
    'fs/opt/ctrf/node_modules/mocha-ctrf-json-reporter/dist/index.js',
    'fs/opt/ctrf/node_modules/mocha-ctrf-json-reporter/package.json',
    'fs/opt/jest-ctrf/node_modules/jest-ctrf-json-reporter/dist/index.js',
    'fs/opt/jest-ctrf/node_modules/jest-ctrf-json-reporter/index.js',
    'fs/opt/jest-ctrf/node_modules/jest-ctrf-json-reporter/package.json',
  ])

  const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-ctrf-'))
  try {
    for (const shim of shims) {
      const rel = shim.path.replace(/^fs\//, '')
      const full = Path.join(dir, rel)
      await Fs.mkdir(Path.dirname(full), { recursive: true })
      await Fs.writeFile(full, shim.data)
    }

    const jestPath = Path.join(dir, 'opt/jest-ctrf/node_modules/jest-ctrf-json-reporter')
    const mochaPath = Path.join(dir, 'opt/ctrf/node_modules/mocha-ctrf-json-reporter/dist/index.js')
    const script =
      'const J = require(' +
      JSON.stringify(jestPath) +
      '); const M = require(' +
      JSON.stringify(mochaPath) +
      '); new J({}, {}); new M({}, {}); console.log(typeof J, typeof M);'
    const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })
    assert.equal(out.trim(), 'function function')
  } finally {
    await Fs.rm(dir, { force: true, recursive: true })
  }
})

test('materializeJsDeps installs workspace manifests, returns fs/-prefixed entries, and caches in tar', async () => {
  const cacheDir = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-jsdeps-cache-'))
  try {
    const fs = MemoryFileSystem.create()
    await fs.mkdir('/app')
    await fs.mkdir('/app/packages')
    await fs.mkdir('/app/packages/tiny-ws')
    await fs.write(
      '/app/package.json',
      Bytes.fromText(
        JSON.stringify({
          name: 'demo-root',
          private: true,
          workspaces: ['packages/*'],
        }),
      ),
    )
    await fs.write(
      '/app/packages/tiny-ws/package.json',
      Bytes.fromText(
        JSON.stringify({
          name: 'tiny-ws',
          version: '1.0.0',
        }),
      ),
    )

    const first = await WorkspaceJsDeps.materializeJsDeps({
      cache: cacheDir,
      cwd: '/app',
      fs,
      manager: 'npm',
    })
    assert.equal(first.cached, false)
    assert.ok(first.files.some((f) => f.path === 'fs/app/node_modules/tiny-ws/package.json'))
    assert.ok(first.totalBytes > 0)

    const second = await WorkspaceJsDeps.materializeJsDeps({
      cache: cacheDir,
      cwd: '/app',
      fs,
      manager: 'npm',
    })
    assert.equal(second.cached, true)
    assert.ok(second.totalBytes >= first.totalBytes)
    assert.deepEqual(second.files.map((f) => f.path).sort(), first.files.map((f) => f.path).sort())
  } finally {
    await Fs.rm(cacheDir, { force: true, recursive: true })
  }
})
