import assert from 'node:assert/strict'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import test from 'node:test'
import { Bash, MemoryFileSystem, VirtualNet } from 'nanocode-ts/bash'
import * as Import from '../cli/Import.ts'
import * as Store from '../sandbox/Store.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as WorkspaceCompose from '../src/WorkspaceCompose.ts'

test('WorkspaceCompose analyzes pure-Python HTTP sidecar and serves via VirtualNet', async () => {
  const composeYaml = [
    'services:',
    '  main:',
    '    build: .',
    '  event-feed:',
    '    build:',
    '      context: .',
    '      dockerfile: event_feed/Dockerfile',
    '    expose:',
    '      - "8080"',
  ].join('\n')

  const serverPy = [
    'import json',
    'from http.server import BaseHTTPRequestHandler',
    'class Handler(BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    '        body = json.dumps({"ok": True, "path": self.path}).encode()',
    '        self.send_response(200)',
    '        self.send_header("Content-Type", "application/json")',
    '        self.end_headers()',
    '        self.wfile.write(body)',
  ].join('\n')

  const files: Record<string, Uint8Array> = {
    'environment/event_feed/Dockerfile': Bytes.fromText(
      'FROM python:3.13-slim\nCOPY event_feed/server.py /srv/app/server.py\nEXPOSE 8080\n',
    ),
    'environment/event_feed/server.py': Bytes.fromText(serverPy),
  }

  const plan = WorkspaceCompose.analyze({ composeYaml, files })
  assert.equal(plan.ok, true)
  if (!plan.ok) return
  assert.equal(plan.sidecars.length, 1)
  assert.equal(plan.sidecars[0]!.name, 'event-feed')
  assert.equal(plan.sidecars[0]!.port, 8080)
  assert.equal(plan.sidecars[0]!.mode, 'base_http')

  const fs = MemoryFileSystem.create()
  for (const m of plan.mounts) {
    const dir = m.to.slice(0, m.to.lastIndexOf('/')) || '/'
    const parts = dir.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      await fs.mkdir(cur).catch(() => {})
    }
    await fs.write(m.to, files[m.from]!)
  }

  const vnet = VirtualNet.create()
  WorkspaceCompose.attach({
    createPythonHttpHandler: VirtualNet.createPythonHttpHandler,
    fs,
    plan,
    virtualNet: vnet,
  })

  const bash = await Bash.create({ fs, virtualNet: vnet })
  const res = await bash.exec('curl -s http://event-feed:8080/health')
  assert.equal(res.exitCode, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), { ok: true, path: '/health' })
})

test('WorkspaceCompose rejects external daemon Compose stacks (postgres, kafka, vnc, ptrace)', () => {
  for (const bad of [
    'services:\n  main:\n    build: .\n  db:\n    image: postgres:16\n',
    'services:\n  main:\n    build: .\n  broker:\n    image: apache/kafka:4.3.1\n',
    'services:\n  main:\n    build: .\n    cap_add:\n      - SYS_PTRACE\n  load:\n    build: ./load\n',
  ]) {
    const plan = WorkspaceCompose.analyze({ composeYaml: bad, files: {} })
    assert.equal(plan.ok, false)
  }
})

test('WorkspaceCompose normalizes absolute COPY paths and Import accepts Compose sidecars in workspace and hybrid modes', async () => {
  const composeYaml = [
    'services:',
    '  main:',
    '    image: harborframework/terminal-bench:compose-demo-environment@sha256:' + 'a'.repeat(64),
    '  api:',
    '    image: harborframework/terminal-bench:compose-demo-sidecar-api@sha256:' + 'b'.repeat(64),
    '    expose:',
    '      - "8080"',
  ].join('\n')

  const files: Record<string, Uint8Array> = {
    'environment/Dockerfile': Bytes.fromText('FROM python:3.12-slim\nWORKDIR /app\n'),
    'environment/api/Dockerfile': Bytes.fromText(
      'FROM python:3.12-slim\nCOPY pyproject.toml /tmp/deps/\nCOPY server.py /srv/app/server.py\nEXPOSE 8080\n',
    ),
    'environment/api/pyproject.toml': Bytes.fromText('[project]\nname = "api"\n'),
    'environment/api/server.py': Bytes.fromText(
      'from http.server import BaseHTTPRequestHandler\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.end_headers()\n',
    ),
    'environment/docker-compose.yaml': Bytes.fromText(composeYaml),
    'instruction.md': Bytes.fromText('Test compose\n'),
    'task.toml': Bytes.fromText(
      [
        'schema_version = "1.1"',
        '[task]',
        'name = "compose-demo"',
        '[agent]',
        'timeout_sec = 60',
        '[verifier]',
        'timeout_sec = 60',
        '[environment]',
        'cpus = 1',
        'docker_image = "harborframework/terminal-bench:compose-demo-environment@sha256:' +
          'a'.repeat(64) +
          '"',
        'memory_mb = 512',
        'storage_mb = 1024',
      ].join('\n') + '\n',
    ),
    'tests/test.sh': Bytes.fromText('#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n'),
  }

  const plan = WorkspaceCompose.analyze({ composeYaml, files })
  assert.equal(plan.ok, true)
  if (!plan.ok) return
  for (const m of plan.mounts) {
    assert.ok(!m.to.includes('//'), 'mount path must not contain //: ' + m.to)
  }
  assert.ok(plan.mounts.some((m) => m.to === '/opt/compose/api/tmp/deps/pyproject.toml'))

  const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ws-compose-import-'))
  try {
    const converter = {
      convert: () => Promise.reject(new Error('unexpected disk conversion')),
      format: 'none',
      name: 'none',
      pack: () => Promise.reject(new Error('unexpected disk pack')),
      unpack: () => Promise.reject(new Error('unexpected disk unpack')),
    }
    for (const format of ['workspace', 'hybrid'] as const) {
      const store = Store.directory(Path.join(scratch, 'store-' + format))
      const imported = await Import.cases(
        (async function* () {
          yield { files, id: 'compose-demo' }
        })(),
        { cache: Path.join(scratch, 'cache'), converter, format, store },
      )
      assert.equal(imported.tasks.length, 1)
      assert.equal(imported.tasks[0]!.environment.kind, 'workspace')
    }
  } finally {
    Fs.rmSync(scratch, { recursive: true, force: true })
  }
})
