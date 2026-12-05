import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Compose from '../src/Compose.ts'
import * as Eval from '../src/Eval.ts'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Task from '../src/Task.ts'

const pinned = (name: string) => name + '@sha256:' + 'a'.repeat(64)

const file = (services: string) => 'services:\n' + services

const sample = file(
  [
    '  main:',
    '    network_mode: "service:api"',
    '    cap_add: [SYS_PTRACE]',
    '    environment:',
    '      API_URL: http://api:5000',
    '    depends_on:',
    '      api:',
    '        condition: service_healthy',
    '      seed:',
    '        condition: service_completed_successfully',
    '  api:',
    '    image: ' + pinned('suite/api'),
    '    command: ["redis-server", "--save", ""]',
    '    expose: ["5000"]',
    '    environment:',
    '      - TOKEN=a$$b',
    '    healthcheck:',
    '      test: ["CMD-SHELL", "for p in 5000; do nc -z 127.0.0.1 $$p && exit 0; done; exit 1"]',
    '      interval: 2s',
    '      timeout: 1m30s',
    '      retries: 30',
    '      start_period: 500ms',
    '  seed:',
    '    image: ' + pinned('suite/seed'),
    '    depends_on: [api]',
    '    user: "1000"',
    '    working_dir: /work',
    '',
  ].join('\n'),
)

test('a Compose file becomes its services, their checks and the order they start in', () => {
  const loaded = Compose.load(sample, 'environment/docker-compose.yaml')
  assert.deepEqual(loaded.env, { API_URL: 'http://api:5000' })
  assert.deepEqual(loaded.main, {
    capabilities: ['SYS_PTRACE'],
    needs: { api: 'healthy', seed: 'completed' },
    networkService: 'api',
  })
  assert.deepEqual(loaded.services, [
    {
      check: {
        intervalSec: 2,
        retries: 30,
        startSec: 0.5,
        test: ['/bin/sh', '-c', 'for p in 5000; do nc -z 127.0.0.1 $p && exit 0; done; exit 1'],
        timeoutSec: 90,
      },
      command: ['redis-server', '--save', ''],
      env: { TOKEN: 'a$b' },
      image: pinned('suite/api'),
      name: 'api',
      needs: {},
    },
    {
      env: {},
      image: pinned('suite/seed'),
      name: 'seed',
      needs: { api: 'started' },
      user: '1000',
      workdir: '/work',
    },
  ])
  assert.deepEqual(Compose.order(loaded), ['api', 'seed', 'main'])
})

test('a Compose file with anything nanoeval does not run is refused with the service and the key', () => {
  const image = '    image: ' + pinned('suite/api') + '\n'
  const refused: [services: string, name: string, said: RegExp][] = [
    [
      '  api:\n    image: suite/api:1\n',
      'Compose.UnsupportedError',
      /api: image suite\/api:1 is not pinned/,
    ],
    [
      '  api:\n    build: ./api\n',
      'Compose.UnsupportedError',
      /api: the key build is not supported/,
    ],
    [
      '  api:\n' + image + '    volumes: [x:/x]\n',
      'Compose.UnsupportedError',
      /api: the key volumes/,
    ],
    [
      '  api:\n' + image + '    environment: [TOKEN]\n',
      'Compose.UnsupportedError',
      /from the host/,
    ],
    [
      '  api:\n' + image + '    environment:\n      A: $HOME\n',
      'Compose.UnsupportedError',
      /interpolates/,
    ],
    [
      '  api:\n' + image + '    command: serve now\n',
      'Compose.UnsupportedError',
      /a list of arguments/,
    ],
    [
      '  main:\n    cap_add: [NET_ADMIN]\n  api:\n' + image,
      'Compose.UnsupportedError',
      /only SYS_PTRACE/,
    ],
    [
      '  main:\n    depends_on:\n      api:\n        condition: service_healthy\n  api:\n' + image,
      'Compose.InvalidError',
      /api has no healthcheck/,
    ],
    [
      '  api:\n' + image + '    depends_on: [db]\n  db:\n' + image + '    depends_on: [api]\n',
      'Compose.InvalidError',
      /cycle/,
    ],
    [
      '  api:\n' + image + '    depends_on: [cache]\n',
      'Compose.InvalidError',
      /cache, which is not declared/,
    ],
    ['  main: {}\n', 'Compose.InvalidError', /no service beside main/],
  ]
  for (const [services, name, said] of refused)
    assert.throws(() => Compose.load(file(services), 'docker-compose.yaml'), {
      message: said,
      name,
    })
  assert.throws(() => Compose.load('services: [\n', 'docker-compose.yaml'), {
    name: 'Compose.InvalidError',
  })
  assert.throws(() => Compose.load('version: "3"\nservices: {}\n', 'docker-compose.yaml'), {
    message: /the key version is not supported/,
  })
})

test('a Compose duration is a sum of Go units', () => {
  assert.equal(Compose.duration('1m30s', 'interval'), 90)
  assert.equal(Compose.duration('1h2m3s4ms', 'interval'), 3723.004)
  assert.equal(Compose.duration(5, 'interval'), 5)
  assert.throws(() => Compose.duration('5', 'interval'), { name: 'Compose.InvalidError' })
  assert.throws(() => Compose.duration('2 s', 'interval'), { name: 'Compose.InvalidError' })
})

const composed = (compose: string) => {
  const toml = [
    'schema_version = "1.2"',
    'artifacts = [{ source = "/shared/out.json", service = "api" }, { source = "/app/log", service = "main" }]',
    '[task]',
    'name = "suite/composed"',
    '[agent]',
    'timeout_sec = 60.0',
    '[verifier]',
    'timeout_sec = 30.0',
    'environment_mode = "separate"',
    '[[verifier.collect]]',
    'service = "api"',
    'command = "dump"',
    '[verifier.environment]',
    'docker_image = "suite/tests:1"',
    '[environment]',
    'cpus = 1',
    'memory_mb = 256',
    'storage_mb = 128',
    'docker_image = "' + pinned('suite/main') + '"',
    '[environment.env]',
    'LEVEL = "2"',
    '',
  ].join('\n')
  return {
    files: Object.fromEntries(
      Object.entries({
        'environment/docker-compose.yaml': compose,
        'instruction.md': 'Do the thing.\n',
        'task.toml': toml,
        'tests/Dockerfile': 'FROM alpine:3.21\n',
        'tests/test.sh': 'echo 1 > /logs/verifier/reward.txt\n',
      }).map(([path, text]) => [path, Bytes.fromText(text)]),
    ),
  }
}

test('a task with a Compose file keeps its services, collects from them and gives main its environment', async () => {
  const task = await Task.load(composed(sample))
  assert.deepEqual(task.compose?.main.needs, { api: 'healthy', seed: 'completed' })
  assert.deepEqual(
    task.compose?.services.map((service) => service.name),
    ['api', 'seed'],
  )
  assert.deepEqual(task.environment.env, { API_URL: 'http://api:5000', LEVEL: '2' })
  assert.deepEqual(task.verifier.separate?.artifacts, [
    { exclude: [], source: '/logs/artifacts' },
    { exclude: [], service: 'api', source: '/shared/out.json' },
    { exclude: [], source: '/app/log' },
  ])
  assert.deepEqual(task.verifier.separate?.collect, [
    { command: 'dump', service: 'api', timeoutSec: Task.collectTimeoutSec },
  ])
  const other = file('  other:\n    image: ' + pinned('suite/other') + '\n')
  await assert.rejects(Task.load(composed(other)), {
    message: /artifact of the service api names no service of the Compose file/,
    name: 'Task.InvalidError',
  })
  const named = file(
    '  main:\n    image: ' +
      pinned('suite/else') +
      '\n  api:\n    image: ' +
      pinned('suite/api') +
      '\n',
  )
  await assert.rejects(Task.load(composed(named)), {
    message: /names the image/,
    name: 'Task.UnsupportedError',
  })
})

test('a row with Compose services keeps them through its parse, and refuses a graph that does not hold', () => {
  const disk = (digest: string): Eval.Disk => ({
    disk: { bytes: 1, digest },
    format: 'nkrdisk1',
    kind: 'disk',
    meta: {
      architecture: 'amd64',
      cmd: ['serve'],
      digest: 'sha256:' + digest,
      entrypoint: [],
      env: ['PATH=/bin'],
      user: '',
      workdir: '/',
    },
    source: 'suite/x',
  })
  const row = {
    agent: { timeoutSec: 60 },
    checksum: 'sha256:' + 'c'.repeat(64),
    compose: {
      main: { capabilities: ['SYS_PTRACE'], needs: { api: 'healthy' } },
      services: [
        {
          check: { intervalSec: 1, retries: 3, startSec: 0, test: ['true'], timeoutSec: 1 },
          env: { A: '1' },
          image: disk('b'.repeat(64)),
          name: 'api',
          needs: {},
        },
      ],
    },
    description: '',
    env: {},
    environment: disk('d'.repeat(64)),
    id: 'composed',
    instruction: { bytes: 1, digest: 'e'.repeat(64) },
    name: 'suite/composed',
    network: { allowInternet: true },
    resources: { cpus: 1, memoryMb: 256, storageMb: 128 },
    tests: { bytes: 1, digest: 'f'.repeat(64) },
    verifier: { env: {}, timeoutSec: 30 },
  }
  const parsed = Eval.parse(JSON.parse(JSON.stringify(row)))
  assert.deepEqual(parsed.compose, row.compose)
  const broken = structuredClone(row) as unknown as { compose: { services: { needs: object }[] } }
  broken.compose.services[0]!.needs = { main: 'started' }
  assert.throws(() => Eval.parse(broken), { message: /cycle/, name: 'Eval.InvalidError' })
  const unchecked = structuredClone(row) as unknown as {
    compose: { services: { check?: object }[] }
  }
  delete unchecked.compose.services[0]!.check
  assert.throws(() => Eval.parse(unchecked), { message: /no healthcheck/ })
})
