import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { test } from 'node:test'

const script = Path.resolve(import.meta.dirname, '../sandbox/slot.sh')

test('a slot adds the CA bundle of its machine once to each system bundle of its image', () => {
  const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanoeval-trust-'))
  const at = (path: string) => Path.join(root, path)
  for (const directory of ['etc/ssl/certs', 'etc/pki/tls/certs', 'opt/nanoeval'])
    Fs.mkdirSync(at(directory), { recursive: true })
  Fs.writeFileSync(at('etc/ssl/certs/ca-certificates.crt'), 'debian')
  Fs.symlinkSync(at('etc/ssl/certs/ca-certificates.crt'), at('etc/ssl/cert.pem'))
  Fs.writeFileSync(at('etc/pki/tls/certs/ca-bundle.crt'), 'fedora\n')
  Fs.writeFileSync(at('opt/nanoeval/ca.pem'), 'machine\n')
  const trusted = execFileSync('bash', [
    '-c',
    'eval "$(sed -n "/^trusted=/p" "$1")" && printf %s "$trusted"',
    'bash',
    script,
  ]).toString()
  const rooted = trusted.replaceAll('/etc/', at('etc') + '/').replaceAll('/opt/', at('opt') + '/')
  execFileSync('sh', ['-c', rooted, 'sh'])
  assert.equal(
    Fs.readFileSync(at('etc/ssl/certs/ca-certificates.crt'), 'utf8'),
    'debian\nmachine\n',
  )
  assert.equal(Fs.readFileSync(at('etc/pki/tls/certs/ca-bundle.crt'), 'utf8'), 'fedora\nmachine\n')
  assert.ok(Fs.lstatSync(at('etc/ssl/cert.pem')).isSymbolicLink())
  Fs.rmSync(at('etc/pki'), { recursive: true })
  Fs.rmSync(at('etc/ssl/cert.pem'))
  execFileSync('sh', ['-c', rooted, 'sh'])
  assert.equal(
    Fs.readFileSync(at('etc/ssl/certs/ca-certificates.crt'), 'utf8'),
    'debian\nmachine\nmachine\n',
  )
  Fs.rmSync(root, { recursive: true })
})
