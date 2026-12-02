import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import * as Bootstrap from '../src/Bootstrap.ts'

test('one command of a sandbox writes the configuration of its runner and starts the runner', async () => {
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-bootstrap-'))
  try {
    const digest = 'a'.repeat(64)
    const home = Path.join(root, 'home')
    const runtime = Path.join(home, 'cache', 'runtime', digest)
    const bin = Path.join(root, 'bin')
    await Fs.mkdir(runtime, { recursive: true })
    await Fs.mkdir(bin)
    await Fs.writeFile(Path.join(bin, 'sudo'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 })
    await Fs.writeFile(
      Path.join(runtime, Bootstrap.files.runner),
      "import * as Fs from 'node:fs'\n" +
        'const file = process.argv.at(-1)\n' +
        "Fs.writeFileSync(file + '.seen', JSON.stringify({ argv: process.argv.slice(2), config: Fs.readFileSync(file, 'utf8') }))\n",
    )
    const config = JSON.stringify({ run: 'run', token: "it's $HOME `id` \\ $(id)" })
    await promisify(execFile)(
      'bash',
      [
        '-c',
        Bootstrap.script({
          config,
          home,
          run: 'run',
          runtime: { bytes: 1, digest },
          token: 'secret',
          url: 'http://127.0.0.1:9',
        }),
      ],
      {
        env: {
          ...process.env,
          PATH: bin + ':' + Path.dirname(process.execPath) + ':' + process.env['PATH'],
        },
      },
    )
    const file = Path.join(home, Bootstrap.files.config)
    assert.equal(await Fs.readFile(file, 'utf8'), config + '\n')
    assert.equal((await Fs.stat(file)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await Fs.readFile(file + '.seen', 'utf8')), {
      argv: ['runner', '--detach', '--config', file],
      config: config + '\n',
    })
    assert.deepEqual(
      (await Fs.readFile(Path.join(home, Bootstrap.files.marks), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => line.split(' ')[0]),
      ['bootstrap.start', 'bootstrap.node', 'bootstrap.runtime'],
    )
  } finally {
    await Fs.rm(root, { force: true, recursive: true })
  }
})

test('Bootstrap.reachable verifies /health and classifies 403, 530, redirects and invalid bodies', async () => {
  let status = 200
  let headers: Record<string, string> = { 'content-type': 'application/json' }
  let body = JSON.stringify({ ok: true })
  const server = Http.createServer((request, response) => {
    assert.equal(request.url, '/health')
    response.writeHead(status, headers)
    response.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  try {
    await Bootstrap.reachable(base + '/v1/runs/abc', { timeoutMs: 2000 })

    status = 403
    headers = { 'content-type': 'text/plain' }
    body = 'Access denied'
    await assert.rejects(
      Bootstrap.reachable(base, { timeoutMs: 2000 }),
      (error: Bootstrap.UnreachableError) =>
        error instanceof Bootstrap.UnreachableError &&
        error.status === 403 &&
        /access-gated/.test(error.message),
    )

    status = 530
    body = 'Origin DNS error'
    await assert.rejects(
      Bootstrap.reachable(base, { timeoutMs: 2000 }),
      (error: Bootstrap.UnreachableError) =>
        error instanceof Bootstrap.UnreachableError &&
        error.status === 530 &&
        /tunnel or origin/.test(error.message),
    )

    status = 302
    headers = { location: 'https://login.example.com' }
    body = ''
    await assert.rejects(
      Bootstrap.reachable(base, { timeoutMs: 2000 }),
      (error: Bootstrap.UnreachableError) =>
        error instanceof Bootstrap.UnreachableError &&
        error.status === 302 &&
        /redirected/.test(error.message),
    )

    status = 200
    headers = { 'content-type': 'text/html' }
    body = '<html>sign in</html>'
    await assert.rejects(
      Bootstrap.reachable(base, { timeoutMs: 2000 }),
      (error: Bootstrap.UnreachableError) =>
        error instanceof Bootstrap.UnreachableError &&
        error.status === 200 &&
        /did not answer/.test(error.message),
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await assert.rejects(
    Bootstrap.reachable(base, { timeoutMs: 2000 }),
    (error: Bootstrap.UnreachableError) =>
      error instanceof Bootstrap.UnreachableError && error.status === undefined,
  )
})
