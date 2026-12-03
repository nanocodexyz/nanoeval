import type { FileSystem } from 'nanocode-ts/bash'
import * as Bytes from './internal/Bytes.ts'
import * as WorkspaceJs from './WorkspaceJs.ts'

export type VirtualNode = {
  attributes: Map<string, string>
  checked: boolean
  children: VirtualNode[]
  kind: 'document' | 'element' | 'text'
  listeners: Map<string, ((event: Record<string, unknown>) => unknown)[]>
  parent: VirtualNode | null
  tag: string
  text: string
  value: string
}

export type BrowserOptions = {
  fetch?: typeof fetch
  fs?: FileSystem.FileSystem
}

const voidTags = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

function decodeEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function node(kind: VirtualNode['kind'], tag = '', text = ''): VirtualNode {
  return {
    attributes: new Map(),
    checked: false,
    children: [],
    kind,
    listeners: new Map(),
    parent: null,
    tag: tag.toLowerCase(),
    text,
    value: '',
  }
}

function appendChild(parent: VirtualNode, child: VirtualNode): VirtualNode {
  if (child.parent) {
    const idx = child.parent.children.indexOf(child)
    if (idx >= 0) child.parent.children.splice(idx, 1)
  }
  child.parent = parent
  parent.children.push(child)
  return child
}

export function parseHtml(html: string): VirtualNode {
  const root = node('document', '#document')
  const stack: VirtualNode[] = [root]
  let i = 0
  const n = html.length
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) {
      const rest = html.slice(i)
      if (rest) appendChild(stack.at(-1)!, node('text', '#text', decodeEntities(rest)))
      break
    }
    if (lt > i) appendChild(stack.at(-1)!, node('text', '#text', decodeEntities(html.slice(i, lt))))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2)
      i = end < 0 ? n : end + 1
      continue
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 2)
      const closeTag = (end < 0 ? html.slice(lt + 2) : html.slice(lt + 2, end)).trim().toLowerCase()
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k]!.tag === closeTag) {
          stack.length = k
          break
        }
      }
      i = end < 0 ? n : end + 1
      continue
    }
    let j = lt + 1
    while (j < n && /[A-Za-z0-9:-]/.test(html[j]!)) j++
    const tag = html.slice(lt + 1, j).toLowerCase()
    if (!tag) {
      appendChild(stack.at(-1)!, node('text', '#text', '<'))
      i = lt + 1
      continue
    }
    const el = node('element', tag)
    let selfClosing = false
    while (j < n) {
      while (j < n && /\s/.test(html[j]!)) j++
      if (html[j] === '>') {
        j++
        break
      }
      if (html[j] === '/' && html[j + 1] === '>') {
        selfClosing = true
        j += 2
        break
      }
      const attrStart = j
      while (j < n && !/[\s=/>]/.test(html[j]!)) j++
      const name = html.slice(attrStart, j).toLowerCase()
      if (!name) {
        j++
        continue
      }
      while (j < n && /\s/.test(html[j]!)) j++
      let val = ''
      if (html[j] === '=') {
        j++
        while (j < n && /\s/.test(html[j]!)) j++
        if (html[j] === '"' || html[j] === "'") {
          const q = html[j++]!
          const vStart = j
          while (j < n && html[j] !== q) j++
          val = decodeEntities(html.slice(vStart, j))
          if (html[j] === q) j++
        } else {
          const vStart = j
          while (j < n && !/[\s>]/.test(html[j]!)) j++
          val = decodeEntities(html.slice(vStart, j))
        }
      }
      el.attributes.set(name, val)
      if (name === 'value') el.value = val
      if (name === 'checked') el.checked = true
    }
    appendChild(stack.at(-1)!, el)
    if (tag === 'script' || tag === 'style') {
      const closeRe = new RegExp('</' + tag + '\\s*>', 'i')
      const match = closeRe.exec(html.slice(j))
      const content = match ? html.slice(j, j + match.index) : html.slice(j)
      if (content) appendChild(el, node('text', '#text', content))
      i = match ? j + match.index + match[0].length : n
      continue
    }
    if (!selfClosing && !voidTags.has(tag)) stack.push(el)
    i = j
  }
  return root
}

export function serializeHtml(target: VirtualNode): string {
  if (target.kind === 'text') return target.text
  if (target.kind === 'document') return target.children.map(serializeHtml).join('')
  const attrs = [...target.attributes.entries()]
    .map(([k, v]) => (v === '' ? ' ' + k : ' ' + k + '="' + escapeHtml(v) + '"'))
    .join('')
  if (voidTags.has(target.tag)) return '<' + target.tag + attrs + '>'
  return (
    '<' +
    target.tag +
    attrs +
    '>' +
    target.children.map(serializeHtml).join('') +
    '</' +
    target.tag +
    '>'
  )
}

function textOf(target: VirtualNode): string {
  if (target.kind === 'text') return target.text
  if (target.tag === 'script' || target.tag === 'style') return ''
  return target.children.map(textOf).join('')
}

function walk(root: VirtualNode, out: VirtualNode[] = []): VirtualNode[] {
  for (const child of root.children) {
    if (child.kind === 'element') out.push(child)
    walk(child, out)
  }
  return out
}

function matchesSimple(el: VirtualNode, selector: string): boolean {
  let rest = selector.trim()
  if (!rest || rest === '*') return true
  const hasText = /:has-text\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/i.exec(rest)
  if (hasText) {
    const wanted = hasText[1] ?? hasText[2] ?? hasText[3] ?? ''
    if (!textOf(el).includes(wanted)) return false
    rest = rest.replace(hasText[0], '')
  }
  const notMatch = /:not\(([^)]+)\)/i.exec(rest)
  if (notMatch) {
    if (matchesSimple(el, notMatch[1]!)) return false
    rest = rest.replace(notMatch[0], '')
  }
  for (const pseudo of rest.match(/:[a-z-]+(?:\([^)]*\))?/gi) ?? []) {
    rest = rest.replace(pseudo, '')
    if (pseudo === ':checked' && !el.checked) return false
    if (pseudo === ':disabled' && !el.attributes.has('disabled')) return false
    if (pseudo === ':enabled' && el.attributes.has('disabled')) return false
    if (pseudo === ':empty' && el.children.length > 0) return false
    if (pseudo === ':first-child') {
      const sibs = (el.parent?.children ?? []).filter((c) => c.kind === 'element')
      if (sibs[0] !== el) return false
    }
    if (pseudo === ':last-child') {
      const sibs = (el.parent?.children ?? []).filter((c) => c.kind === 'element')
      if (sibs.at(-1) !== el) return false
    }
    const nth = /^:nth-child\((\d+)\)$/i.exec(pseudo)
    if (nth) {
      const sibs = (el.parent?.children ?? []).filter((c) => c.kind === 'element')
      if (sibs[Number(nth[1]) - 1] !== el) return false
    }
  }
  for (const attr of rest.match(/\[[^\]]+\]/g) ?? []) {
    rest = rest.replace(attr, '')
    const parsed =
      /^\[([a-z0-9_:-]+)(?:(\^=|\$=|\*=|~=|=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/i.exec(attr)
    if (!parsed) return false
    const attrName = parsed[1]!.toLowerCase()
    if (!el.attributes.has(attrName)) return false
    if (parsed[2]) {
      const actual = el.attributes.get(attrName) ?? ''
      const expected = parsed[3] ?? parsed[4] ?? parsed[5] ?? ''
      if (parsed[2] === '=' && actual !== expected) return false
      if (parsed[2] === '^=' && !actual.startsWith(expected)) return false
      if (parsed[2] === '$=' && !actual.endsWith(expected)) return false
      if (parsed[2] === '*=' && !actual.includes(expected)) return false
      if (parsed[2] === '~=' && !actual.split(/\s+/).includes(expected)) return false
    }
  }
  for (const id of rest.match(/#[A-Za-z0-9_-]+/g) ?? []) {
    rest = rest.replace(id, '')
    if (el.attributes.get('id') !== id.slice(1)) return false
  }
  for (const cls of rest.match(/\.[A-Za-z0-9_-]+/g) ?? []) {
    rest = rest.replace(cls, '')
    const classes = (el.attributes.get('class') ?? '').split(/\s+/).filter(Boolean)
    if (!classes.includes(cls.slice(1))) return false
  }
  if (rest && rest !== '*' && el.tag !== rest.toLowerCase()) return false
  return true
}

function matchesChain(el: VirtualNode, selector: string): boolean {
  const tokens = selector
    .trim()
    .replace(/\s*([>+~])\s*/g, ' $1 ')
    .split(/\s+/)
    .filter(Boolean)
  if (!tokens.length) return false
  if (!matchesSimple(el, tokens.at(-1)!)) return false
  let cur: VirtualNode | null = el
  let idx = tokens.length - 2
  while (idx >= 0) {
    const tok = tokens[idx]!
    if (tok === '>') {
      cur = cur?.parent ?? null
      if (!cur || cur.kind !== 'element' || !matchesSimple(cur, tokens[idx - 1]!)) return false
      idx -= 2
      continue
    }
    if (tok === '+') {
      const prevEl: VirtualNode | null = cur
      const sibs: VirtualNode[] = (prevEl?.parent?.children ?? []).filter(
        (c) => c.kind === 'element',
      )
      const at: number = prevEl ? sibs.indexOf(prevEl) : -1
      cur = at > 0 ? sibs[at - 1]! : null
      if (!cur || !matchesSimple(cur, tokens[idx - 1]!)) return false
      idx -= 2
      continue
    }
    if (tok === '~') {
      const prevEl: VirtualNode | null = cur
      const sibs: VirtualNode[] = (prevEl?.parent?.children ?? []).filter(
        (c) => c.kind === 'element',
      )
      const at: number = prevEl ? sibs.indexOf(prevEl) : -1
      const found: VirtualNode | undefined = sibs
        .slice(0, Math.max(0, at))
        .reverse()
        .find((s: VirtualNode) => matchesSimple(s, tokens[idx - 1]!))
      if (!found) return false
      cur = found
      idx -= 2
      continue
    }
    let ancestor: VirtualNode | null = cur?.parent ?? null
    let found: VirtualNode | null = null
    while (ancestor && ancestor.kind === 'element') {
      if (matchesSimple(ancestor, tok)) {
        found = ancestor
        break
      }
      ancestor = ancestor.parent
    }
    if (!found) return false
    cur = found
    idx--
  }
  return true
}

export function queryAll(root: VirtualNode, selector: string): VirtualNode[] {
  const trimmed = selector.trim()
  if (trimmed.startsWith('text=')) {
    const wanted = trimmed.slice(5).replace(/^["']|["']$/g, '')
    return walk(root).filter((el) => textOf(el).includes(wanted))
  }
  const branches = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const elements = walk(root)
  return elements.filter((el) => branches.some((b) => matchesChain(el, b)))
}

function implicitRole(el: VirtualNode): string {
  const explicit = el.attributes.get('role')
  if (explicit) return explicit
  if (el.tag === 'button') return 'button'
  if (el.tag === 'a' && el.attributes.has('href')) return 'link'
  if (el.tag === 'input') {
    const t = (el.attributes.get('type') ?? 'text').toLowerCase()
    if (t === 'checkbox') return 'checkbox'
    if (t === 'radio') return 'radio'
    if (t === 'submit' || t === 'button') return 'button'
    return 'textbox'
  }
  if (el.tag === 'textarea') return 'textbox'
  if (el.tag === 'select') return 'combobox'
  if (/^h[1-6]$/.test(el.tag)) return 'heading'
  if (el.tag === 'img') return 'img'
  if (el.tag === 'nav') return 'navigation'
  if (el.tag === 'main') return 'main'
  return ''
}

function parseStyle(el: VirtualNode): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = el.attributes.get('style') ?? ''
  for (const part of raw.split(';')) {
    const at = part.indexOf(':')
    if (at > 0) out[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim()
  }
  return out
}

function isElementVisible(el: VirtualNode): boolean {
  let cur: VirtualNode | null = el
  while (cur && cur.kind === 'element') {
    if (cur.attributes.has('hidden')) return false
    const st = parseStyle(cur)
    if (st['display'] === 'none' || st['visibility'] === 'hidden' || st['opacity'] === '0')
      return false
    if (cur.tag === 'input' && cur.attributes.get('type') === 'hidden') return false
    cur = cur.parent
  }
  return true
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const b of bytes) {
    crc ^= b
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

function adler32(bytes: Uint8Array): number {
  let a = 1
  let b = 0
  for (const byte of bytes) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

function renderPng(width: number, height: number): Uint8Array {
  const w = Math.max(1, Math.min(width, 64))
  const h = Math.max(1, Math.min(height, 64))
  const raw = new Uint8Array((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1)
    raw[row] = 0
    raw.fill(255, row + 1, row + 1 + w * 3)
  }
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])]
  let offset = 0
  while (offset < raw.length) {
    const chunkLen = Math.min(65535, raw.length - offset)
    const isLast = offset + chunkLen >= raw.length ? 1 : 0
    const hdr = new Uint8Array(5)
    hdr[0] = isLast
    hdr[1] = chunkLen & 0xff
    hdr[2] = (chunkLen >>> 8) & 0xff
    hdr[3] = ~chunkLen & 0xff
    hdr[4] = (~chunkLen >>> 8) & 0xff
    blocks.push(hdr, raw.subarray(offset, offset + chunkLen))
    offset += chunkLen
  }
  const adler = new Uint8Array(4)
  new DataView(adler.buffer).setUint32(0, adler32(raw))
  blocks.push(adler)
  const totalZlib = blocks.reduce((s, b) => s + b.length, 0)
  const zlibData = new Uint8Array(totalZlib)
  let pos = 0
  for (const b of blocks) {
    zlibData.set(b, pos)
    pos += b.length
  }
  const ihdr = new Uint8Array(13)
  const iv = new DataView(ihdr.buffer)
  iv.setUint32(0, w)
  iv.setUint32(4, h)
  ihdr[8] = 8
  ihdr[9] = 2
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const chunks = [
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibData),
    pngChunk('IEND', new Uint8Array()),
  ]
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0))
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

export function createPlaywright(options: BrowserOptions = {}) {
  const createPage = () => {
    let doc = parseHtml('<html><head></head><body></body></html>')
    let currentUrl = 'about:blank'
    let viewport = { height: 720, width: 1280 }
    const consoleLogs: { text: () => string; type: () => string }[] = []
    const dialogs: {
      accept: () => Promise<void>
      dismiss: () => Promise<void>
      message: () => string
      type: () => string
    }[] = []
    const listeners = new Map<string, ((arg: unknown) => unknown)[]>()
    const routes: {
      handler: (route: unknown) => Promise<void> | void
      pattern: RegExp | string
    }[] = []
    const storage = new Map<string, string>()
    const sessionStore = new Map<string, string>()
    const windowState: Record<string, unknown> = {}

    const emit = (name: string, payload: unknown) => {
      for (const fn of listeners.get(name) ?? []) void fn(payload)
    }

    const wrapElement = (el: VirtualNode): Record<string, unknown> => {
      const api: Record<string, unknown> = {
        __node: el,
        addEventListener: (type: string, fn: (event: Record<string, unknown>) => unknown) => {
          const list = el.listeners.get(type) ?? []
          list.push(fn)
          el.listeners.set(type, list)
        },
        appendChild: (child: Record<string, unknown>) => {
          const raw = (child['__node'] as VirtualNode | undefined) ?? node('element', 'div')
          appendChild(el, raw)
          return child
        },
        click: () => void triggerEvent(el, 'click'),
        dispatchEvent: (ev: Record<string, unknown>) => {
          void triggerEvent(el, String(ev['type'] ?? ''))
          return true
        },
        getAttribute: (name: string) => el.attributes.get(name.toLowerCase()) ?? null,
        hasAttribute: (name: string) => el.attributes.has(name.toLowerCase()),
        querySelector: (sel: string) => {
          const hit = queryAll(el, sel)[0]
          return hit ? wrapElement(hit) : null
        },
        querySelectorAll: (sel: string) => queryAll(el, sel).map(wrapElement),
        remove: () => {
          if (!el.parent) return
          const idx = el.parent.children.indexOf(el)
          if (idx >= 0) el.parent.children.splice(idx, 1)
          el.parent = null
        },
        removeAttribute: (name: string) => el.attributes.delete(name.toLowerCase()),
        setAttribute: (name: string, val: unknown) => {
          el.attributes.set(name.toLowerCase(), String(val))
          if (name.toLowerCase() === 'value') el.value = String(val)
        },
      }
      Object.defineProperties(api, {
        checked: {
          get: () => el.checked,
          set: (v: unknown) => {
            el.checked = Boolean(v)
          },
        },
        className: {
          get: () => el.attributes.get('class') ?? '',
          set: (v: unknown) => el.attributes.set('class', String(v)),
        },
        id: {
          get: () => el.attributes.get('id') ?? '',
          set: (v: unknown) => el.attributes.set('id', String(v)),
        },
        innerHTML: {
          get: () => el.children.map(serializeHtml).join(''),
          set: (v: unknown) => {
            el.children = []
            const parsed = parseHtml(String(v))
            for (const c of parsed.children) appendChild(el, c)
          },
        },
        innerText: {
          get: () => textOf(el),
          set: (v: unknown) => {
            el.children = [node('text', '#text', String(v))]
          },
        },
        tagName: { get: () => el.tag.toUpperCase() },
        textContent: {
          get: () => textOf(el),
          set: (v: unknown) => {
            el.children = [node('text', '#text', String(v))]
          },
        },
        value: {
          get: () => el.value,
          set: (v: unknown) => {
            el.value = String(v)
            el.attributes.set('value', el.value)
          },
        },
      })
      return api
    }

    const makeGlobals = (): Record<string, unknown> => {
      const documentObj: Record<string, unknown> = {
        addEventListener: (type: string, fn: (event: Record<string, unknown>) => unknown) => {
          const list = doc.listeners.get(type) ?? []
          list.push(fn)
          doc.listeners.set(type, list)
        },
        createElement: (tag: string) => wrapElement(node('element', tag)),
        createTextNode: (t: string) => wrapElement(node('text', '#text', t)),
        getElementById: (id: string) => {
          const hit = walk(doc).find((el) => el.attributes.get('id') === id)
          return hit ? wrapElement(hit) : null
        },
        getElementsByClassName: (cls: string) =>
          walk(doc)
            .filter((el) => (el.attributes.get('class') ?? '').split(/\s+/).includes(cls))
            .map(wrapElement),
        getElementsByTagName: (tag: string) =>
          walk(doc)
            .filter((el) => tag === '*' || el.tag === tag.toLowerCase())
            .map(wrapElement),
        querySelector: (sel: string) => {
          const hit = queryAll(doc, sel)[0]
          return hit ? wrapElement(hit) : null
        },
        querySelectorAll: (sel: string) => queryAll(doc, sel).map(wrapElement),
        write: (html: string) => {
          const body = walk(doc).find((el) => el.tag === 'body') ?? doc
          const parsed = parseHtml(String(html))
          for (const c of parsed.children) appendChild(body, c)
        },
      }
      Object.defineProperties(documentObj, {
        body: {
          get: () => {
            const b = walk(doc).find((el) => el.tag === 'body') ?? doc
            return wrapElement(b)
          },
        },
        documentElement: {
          get: () => {
            const h = walk(doc).find((el) => el.tag === 'html') ?? doc
            return wrapElement(h)
          },
        },
        title: {
          get: () => {
            const t = walk(doc).find((el) => el.tag === 'title')
            return t ? textOf(t) : ''
          },
          set: (v: unknown) => {
            let t = walk(doc).find((el) => el.tag === 'title')
            if (!t) {
              t = node('element', 'title')
              appendChild(walk(doc).find((el) => el.tag === 'head') ?? doc, t)
            }
            t.children = [node('text', '#text', String(v))]
          },
        },
      })
      const recordDialog = (type: string, msg: unknown) => {
        const entry = {
          accept: async () => {},
          dismiss: async () => {},
          message: () => String(msg ?? ''),
          type: () => type,
        }
        dialogs.push(entry)
        emit('dialog', entry)
      }
      const consoleObj = {
        error: (...args: unknown[]) => {
          const entry = { text: () => args.map(String).join(' '), type: () => 'error' }
          consoleLogs.push(entry)
          emit('console', entry)
        },
        log: (...args: unknown[]) => {
          const entry = { text: () => args.map(String).join(' '), type: () => 'log' }
          consoleLogs.push(entry)
          emit('console', entry)
        },
        warn: (...args: unknown[]) => {
          const entry = { text: () => args.map(String).join(' '), type: () => 'warning' }
          consoleLogs.push(entry)
          emit('console', entry)
        },
      }
      const mkStorage = (map: Map<string, string>) => ({
        clear: () => map.clear(),
        getItem: (k: string) => map.get(String(k)) ?? null,
        removeItem: (k: string) => map.delete(String(k)),
        setItem: (k: string, v: string) => map.set(String(k), String(v)),
      })
      const globals: Record<string, unknown> = {
        ...windowState,
        alert: (m: unknown) => recordDialog('alert', m),
        confirm: (m: unknown) => {
          recordDialog('confirm', m)
          return true
        },
        console: consoleObj,
        document: documentObj,
        innerHeight: viewport.height,
        innerWidth: viewport.width,
        localStorage: mkStorage(storage),
        location: { href: currentUrl },
        prompt: (m: unknown) => {
          recordDialog('prompt', m)
          return ''
        },
        sessionStorage: mkStorage(sessionStore),
        setTimeout: (fn: () => unknown) => {
          if (typeof fn === 'function') void fn()
          return 0
        },
      }
      const win = new Proxy(windowState, {
        get: (target, prop) => {
          if (
            prop === 'window' ||
            prop === 'self' ||
            prop === 'top' ||
            prop === 'parent' ||
            prop === 'globalThis'
          )
            return win
          if (typeof prop === 'string' && prop in target) return target[prop]
          if (typeof prop === 'string' && prop in globals) return globals[prop]
          return undefined
        },
        set: (target, prop, value) => {
          if (typeof prop === 'string') target[prop] = value
          return true
        },
      })
      globals['window'] = win
      globals['self'] = win
      globals['top'] = win
      globals['parent'] = win
      globals['globalThis'] = win
      return globals
    }

    const runScript = async (code: string): Promise<unknown> => {
      const trimmed = code.trim()
      if (!trimmed) return undefined
      try {
        return (await WorkspaceJs.execute(trimmed, { globals: makeGlobals() })).value
      } catch (error) {
        emit('pageerror', error)
        return undefined
      }
    }

    const triggerEvent = async (el: VirtualNode, eventType: string) => {
      const attr = el.attributes.get('on' + eventType)
      if (attr) await runScript(attr)
      for (const fn of el.listeners.get(eventType) ?? [])
        await fn({ preventDefault: () => {}, target: wrapElement(el), type: eventType })
      if (eventType === 'click' && el.tag === 'a') {
        const href = el.attributes.get('href') ?? ''
        if (/^javascript:/i.test(href.trim()))
          await runScript(decodeURIComponent(href.trim().slice('javascript:'.length)))
      }
    }

    const runDocumentScripts = async () => {
      for (const el of walk(doc)) {
        if (el.tag === 'script' && !el.attributes.has('src')) {
          const type = (el.attributes.get('type') ?? '').toLowerCase()
          if (!type || type.includes('javascript') || type === 'module')
            await runScript(el.children.map((c) => c.text).join(''))
        }
        if (el.attributes.has('onload')) await runScript(el.attributes.get('onload')!)
        if (el.tag === 'img' && el.attributes.has('onerror')) {
          const src = el.attributes.get('src') ?? ''
          if (!src || !src.startsWith('data:image/')) await runScript(el.attributes.get('onerror')!)
        }
        if (el.tag === 'iframe' && el.attributes.has('srcdoc')) {
          const sub = parseHtml(el.attributes.get('srcdoc')!)
          for (const subEl of walk(sub)) {
            if (subEl.tag === 'script') await runScript(subEl.children.map((c) => c.text).join(''))
            if (subEl.attributes.has('onload')) await runScript(subEl.attributes.get('onload')!)
            if (subEl.attributes.has('onerror')) await runScript(subEl.attributes.get('onerror')!)
          }
        }
      }
      for (const fn of doc.listeners.get('DOMContentLoaded') ?? [])
        await fn({ type: 'DOMContentLoaded' })
    }

    const makeLocator = (resolveAll: () => VirtualNode[]) => {
      const loc = {
        all: async () => resolveAll().map((el) => makeLocator(() => [el])),
        boundingBox: async () => {
          const el = resolveAll()[0]
          if (!el || !isElementVisible(el)) return null
          const st = parseStyle(el)
          const num = (k: string, fallback: number) => {
            const m = /(-?\d+(?:\.\d+)?)/.exec(st[k] ?? '')
            return m ? Number(m[1]) : fallback
          }
          return {
            height: num('height', 24),
            width: num('width', Math.min(viewport.width, Math.max(40, textOf(el).length * 8 + 16))),
            x: num('left', 0),
            y: num('top', 0),
          }
        },
        check: async () => {
          const el = resolveAll()[0]
          if (!el) throw new Error('locator matched no element')
          el.checked = true
          await triggerEvent(el, 'change')
        },
        click: async () => {
          const el = resolveAll()[0]
          if (!el) throw new Error('locator matched no element')
          if (el.tag === 'input' && el.attributes.get('type') === 'checkbox')
            el.checked = !el.checked
          await triggerEvent(el, 'click')
        },
        count: async () => resolveAll().length,
        fill: async (value: string) => {
          const el = resolveAll()[0]
          if (!el) throw new Error('locator matched no element')
          el.value = value
          el.attributes.set('value', value)
          await triggerEvent(el, 'input')
          await triggerEvent(el, 'change')
        },
        filter: (opts: { hasText?: RegExp | string }) =>
          makeLocator(() =>
            resolveAll().filter((el) => {
              if (!opts.hasText) return true
              const t = textOf(el)
              return typeof opts.hasText === 'string'
                ? t.includes(opts.hasText)
                : opts.hasText.test(t)
            }),
          ),
        first: () => makeLocator(() => resolveAll().slice(0, 1)),
        focus: async () => {
          const el = resolveAll()[0]
          if (el) await triggerEvent(el, 'focus')
        },
        getAttribute: async (name: string) =>
          resolveAll()[0]?.attributes.get(name.toLowerCase()) ?? null,
        innerHTML: async () => {
          const el = resolveAll()[0]
          return el ? el.children.map(serializeHtml).join('') : ''
        },
        innerText: async () => {
          const el = resolveAll()[0]
          return el ? textOf(el) : ''
        },
        inputValue: async () => resolveAll()[0]?.value ?? '',
        isChecked: async () => resolveAll()[0]?.checked ?? false,
        isDisabled: async () => resolveAll()[0]?.attributes.has('disabled') ?? false,
        isVisible: async () => {
          const el = resolveAll()[0]
          return el ? isElementVisible(el) : false
        },
        last: () => makeLocator(() => resolveAll().slice(-1)),
        locator: (sub: string) =>
          makeLocator(() => resolveAll().flatMap((el) => queryAll(el, sub))),
        nth: (index: number) =>
          makeLocator(() => {
            const all = resolveAll()
            return all[index] ? [all[index]!] : []
          }),
        press: async (key: string) => {
          const el = resolveAll()[0]
          if (el) await triggerEvent(el, 'keydown')
          if (key === 'Enter' && el) await triggerEvent(el, 'submit')
        },
        selectOption: async (value: string) => {
          const el = resolveAll()[0]
          if (!el) throw new Error('locator matched no element')
          el.value = value
          await triggerEvent(el, 'change')
        },
        textContent: async () => {
          const el = resolveAll()[0]
          return el ? textOf(el) : null
        },
        type: async (value: string) => {
          const el = resolveAll()[0]
          if (!el) throw new Error('locator matched no element')
          el.value += value
          el.attributes.set('value', el.value)
          await triggerEvent(el, 'input')
        },
        uncheck: async () => {
          const el = resolveAll()[0]
          if (!el) throw new Error('locator matched no element')
          el.checked = false
          await triggerEvent(el, 'change')
        },
        waitFor: async () => {
          if (!resolveAll().length) throw new Error('locator timed out waiting for element')
        },
      }
      return loc
    }

    const page = {
      click: (sel: string) => makeLocator(() => queryAll(doc, sel)).click(),
      close: async () => {},
      content: async () => serializeHtml(doc),
      evaluate: async (fnOrExpr: unknown, arg?: unknown) => {
        if (typeof fnOrExpr === 'function') return await (fnOrExpr as (a: unknown) => unknown)(arg)
        const code = String(fnOrExpr).trim()
        const res = await WorkspaceJs.execute(
          code.startsWith('(') || code.startsWith('function') || code.includes('=>')
            ? '(' + code + ')(__arg__)'
            : code,
          { globals: { ...makeGlobals(), __arg__: arg } },
        )
        return res.value
      },
      fill: (sel: string, value: string) => makeLocator(() => queryAll(doc, sel)).fill(value),
      getByLabel: (text: RegExp | string) =>
        makeLocator(() =>
          walk(doc).filter((el) => {
            const aria = el.attributes.get('aria-label') ?? ''
            if (aria && (typeof text === 'string' ? aria.includes(text) : text.test(aria)))
              return true
            const id = el.attributes.get('id')
            if (!id) return false
            const label = walk(doc).find((l) => l.tag === 'label' && l.attributes.get('for') === id)
            const lt = label ? textOf(label) : ''
            return typeof text === 'string' ? lt.includes(text) : text.test(lt)
          }),
        ),
      getByPlaceholder: (text: RegExp | string) =>
        makeLocator(() =>
          walk(doc).filter((el) => {
            const ph = el.attributes.get('placeholder') ?? ''
            return typeof text === 'string' ? ph.includes(text) : text.test(ph)
          }),
        ),
      getByRole: (role: string, opts?: { name?: RegExp | string }) =>
        makeLocator(() =>
          walk(doc).filter((el) => {
            if (implicitRole(el) !== role) return false
            if (!opts?.name) return true
            const label = el.attributes.get('aria-label') ?? textOf(el).trim()
            return typeof opts.name === 'string' ? label.includes(opts.name) : opts.name.test(label)
          }),
        ),
      getByTestId: (id: string) =>
        makeLocator(() => walk(doc).filter((el) => el.attributes.get('data-testid') === id)),
      getByText: (text: RegExp | string) =>
        makeLocator(() =>
          walk(doc).filter((el) => {
            const t = textOf(el)
            return typeof text === 'string' ? t.includes(text) : text.test(t)
          }),
        ),
      goto: async (url: string) => {
        currentUrl = url
        for (const r of routes) {
          const hit = typeof r.pattern === 'string' ? url.includes(r.pattern) : r.pattern.test(url)
          if (hit) {
            let fulfilled: { body?: string; status?: number } | undefined
            await r.handler({
              continue: async () => {},
              fulfill: async (resp: { body?: string; status?: number }) => {
                fulfilled = resp
              },
              request: () => ({ method: () => 'GET', url: () => url }),
            })
            if (fulfilled) {
              doc = parseHtml(fulfilled.body ?? '')
              await runDocumentScripts()
              return {
                ok: () => (fulfilled!.status ?? 200) < 400,
                status: () => fulfilled!.status ?? 200,
                url: () => url,
              }
            }
          }
        }
        if (url === 'about:blank') {
          doc = parseHtml('<html><head></head><body></body></html>')
          return { ok: () => true, status: () => 200, url: () => url }
        }
        if (url.startsWith('data:')) {
          const comma = url.indexOf(',')
          const meta = url.slice(5, comma)
          const payload = url.slice(comma + 1)
          const html = meta.includes(';base64')
            ? Bytes.toText(Bytes.fromBase64(payload))
            : decodeURIComponent(payload)
          doc = parseHtml(html)
          await runDocumentScripts()
          return { ok: () => true, status: () => 200, url: () => url }
        }
        if (url.startsWith('file://') && options.fs) {
          const filePath = decodeURIComponent(url.slice('file://'.length))
          const html = Bytes.toText(await options.fs.read(filePath))
          doc = parseHtml(html)
          await runDocumentScripts()
          return { ok: () => true, status: () => 200, url: () => url }
        }
        const fetcher = options.fetch ?? fetch
        const resp = await fetcher(url)
        const html = await resp.text()
        doc = parseHtml(html)
        await runDocumentScripts()
        return { ok: () => resp.ok, status: () => resp.status, url: () => url }
      },
      innerHTML: (sel: string) => makeLocator(() => queryAll(doc, sel)).innerHTML(),
      innerText: (sel: string) => makeLocator(() => queryAll(doc, sel)).innerText(),
      isVisible: (sel: string) => makeLocator(() => queryAll(doc, sel)).isVisible(),
      locator: (sel: string) => makeLocator(() => queryAll(doc, sel)),
      on: (event: string, fn: (arg: unknown) => unknown) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      route: async (
        pattern: RegExp | string,
        handler: (route: unknown) => Promise<void> | void,
      ) => {
        routes.push({ handler, pattern })
      },
      screenshot: async (opts?: { path?: string }) => {
        const png = renderPng(viewport.width, viewport.height)
        if (opts?.path && options.fs) await options.fs.write(opts.path, png)
        return png
      },
      setContent: async (html: string) => {
        doc = parseHtml(html)
        await runDocumentScripts()
      },
      setViewportSize: async (size: { height: number; width: number }) => {
        viewport = { ...size }
      },
      textContent: (sel: string) => makeLocator(() => queryAll(doc, sel)).textContent(),
      title: async () => {
        const t = walk(doc).find((el) => el.tag === 'title')
        return t ? textOf(t) : ''
      },
      url: () => currentUrl,
      waitForLoadState: async () => {},
      waitForSelector: async (sel: string) => {
        const hit = queryAll(doc, sel)[0]
        if (!hit) throw new Error('waitForSelector: no match for ' + sel)
        return makeLocator(() => [hit])
      },
      waitForTimeout: async () => {},
    }
    return page
  }

  const browserType = {
    launch: async () => ({
      close: async () => {},
      newContext: async () => ({
        close: async () => {},
        newPage: async () => createPage(),
      }),
      newPage: async () => createPage(),
    }),
  }

  return { chromium: browserType, firefox: browserType, webkit: browserType }
}
