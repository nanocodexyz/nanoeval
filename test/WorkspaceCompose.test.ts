import assert from 'node:assert/strict'
import test from 'node:test'
import { Bash, MemoryFileSystem, VirtualNet } from 'nanocode-ts/bash'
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
