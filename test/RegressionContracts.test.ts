import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as Proxy from '../src/Proxy.ts'

const slotScript = Path.resolve(import.meta.dirname, '../sandbox/slot.sh')
const verifyScript = Path.resolve(import.meta.dirname, '../scripts/verify-deploy.sh')

const encode = (value: unknown): ArrayBuffer =>
  new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer

const decode = (buffer: ArrayBuffer): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(buffer)) as Record<string, unknown>

function runScript(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', reject)
    child.once('exit', (code) => resolve({ status: code ?? 1, stderr, stdout }))
  })
}

test('separate verifier in slot.sh preserves baked /tests without rm -rf /tests', async () => {
  const source = await Fs.readFile(slotScript, 'utf8')
  const start = source.indexOf('separate() {')
  const end = source.indexOf('cmd_verify()', start)
  assert.ok(start > 0 && end > start)
  const body = source.slice(start, end)
  assert.ok(body.includes('test -f /tests/test.sh'))
  assert.ok(!body.includes('guest_copy "$dir" tests'))
  assert.ok(!body.includes('rm -rf /tests'))
  assert.ok(body.includes('test -x /tests/test.sh'))
  assert.ok(body.includes('chmod +x /tests/test.sh'))
})

test('Claude 2.1.337 Agent SDK identity preserves cch checksum byte-for-byte while legacy payloads inject plan identity after billing header', () => {
  const sdkPayload = {
    messages: [{ content: 'hi', role: 'user' }],
    model: 'claude-opus-5-5',
    system: [
      {
        text: 'x-anthropic-billing-header: cc_version=2.1.337.9cd3ce1; cc_entrypoint=cli; cch=1234abcd;',
        type: 'text',
      },
      { cache_control: { type: 'ephemeral' }, text: Proxy.claudeAgentSdkIdentity, type: 'text' },
      { text: 'Task instructions', type: 'text' },
    ],
  }
  const rawSdk = encode(sdkPayload)
  const outSdk = Proxy.planBody({ body: rawSdk, path: 'v1/messages', provider: 'claude' })
  assert.strictEqual(outSdk, rawSdk)

  const legacyPayload = {
    messages: [{ content: 'hi', role: 'user' }],
    model: 'claude-opus-5-5',
    system: [
      { text: 'x-anthropic-billing-header: cc_version=2.1.0; cch=abc;', type: 'text' },
      { text: 'Legacy body', type: 'text' },
    ],
  }
  const outLegacy = decode(
    Proxy.planBody({ body: encode(legacyPayload), path: 'v1/messages', provider: 'claude' }),
  )
  const system = outLegacy['system'] as Array<{ text: string }>
  assert.equal(system.length, 3)
  assert.ok(system[0]!.text.startsWith('x-anthropic-billing-header:'))
  assert.equal(system[1]!.text, Proxy.claudePlanIdentity)
})

test('verify-deploy.sh passes when version, OAuth TTL (>30m), and tail are clean, and fails on expired TTL, exceededMemory, or 5xx', async () => {
  const root = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'nanoeval-verify-deploy-'))
  const fakeWrangler = Path.join(root, 'wrangler')
  await Fs.writeFile(
    fakeWrangler,
    '#!/usr/bin/env bash\nif [ -n "${FAKE_TAIL_LINE:-}" ]; then printf "%s\\n" "$FAKE_TAIL_LINE"; fi\nexit 0\n',
    { mode: 0o755 },
  )

  const versionPayload: Record<string, unknown> = { commit: 'abc1234', protocol: 1 }
  let plansPayload: Record<string, unknown> = {
    claude: {
      account_id: 'acct-1',
      expires_at: Date.now() + 90 * 60 * 1000,
      state: 'authenticated',
    },
  }

  const server = Http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-token') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/v1/version') res.end(JSON.stringify(versionPayload))
    else if (req.url === '/v1/plans') res.end(JSON.stringify(plansPayload))
    else res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NANOEVAL_TOKEN: 'test-token',
    NANOEVAL_URL: 'http://127.0.0.1:' + port,
    VERIFY_TAIL_SECONDS: '2',
    WRANGLER_BIN: fakeWrangler,
  }

  try {
    const pass = await runScript([verifyScript, 'abc1234'], baseEnv)
    assert.equal(pass.status, 0, pass.stderr + pass.stdout)
    assert.ok(pass.stdout.includes('verify-deploy: PASS'))

    const badSha = await runScript([verifyScript, 'deadbee'], baseEnv)
    assert.notEqual(badSha.status, 0)

    plansPayload = {
      claude: {
        account_id: 'acct-1',
        expires_at: Date.now() + 10 * 60 * 1000,
        state: 'authenticated',
      },
    }
    const lowTtl = await runScript([verifyScript, 'abc1234'], baseEnv)
    assert.notEqual(lowTtl.status, 0)
    assert.ok(lowTtl.stderr.includes('OAuth TTL'))

    plansPayload = {
      claude: {
        account_id: 'acct-1',
        expires_at: Date.now() + 90 * 60 * 1000,
        state: 'authenticated',
      },
    }
    const oom = await runScript([verifyScript, 'abc1234'], {
      ...baseEnv,
      FAKE_TAIL_LINE: JSON.stringify({
        event: { request: { url: 'https://nanoeval.example/v1/runs' } },
        outcome: 'exceededMemory',
      }),
    })
    assert.notEqual(oom.status, 0)
    assert.ok(oom.stderr.includes('exceededMemory'))

    const fiveXx = await runScript([verifyScript, 'abc1234'], {
      ...baseEnv,
      FAKE_TAIL_LINE: JSON.stringify({
        event: {
          request: { url: 'https://nanoeval.example/v1/runs' },
          response: { status: 503 },
        },
        outcome: 'ok',
      }),
    })
    assert.notEqual(fiveXx.status, 0)
    assert.ok(fiveXx.stderr.includes('worker 503'))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await Fs.rm(root, { force: true, recursive: true })
  }
})
