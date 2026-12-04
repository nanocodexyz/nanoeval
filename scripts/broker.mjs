import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ACCOUNT_ID = '0a39052b0a32ba8c8444345fe21b7595'

const root = join(dirname(new URL(import.meta.url).pathname), '..')
const out = join(root, 'output', 'broker')

const stripJsonc = (text) => text.replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1')

const read = (path) => JSON.parse(stripJsonc(readFileSync(join(root, path), 'utf8')))
const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

const exportsOf = (migrations) => {
  const classes = new Set()
  for (const migration of migrations ?? []) {
    for (const name of migration.new_sqlite_classes ?? []) classes.add(name)
    for (const name of migration.deleted_classes ?? []) classes.delete(name)
    for (const { from, to } of migration.renamed_classes ?? []) {
      classes.delete(from)
      classes.add(to)
    }
  }
  return Object.fromEntries(
    [...classes].map((name) => [name, { type: 'durable-object', storage: 'sqlite' }]),
  )
}

const relay = read('wrangler.relay.jsonc')
const python = read('wrangler.python.jsonc')

write(join(out, 'wrangler.relay.json'), {
  ...relay,
  account_id: ACCOUNT_ID,
  main: '../../' + relay.main,
  containers: relay.containers?.map((entry) => ({
    ...entry,
    image: entry.image.startsWith('./') ? '../../' + entry.image.slice(2) : entry.image,
  })),
  workers_dev: true,
  preview_urls: false,
  migrations: [],
  exports: exportsOf(relay.migrations),
})

write(join(out, 'wrangler.python.json'), {
  ...python,
  account_id: ACCOUNT_ID,
  main: '../../' + python.main,
  preview_urls: false,
  assets: python.assets && {
    ...python.assets,
    directory: '../../' + python.assets.directory,
  },
})

console.log('wrote broker configs to output/broker')
