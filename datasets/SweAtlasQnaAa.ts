import { parquetReadObjects } from 'hyparquet'
import * as Toml from 'smol-toml'
import * as Bytes from '../src/internal/Bytes.ts'
import * as Dataset from './Dataset.ts'
import * as Source from './Source.ts'

export const pin = {
  config: {
    file: 'rubric_evaluation_config.yaml',
    sha256: '64aede9dccf2d60d9ecc50ae0bdfc8452028c2cdfd1e049bcfcf162569b85c91',
  },
  file: 'data/test-00000-of-00001.parquet',
  images: {
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_Automattic_wp-calypso_1.0':
      'sha256:b2fb707a7ce2f6f6c1f500d1ec7ed3f5143f72fb0bbc8fe3bf1ab6691400c105',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_drakkan_sftpgo_1.0':
      'sha256:5fa413d50551bf9e124c694e9ba58b57c17660fdfcd0098ce8ef72db5e15bd56',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_foxcpp_maddy_1.0':
      'sha256:2d57e4098ca411716033d5f09e03a58d0458483e5462316ab89e550f09fc9012',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_grafana_grafana_1.0':
      'sha256:434419942069ccf1dcb515557ff5321de5c1bbd3a4281652047a6c521bb30a5e',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_grafana_k6_1.0':
      'sha256:90a9c3a48f1811d30d3b4c7c7c2dea7324a60531a1af25b2f5fdf10cd1fe2b61',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_kovidgoyal_kitty_1.0':
      'sha256:60da90a7183a82861fc6d1d40cb8086baa6a8a0e0d05f26d03aafd0f5b3cc384',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_minio_minio_1.0':
      'sha256:21d242a391a0a86d5acfb82596db57d8c50f0cc2c5595ababfc68b0d3623aaaf',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_paperless-ngx_paperless-ngx_e233ae8334038a4b615ea2e4ce663e30_qna_1.01':
      'sha256:d4abe56dd5d1cb2632353baf06e9d80a704f147a70ac2ec15c2b78fc5fddfe15',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_secdev_scapy_1.0':
      'sha256:8f410f42c9632082e18a66a104c3e94cb829a18a16b51e144ea3db9dbabe48a3',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_simple-login_app_1.0':
      'sha256:b82cb15631e92ade58b8cf10493550f03a54dc5a8f25d3f31ef41afc186ee2c1',
    'ghcr.io/scaleapi/swe-atlas:swe_atlas_QnA_trufflesecurity_trufflehog_1.0':
      'sha256:d9bebb73b1b71480a9955915d2747e906e5e8dca9fa272f096b46040b6a45895',
  } as Record<string, string>,
  repository: 'ArtificialAnalysis/SWE-Atlas-QnA-AA',
  resources: {
    commit: 'b3cdddf44414c0ccca50c6e89fe978bb4d844d26',
    repository: 'scaleapi/SWE-Atlas',
  },
  revision: '1f28d51b6e191e9f2bfdc22b09d92eecdab6654e',
  sha256: 'c78b998726e9e7762807050adf79f18406f14dbf61a6fb87cc7dc0c0858f5d74',
}

const workdir = '/app'

export type Row = {
  category: string
  docker_image: string
  language: string
  prompt: string
  reference_answer: string
  repository_base_commit: string
  repository_url: string
  rubric: string
  task_id: string
}

export type Judge = {
  model: string
  reasoning_effort: string
  system_prompt: string
  user_prompt_template: string
  votes: number
}

export type Resources = {
  agent: { timeout_sec: number }
  environment: { cpus: number; memory_mb: number; storage_mb: number }
  verifier: { timeout_sec: number }
}

type Criterion = { annotations: { importance: string; type: string }; id: string; title: string }

function fail(id: string, reason: string): never {
  throw new Dataset.SelectionError('the SWE-Atlas-QnA-AA task ' + id + ' ' + reason)
}

function block(yaml: string, key: string): string {
  const lines = yaml.split('\n')
  const start = lines.findIndex((line) => line.trimStart() === key + ': |')
  if (start < 0) throw new Dataset.SelectionError('the judge configuration has no ' + key)
  const indent = ' '.repeat(lines[start]!.length - lines[start]!.trimStart().length + 2)
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !line.startsWith(indent)) break
    body.push(line.slice(indent.length))
  }
  while (body.length && !body.at(-1)!.trim()) body.pop()
  return body.join('\n') + '\n'
}

function scalar(yaml: string, key: string): string {
  const match = new RegExp('^\\s*' + key + ':\\s*(\\S+)\\s*$', 'm').exec(yaml)
  if (!match) throw new Dataset.SelectionError('the judge configuration has no ' + key)
  return match[1]!
}

export function judge(yaml: string): Judge {
  const votes = Number(scalar(yaml, 'votes_per_criterion'))
  if (!Number.isInteger(votes) || votes < 1 || votes % 2 === 0)
    throw new Dataset.SelectionError(
      'the judge configuration names votes that are not an odd count',
    )
  if (scalar(yaml, 'decision') !== 'majority')
    throw new Dataset.SelectionError('the judge configuration decides by other than a majority')
  return {
    model: scalar(yaml, 'model_id'),
    reasoning_effort: scalar(yaml, 'reasoning_effort'),
    system_prompt: block(yaml, 'system_prompt'),
    user_prompt_template: block(yaml, 'user_prompt_template'),
    votes,
  }
}

export function task(
  row: Row,
  context: { assets: Record<string, Uint8Array>; judge: Judge; resources: Resources },
): Dataset.Case {
  const id = row.task_id
  if (!/^[0-9a-f]{24}$/.test(id)) fail(id, 'has an invalid id')
  if (!row.prompt?.trim()) fail(id, 'has no prompt')
  if (!row.reference_answer?.trim()) fail(id, 'has no reference answer')
  if (!/^[0-9a-f]{40}$/.test(row.repository_base_commit)) fail(id, 'has no base commit')
  const digest = pin.images[row.docker_image]
  if (!digest) fail(id, 'names the image ' + row.docker_image + ', which is not pinned')
  const criteria = JSON.parse(row.rubric) as Criterion[]
  if (!Array.isArray(criteria) || !criteria.length) fail(id, 'has no rubric')
  const rubric = criteria.map((criterion) => {
    const title = /^[0-9]+(?:\s*\.\s*[0-9]+)*\s*[.:]?\s*(\S.*)$/s.exec(criterion.title)?.[1]
    if (!title?.trim()) fail(id, 'has a criterion without a numbered title')
    const type = criterion.annotations?.type
    if (type !== 'positive hli verifier' && type !== 'negative hli verifier')
      fail(id, 'has a criterion of type ' + type)
    return { id: criterion.id, negative: type === 'negative hli verifier', title }
  })
  const { resources } = context
  return {
    executable: ['solution/solve.sh', 'tests/test.sh'],
    files: {
      'instruction.md': Bytes.fromText(row.prompt),
      'solution/final_message.txt': Bytes.fromText(row.reference_answer),
      'solution/solve.sh': context.assets['solve.sh']!,
      'task.toml': Dataset.toml({
        schema_version: '1.1',
        task: {
          description:
            'SWE-Atlas-QnA-AA: a question about ' +
            row.repository_url +
            ', graded against its rubric',
          name: 'swe-atlas-qna-aa/' + id,
        },
        metadata: {
          base_commit: row.repository_base_commit,
          category: row.category,
          judge: {
            model: context.judge.model,
            reasoning_effort: context.judge.reasoning_effort,
            votes: context.judge.votes,
          },
          language: row.language,
          nanoeval: { final_message: true, judge: true },
          repository: row.repository_url,
        },
        agent: { timeout_sec: resources.agent.timeout_sec },
        verifier: { timeout_sec: resources.verifier.timeout_sec },
        environment: {
          cpus: resources.environment.cpus,
          memory_mb: resources.environment.memory_mb,
          storage_mb: resources.environment.storage_mb,
        },
      }),
      'environment/Dockerfile': Bytes.fromText(
        [
          'FROM ' + row.docker_image + '@' + digest,
          'WORKDIR ' + workdir,
          'RUN git config --global --add safe.directory ' +
            workdir +
            ' && git restore . && git reset --hard ' +
            row.repository_base_commit +
            ' && git clean -fdq',
          '',
        ].join('\n'),
      ),
      'tests/case.json': Dataset.json({
        base_commit: row.repository_base_commit,
        id,
        judge: {
          system_prompt: context.judge.system_prompt,
          user_prompt_template: context.judge.user_prompt_template,
          votes: context.judge.votes,
        },
        prompt: row.prompt,
        rubric,
        workdir,
      }),
      'tests/grade.py': context.assets['grade.py']!,
      'tests/test.sh': context.assets['test.sh']!,
    },
    id,
  }
}

export function resources(text: string, id: string): Resources {
  const toml = Toml.parse(text) as unknown as Resources
  const numbers = [
    toml.agent?.timeout_sec,
    toml.verifier?.timeout_sec,
    toml.environment?.cpus,
    toml.environment?.memory_mb,
    toml.environment?.storage_mb,
  ]
  if (numbers.some((value) => typeof value !== 'number' || !(value > 0)))
    fail(id, 'has no limits in the task of ' + pin.resources.repository)
  return toml
}

function huggingface(file: string): string {
  return (
    'https://huggingface.co/datasets/' + pin.repository + '/resolve/' + pin.revision + '/' + file
  )
}

export const adapter: Dataset.Adapter = {
  async *cases(context) {
    const parquet = await Source.download(context.store, {
      sha256: pin.sha256,
      url: huggingface(pin.file),
    })
    const rows = (await parquetReadObjects({
      file: parquet.buffer.slice(
        parquet.byteOffset,
        parquet.byteOffset + parquet.byteLength,
      ) as ArrayBuffer,
    })) as Row[]
    const config = judge(
      Bytes.toText(
        await Source.download(context.store, {
          sha256: pin.config.sha256,
          url: huggingface(pin.config.file),
        }),
      ),
    )
    const assets = await Dataset.assets('swe-atlas-qna-aa')
    const byId = new Map(rows.map((row) => [row.task_id, row]))
    if (byId.size !== rows.length)
      throw new Dataset.SelectionError('SWE-Atlas-QnA-AA lists a task twice')
    for (const id of Dataset.select([...byId.keys()], context)) {
      const path = 'data/qa/qa-' + id + '/task.toml'
      const limits = await Source.kept(
        context.store,
        'swe-atlas/' + pin.resources.commit + '/' + path,
        () =>
          Source.get(context.store, {
            url:
              'https://raw.githubusercontent.com/' +
              pin.resources.repository +
              '/' +
              pin.resources.commit +
              '/' +
              path,
          }),
      )
      yield task(byId.get(id)!, {
        assets,
        judge: config,
        resources: resources(Bytes.toText(limits), id),
      })
    }
  },
  description:
    "SWE-Atlas-QnA-AA, 124 questions about 11 repositories as Artificial Analysis grades them: the agent's final message against every rubric criterion, by the run's judge with a majority of five votes each",
  name: 'swe-atlas-qna-aa',
  proof: 'not yet run',
  source: {
    file: pin.file,
    kind: 'huggingface',
    limits: pin.resources.repository + '@' + pin.resources.commit,
    repository: pin.repository,
    revision: pin.revision,
    sha256: pin.sha256,
  },
  state: 'unverified',
}
