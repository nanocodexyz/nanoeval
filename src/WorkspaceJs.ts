export class RuntimeError extends Error {
  override name = 'WorkspaceJs.RuntimeError'
}

export type ModuleLoader = (specifier: string, from: string) => Promise<Record<string, unknown>>

export type ExecuteOptions = {
  filename?: string
  globals?: Record<string, unknown>
  loadModule?: ModuleLoader
  maxSteps?: number
  module?: boolean
}

type TokenKind = 'eof' | 'ident' | 'number' | 'punct' | 'regex' | 'string' | 'template'
type Token = { kind: TokenKind; value: string }
const backtick = String.fromCharCode(96)
const multiPunct = [
  '>>>=',
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '...',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '=>',
  '**',
  '++',
  '--',
  '<<',
  '>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
]
const regexPrevKeywords = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
])
const regexPrevPunct = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '==',
  '!=',
  '===',
  '!==',
  '<',
  '>',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '!',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '=>',
  '...',
])

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let i = source.startsWith('#!') ? source.indexOf('\n') : 0
  if (i < 0) return [{ kind: 'eof', value: '' }]
  const n = source.length
  const canStartRegex = (): boolean => {
    const prev = tokens.at(-1)
    if (!prev) return true
    if (prev.kind === 'punct') return regexPrevPunct.has(prev.value)
    if (prev.kind === 'ident') return regexPrevKeywords.has(prev.value)
    return false
  }
  while (i < n) {
    const ch = source[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '/' && canStartRegex()) {
      let j = i + 1
      let inClass = false
      let pattern = ''
      while (j < n) {
        const c = source[j]!
        if (c === '\\') {
          pattern += c + (source[j + 1] ?? '')
          j += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          j++
          break
        }
        pattern += c
        j++
      }
      let flags = ''
      while (j < n && /[a-z]/i.test(source[j]!)) flags += source[j++]!
      tokens.push({ kind: 'regex', value: JSON.stringify([pattern, flags]) })
      i = j
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      let out = ''
      while (j < n && source[j] !== quote) {
        if (source[j] === '\\') {
          j++
          const esc = source[j++] ?? ''
          if (esc === 'n') out += '\n'
          else if (esc === 'r') out += '\r'
          else if (esc === 't') out += '\t'
          else if (esc === '0') out += '\0'
          else if (esc === 'x') {
            out += String.fromCharCode(parseInt(source.slice(j, j + 2), 16))
            j += 2
          } else if (esc === 'u') {
            if (source[j] === '{') {
              const end = source.indexOf('}', j)
              out += String.fromCodePoint(parseInt(source.slice(j + 1, end), 16))
              j = end + 1
            } else {
              out += String.fromCharCode(parseInt(source.slice(j, j + 4), 16))
              j += 4
            }
          } else out += esc
        } else out += source[j++]!
      }
      i = j + 1
      tokens.push({ kind: 'string', value: out })
      continue
    }
    if (ch === backtick) {
      let j = i + 1
      let raw = ''
      while (j < n && source[j] !== backtick) {
        if (source[j] === '\\') {
          raw += source[j]! + (source[j + 1] ?? '')
          j += 2
          continue
        }
        if (source[j] === '$' && source[j + 1] === '{') {
          raw += '$' + '{'
          j += 2
          let depth = 1
          while (j < n && depth > 0) {
            const c = source[j]!
            if (c === '"' || c === "'") {
              const q = c
              raw += c
              j++
              while (j < n && source[j] !== q) {
                if (source[j] === '\\') {
                  raw += source[j]! + (source[j + 1] ?? '')
                  j += 2
                } else raw += source[j++]!
              }
              raw += source[j++] ?? ''
              continue
            }
            if (c === '{') depth++
            else if (c === '}') depth--
            raw += c
            j++
          }
          continue
        }
        raw += source[j++]!
      }
      i = j + 1
      tokens.push({ kind: 'template', value: raw })
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      let j = i
      if (source[j] === '0' && (source[j + 1] === 'x' || source[j + 1] === 'X')) {
        j += 2
        while (j < n && /[0-9a-fA-F_]/.test(source[j]!)) j++
      } else if (source[j] === '0' && (source[j + 1] === 'b' || source[j + 1] === 'B')) {
        j += 2
        while (j < n && /[01_]/.test(source[j]!)) j++
      } else if (source[j] === '0' && (source[j + 1] === 'o' || source[j + 1] === 'O')) {
        j += 2
        while (j < n && /[0-7_]/.test(source[j]!)) j++
      } else {
        while (j < n && /[0-9_]/.test(source[j]!)) j++
        if (source[j] === '.' && source[j + 1] !== '.') {
          j++
          while (j < n && /[0-9_]/.test(source[j]!)) j++
        }
        if (source[j] === 'e' || source[j] === 'E') {
          j++
          if (source[j] === '+' || source[j] === '-') j++
          while (j < n && /[0-9_]/.test(source[j]!)) j++
        }
      }
      if (source[j] === 'n') j++
      tokens.push({ kind: 'number', value: source.slice(i, j).replaceAll('_', '') })
      i = j
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(source[j]!)) j++
      tokens.push({ kind: 'ident', value: source.slice(i, j) })
      i = j
      continue
    }
    const matched = multiPunct.find((p) => source.startsWith(p, i))
    if (matched) {
      tokens.push({ kind: 'punct', value: matched })
      i += matched.length
      continue
    }
    tokens.push({ kind: 'punct', value: ch })
    i++
  }
  tokens.push({ kind: 'eof', value: '' })
  return tokens
}

type Pattern =
  | { kind: 'ident'; name: string }
  | { items: { default?: Expr; pattern: Pattern; rest?: boolean }[]; kind: 'array' }
  | { kind: 'object'; props: { default?: Expr; key: string; pattern: Pattern }[]; rest?: string }
type Expr =
  | { kind: 'literal'; value: unknown }
  | { flags: string; kind: 'regex'; pattern: string }
  | { kind: 'template'; parts: (string | Expr)[] }
  | { kind: 'ident'; name: string }
  | { kind: 'this' }
  | { items: { expr: Expr; spread?: boolean }[]; kind: 'array' }
  | {
      kind: 'object'
      props: (
        | { expr: Expr; kind: 'spread' }
        | { computed?: boolean; key: Expr | string; kind: 'prop'; value: Expr }
      )[]
    }
  | {
      async: boolean
      body: Expr | Stmt[]
      kind: 'fn'
      name?: string
      params: { default?: Expr; pattern: Pattern; rest?: boolean }[]
    }
  | { computed: boolean; kind: 'member'; object: Expr; optional: boolean; property: Expr | string }
  | { args: { expr: Expr; spread?: boolean }[]; callee: Expr; kind: 'call'; optional: boolean }
  | { args: { expr: Expr; spread?: boolean }[]; callee: Expr; kind: 'new' }
  | { arg: Expr; kind: 'await' }
  | { arg: Expr; kind: 'import' }
  | { arg: Expr; kind: 'unary'; op: string }
  | { arg: Expr; kind: 'update'; op: string; prefix: boolean }
  | { kind: 'binary'; left: Expr; op: string; right: Expr }
  | { kind: 'logical'; left: Expr; op: string; right: Expr }
  | { alternate: Expr; consequent: Expr; kind: 'cond'; test: Expr }
  | { kind: 'assign'; left: Expr | Pattern; op: string; right: Expr }
  | { exprs: Expr[]; kind: 'seq' }
type Stmt =
  | { body: Stmt[]; kind: 'block' }
  | { kind: 'empty' }
  | { expr: Expr; kind: 'expr' }
  | { decls: { init?: Expr; pattern: Pattern }[]; kind: 'var'; varKind: 'const' | 'let' | 'var' }
  | {
      async: boolean
      body: Stmt[]
      kind: 'fn'
      name: string
      params: { default?: Expr; pattern: Pattern; rest?: boolean }[]
    }
  | {
      kind: 'class'
      methods: {
        async: boolean
        body: Stmt[]
        name: string
        params: { default?: Expr; pattern: Pattern; rest?: boolean }[]
        static?: boolean
      }[]
      name: string
      superClass?: Expr
    }
  | { alternate?: Stmt; consequent: Stmt; kind: 'if'; test: Expr }
  | { body: Stmt; kind: 'while'; test: Expr }
  | { body: Stmt; kind: 'doWhile'; test: Expr }
  | { body: Stmt; init?: Expr | Stmt; kind: 'for'; test?: Expr; update?: Expr }
  | {
      await?: boolean
      body: Stmt
      kind: 'forOf'
      mode: 'in' | 'of'
      pattern: Pattern
      right: Expr
      varKind?: 'const' | 'let' | 'var'
    }
  | { cases: { body: Stmt[]; test?: Expr }[]; discriminant: Expr; kind: 'switch' }
  | { block: Stmt[]; catchBody?: Stmt[]; catchParam?: Pattern; finallyBody?: Stmt[]; kind: 'try' }
  | { arg?: Expr; kind: 'return' }
  | { arg: Expr; kind: 'throw' }
  | { kind: 'break' }
  | { kind: 'continue' }
  | {
      defaultName?: string
      kind: 'import'
      named: { imported: string; local: string }[]
      namespace?: string
      source: string
    }
  | { expr: Expr; kind: 'exportDefault' }
  | { decl?: Stmt; kind: 'export'; named?: { exported: string; local: string }[]; source?: string }

class Parser {
  private readonly tokens: Token[]
  private pos = 0
  constructor(source: string) {
    this.tokens = tokenize(source)
  }
  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? { kind: 'eof', value: '' }
  }
  private next(): Token {
    return this.tokens[this.pos++] ?? { kind: 'eof', value: '' }
  }
  private is(kind: TokenKind, value?: string): boolean {
    const t = this.peek()
    return t.kind === kind && (value === undefined || t.value === value)
  }
  private eat(kind: TokenKind, value?: string): boolean {
    if (!this.is(kind, value)) return false
    this.pos++
    return true
  }
  private expect(kind: TokenKind, value?: string): Token {
    const t = this.next()
    if (t.kind !== kind || (value !== undefined && t.value !== value))
      throw new RuntimeError(
        'unexpected token ' + JSON.stringify(t.value || t.kind) + ', expected ' + (value ?? kind),
      )
    return t
  }
  private semi(): void {
    this.eat('punct', ';')
  }
  parseProgram(): Stmt[] {
    const body: Stmt[] = []
    while (!this.is('eof')) body.push(this.parseStmt())
    return body
  }
  private parseStmt(): Stmt {
    if (this.eat('punct', ';')) return { kind: 'empty' }
    if (this.is('punct', '{')) return { body: this.parseBlock(), kind: 'block' }
    if (this.is('ident', 'import') && this.peek(1).value !== '(') return this.parseImport()
    if (this.is('ident', 'export')) return this.parseExport()
    if (this.is('ident', 'const') || this.is('ident', 'let') || this.is('ident', 'var')) {
      const stmt = this.parseVar()
      this.semi()
      return stmt
    }
    if (
      this.is('ident', 'function') ||
      (this.is('ident', 'async') &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'function')
    )
      return this.parseFnStmt()
    if (this.is('ident', 'class')) return this.parseClass()
    if (this.eat('ident', 'if')) {
      this.expect('punct', '(')
      const test = this.parseExpr()
      this.expect('punct', ')')
      const consequent = this.parseStmt()
      const alternate = this.eat('ident', 'else') ? this.parseStmt() : undefined
      return { ...(alternate ? { alternate } : {}), consequent, kind: 'if', test }
    }
    if (this.eat('ident', 'while')) {
      this.expect('punct', '(')
      const test = this.parseExpr()
      this.expect('punct', ')')
      return { body: this.parseStmt(), kind: 'while', test }
    }
    if (this.eat('ident', 'do')) {
      const body = this.parseStmt()
      this.expect('ident', 'while')
      this.expect('punct', '(')
      const test = this.parseExpr()
      this.expect('punct', ')')
      this.semi()
      return { body, kind: 'doWhile', test }
    }
    if (this.eat('ident', 'for')) return this.parseFor()
    if (this.eat('ident', 'switch')) return this.parseSwitch()
    if (this.eat('ident', 'try')) return this.parseTry()
    if (this.eat('ident', 'return')) {
      if (this.is('punct', ';') || this.is('punct', '}') || this.is('eof')) {
        this.semi()
        return { kind: 'return' }
      }
      const arg = this.parseExpr()
      this.semi()
      return { arg, kind: 'return' }
    }
    if (this.eat('ident', 'throw')) {
      const arg = this.parseExpr()
      this.semi()
      return { arg, kind: 'throw' }
    }
    if (this.eat('ident', 'break')) {
      this.semi()
      return { kind: 'break' }
    }
    if (this.eat('ident', 'continue')) {
      this.semi()
      return { kind: 'continue' }
    }
    const expr = this.parseExpr()
    this.semi()
    return { expr, kind: 'expr' }
  }
  private parseBlock(): Stmt[] {
    this.expect('punct', '{')
    const body: Stmt[] = []
    while (!this.is('punct', '}') && !this.is('eof')) body.push(this.parseStmt())
    this.expect('punct', '}')
    return body
  }
  private parseImport(): Stmt {
    this.expect('ident', 'import')
    if (this.is('string')) {
      const source = this.next().value
      this.semi()
      return { kind: 'import', named: [], source }
    }
    let defaultName: string | undefined
    let namespace: string | undefined
    const named: { imported: string; local: string }[] = []
    if (this.is('ident')) {
      defaultName = this.next().value
      this.eat('punct', ',')
    }
    if (this.eat('punct', '*')) {
      this.expect('ident', 'as')
      namespace = this.expect('ident').value
    } else if (this.eat('punct', '{')) {
      while (!this.is('punct', '}') && !this.is('eof')) {
        const imported = this.expect('ident').value
        const local = this.eat('ident', 'as') ? this.expect('ident').value : imported
        named.push({ imported, local })
        this.eat('punct', ',')
      }
      this.expect('punct', '}')
    }
    this.expect('ident', 'from')
    const source = this.expect('string').value
    this.semi()
    return {
      ...(defaultName ? { defaultName } : {}),
      kind: 'import',
      named,
      ...(namespace ? { namespace } : {}),
      source,
    }
  }
  private parseExport(): Stmt {
    this.expect('ident', 'export')
    if (this.eat('ident', 'default')) {
      if (
        this.is('ident', 'function') ||
        (this.is('ident', 'async') && this.peek(1).value === 'function')
      )
        return { expr: this.parseFnExpr(), kind: 'exportDefault' }
      const expr = this.parseAssign()
      this.semi()
      return { expr, kind: 'exportDefault' }
    }
    if (this.eat('punct', '{')) {
      const named: { exported: string; local: string }[] = []
      while (!this.is('punct', '}') && !this.is('eof')) {
        const local = this.expect('ident').value
        const exported = this.eat('ident', 'as') ? this.expect('ident').value : local
        named.push({ exported, local })
        this.eat('punct', ',')
      }
      this.expect('punct', '}')
      const source = this.eat('ident', 'from') ? this.expect('string').value : undefined
      this.semi()
      return { kind: 'export', named, ...(source ? { source } : {}) }
    }
    return { decl: this.parseStmt(), kind: 'export' }
  }
  private parseVar(): Extract<Stmt, { kind: 'var' }> {
    const varKind = this.next().value as 'const' | 'let' | 'var'
    const decls: { init?: Expr; pattern: Pattern }[] = []
    do {
      const pattern = this.parsePattern()
      const init = this.eat('punct', '=') ? this.parseAssign() : undefined
      decls.push({ ...(init ? { init } : {}), pattern })
    } while (this.eat('punct', ','))
    return { decls, kind: 'var', varKind }
  }
  private parsePattern(): Pattern {
    if (this.eat('punct', '[')) {
      const items: { default?: Expr; pattern: Pattern; rest?: boolean }[] = []
      while (!this.is('punct', ']') && !this.is('eof')) {
        if (this.is('punct', ',')) {
          items.push({ pattern: { kind: 'ident', name: '_' } })
          this.next()
          continue
        }
        const rest = this.eat('punct', '...')
        const pattern = this.parsePattern()
        const def = this.eat('punct', '=') ? this.parseAssign() : undefined
        items.push({ ...(def ? { default: def } : {}), pattern, ...(rest ? { rest: true } : {}) })
        this.eat('punct', ',')
      }
      this.expect('punct', ']')
      return { items, kind: 'array' }
    }
    if (this.eat('punct', '{')) {
      const props: { default?: Expr; key: string; pattern: Pattern }[] = []
      let rest: string | undefined
      while (!this.is('punct', '}') && !this.is('eof')) {
        if (this.eat('punct', '...')) {
          rest = this.expect('ident').value
          this.eat('punct', ',')
          break
        }
        const key = this.next().value
        const pattern = this.eat('punct', ':')
          ? this.parsePattern()
          : ({ kind: 'ident', name: key } as Pattern)
        const def = this.eat('punct', '=') ? this.parseAssign() : undefined
        props.push({ ...(def ? { default: def } : {}), key, pattern })
        this.eat('punct', ',')
      }
      this.expect('punct', '}')
      return { kind: 'object', props, ...(rest ? { rest } : {}) }
    }
    return { kind: 'ident', name: this.expect('ident').value }
  }
  private parseParams(): { default?: Expr; pattern: Pattern; rest?: boolean }[] {
    this.expect('punct', '(')
    const params: { default?: Expr; pattern: Pattern; rest?: boolean }[] = []
    while (!this.is('punct', ')') && !this.is('eof')) {
      const rest = this.eat('punct', '...')
      const pattern = this.parsePattern()
      const def = this.eat('punct', '=') ? this.parseAssign() : undefined
      params.push({ ...(def ? { default: def } : {}), pattern, ...(rest ? { rest: true } : {}) })
      this.eat('punct', ',')
    }
    this.expect('punct', ')')
    return params
  }
  private parseFnStmt(): Stmt {
    const isAsync = this.eat('ident', 'async')
    this.expect('ident', 'function')
    const name = this.expect('ident').value
    const params = this.parseParams()
    return { async: isAsync, body: this.parseBlock(), kind: 'fn', name, params }
  }
  private parseFnExpr(): Extract<Expr, { kind: 'fn' }> {
    const isAsync = this.eat('ident', 'async')
    this.expect('ident', 'function')
    const name = this.is('ident') ? this.next().value : undefined
    const params = this.parseParams()
    return {
      async: isAsync,
      body: this.parseBlock(),
      kind: 'fn',
      ...(name ? { name } : {}),
      params,
    }
  }
  private parseClass(): Stmt {
    this.expect('ident', 'class')
    const name = this.expect('ident').value
    const superClass = this.eat('ident', 'extends') ? this.parseLeftHand() : undefined
    this.expect('punct', '{')
    const methods: Extract<Stmt, { kind: 'class' }>['methods'] = []
    while (!this.is('punct', '}') && !this.is('eof')) {
      if (this.eat('punct', ';')) continue
      const isStatic = this.eat('ident', 'static')
      const isAsync = this.is('ident', 'async') && this.peek(1).value !== '('
      if (isAsync) this.next()
      const methodName = this.next().value
      const params = this.parseParams()
      methods.push({
        async: isAsync,
        body: this.parseBlock(),
        name: methodName,
        params,
        ...(isStatic ? { static: true } : {}),
      })
    }
    this.expect('punct', '}')
    return { kind: 'class', methods, name, ...(superClass ? { superClass } : {}) }
  }
  private parseFor(): Stmt {
    const isAwait = this.eat('ident', 'await')
    this.expect('punct', '(')
    if (this.is('ident', 'const') || this.is('ident', 'let') || this.is('ident', 'var')) {
      const saved = this.pos
      const varKind = this.next().value as 'const' | 'let' | 'var'
      const pattern = this.parsePattern()
      if (this.is('ident', 'of') || this.is('ident', 'in')) {
        const mode = this.next().value as 'in' | 'of'
        const right = this.parseExpr()
        this.expect('punct', ')')
        return {
          ...(isAwait ? { await: true } : {}),
          body: this.parseStmt(),
          kind: 'forOf',
          mode,
          pattern,
          right,
          varKind,
        }
      }
      this.pos = saved
      const init = this.parseVar()
      this.expect('punct', ';')
      const test = this.is('punct', ';') ? undefined : this.parseExpr()
      this.expect('punct', ';')
      const update = this.is('punct', ')') ? undefined : this.parseExpr()
      this.expect('punct', ')')
      return {
        body: this.parseStmt(),
        init,
        kind: 'for',
        ...(test ? { test } : {}),
        ...(update ? { update } : {}),
      }
    }
    const init = this.is('punct', ';') ? undefined : this.parseExpr()
    this.expect('punct', ';')
    const test = this.is('punct', ';') ? undefined : this.parseExpr()
    this.expect('punct', ';')
    const update = this.is('punct', ')') ? undefined : this.parseExpr()
    this.expect('punct', ')')
    return {
      body: this.parseStmt(),
      ...(init ? { init } : {}),
      kind: 'for',
      ...(test ? { test } : {}),
      ...(update ? { update } : {}),
    }
  }
  private parseSwitch(): Stmt {
    this.expect('punct', '(')
    const discriminant = this.parseExpr()
    this.expect('punct', ')')
    this.expect('punct', '{')
    const cases: { body: Stmt[]; test?: Expr }[] = []
    while (!this.is('punct', '}') && !this.is('eof')) {
      let test: Expr | undefined
      if (this.eat('ident', 'case')) {
        test = this.parseExpr()
        this.expect('punct', ':')
      } else {
        this.expect('ident', 'default')
        this.expect('punct', ':')
      }
      const body: Stmt[] = []
      while (
        !this.is('ident', 'case') &&
        !this.is('ident', 'default') &&
        !this.is('punct', '}') &&
        !this.is('eof')
      )
        body.push(this.parseStmt())
      cases.push({ body, ...(test ? { test } : {}) })
    }
    this.expect('punct', '}')
    return { cases, discriminant, kind: 'switch' }
  }
  private parseTry(): Stmt {
    const block = this.parseBlock()
    let catchParam: Pattern | undefined
    let catchBody: Stmt[] | undefined
    let finallyBody: Stmt[] | undefined
    if (this.eat('ident', 'catch')) {
      if (this.eat('punct', '(')) {
        catchParam = this.parsePattern()
        this.expect('punct', ')')
      }
      catchBody = this.parseBlock()
    }
    if (this.eat('ident', 'finally')) finallyBody = this.parseBlock()
    return {
      block,
      ...(catchBody ? { catchBody } : {}),
      ...(catchParam ? { catchParam } : {}),
      ...(finallyBody ? { finallyBody } : {}),
      kind: 'try',
    }
  }
  parseExpr(): Expr {
    const first = this.parseAssign()
    if (!this.is('punct', ',')) return first
    const exprs = [first]
    while (this.eat('punct', ',')) exprs.push(this.parseAssign())
    return { exprs, kind: 'seq' }
  }
  private tryArrow(): Expr | undefined {
    const saved = this.pos
    const isAsync = this.eat('ident', 'async')
    if (this.is('ident') && this.peek(1).kind === 'punct' && this.peek(1).value === '=>') {
      const name = this.next().value
      this.next()
      return {
        async: isAsync,
        body: this.is('punct', '{') ? this.parseBlock() : this.parseAssign(),
        kind: 'fn',
        params: [{ pattern: { kind: 'ident', name } }],
      }
    }
    if (this.is('punct', '(')) {
      let params: { default?: Expr; pattern: Pattern; rest?: boolean }[] | undefined
      try {
        params = this.parseParams()
      } catch {
        params = undefined
      }
      if (params && this.eat('punct', '=>'))
        return {
          async: isAsync,
          body: this.is('punct', '{') ? this.parseBlock() : this.parseAssign(),
          kind: 'fn',
          params,
        }
    }
    this.pos = saved
    return undefined
  }
  private parseAssign(): Expr {
    const arrow = this.tryArrow()
    if (arrow) return arrow
    const left = this.parseCond()
    const op = this.peek()
    if (
      op.kind === 'punct' &&
      ['=', '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^='].includes(
        op.value,
      )
    ) {
      this.next()
      return { kind: 'assign', left, op: op.value, right: this.parseAssign() }
    }
    return left
  }
  private parseCond(): Expr {
    const test = this.parseNullish()
    if (!this.eat('punct', '?')) return test
    const consequent = this.parseAssign()
    this.expect('punct', ':')
    return { alternate: this.parseAssign(), consequent, kind: 'cond', test }
  }
  private parseNullish(): Expr {
    let left = this.parseOr()
    while (this.eat('punct', '??'))
      left = { kind: 'logical', left, op: '??', right: this.parseOr() }
    return left
  }
  private parseOr(): Expr {
    let left = this.parseAnd()
    while (this.eat('punct', '||'))
      left = { kind: 'logical', left, op: '||', right: this.parseAnd() }
    return left
  }
  private parseAnd(): Expr {
    let left = this.parseBitOr()
    while (this.eat('punct', '&&'))
      left = { kind: 'logical', left, op: '&&', right: this.parseBitOr() }
    return left
  }
  private parseBitOr(): Expr {
    let left = this.parseBitXor()
    while (this.eat('punct', '|'))
      left = { kind: 'binary', left, op: '|', right: this.parseBitXor() }
    return left
  }
  private parseBitXor(): Expr {
    let left = this.parseBitAnd()
    while (this.eat('punct', '^'))
      left = { kind: 'binary', left, op: '^', right: this.parseBitAnd() }
    return left
  }
  private parseBitAnd(): Expr {
    let left = this.parseEq()
    while (this.eat('punct', '&')) left = { kind: 'binary', left, op: '&', right: this.parseEq() }
    return left
  }
  private parseEq(): Expr {
    let left = this.parseRel()
    while (
      this.is('punct', '===') ||
      this.is('punct', '!==') ||
      this.is('punct', '==') ||
      this.is('punct', '!=')
    )
      left = { kind: 'binary', left, op: this.next().value, right: this.parseRel() }
    return left
  }
  private parseRel(): Expr {
    let left = this.parseShift()
    while (
      this.is('punct', '<') ||
      this.is('punct', '<=') ||
      this.is('punct', '>') ||
      this.is('punct', '>=') ||
      this.is('ident', 'in') ||
      this.is('ident', 'instanceof')
    )
      left = { kind: 'binary', left, op: this.next().value, right: this.parseShift() }
    return left
  }
  private parseShift(): Expr {
    let left = this.parseAdd()
    while (this.is('punct', '<<') || this.is('punct', '>>') || this.is('punct', '>>>'))
      left = { kind: 'binary', left, op: this.next().value, right: this.parseAdd() }
    return left
  }
  private parseAdd(): Expr {
    let left = this.parseMul()
    while (this.is('punct', '+') || this.is('punct', '-'))
      left = { kind: 'binary', left, op: this.next().value, right: this.parseMul() }
    return left
  }
  private parseMul(): Expr {
    let left = this.parseExp()
    while (this.is('punct', '*') || this.is('punct', '/') || this.is('punct', '%'))
      left = { kind: 'binary', left, op: this.next().value, right: this.parseExp() }
    return left
  }
  private parseExp(): Expr {
    const left = this.parseUnary()
    if (this.eat('punct', '**')) return { kind: 'binary', left, op: '**', right: this.parseExp() }
    return left
  }
  private parseUnary(): Expr {
    if (this.eat('ident', 'await')) return { arg: this.parseUnary(), kind: 'await' }
    if (
      this.is('punct', '!') ||
      this.is('punct', '-') ||
      this.is('punct', '+') ||
      this.is('punct', '~') ||
      this.is('ident', 'typeof') ||
      this.is('ident', 'void') ||
      this.is('ident', 'delete')
    ) {
      const op = this.next().value
      return { arg: this.parseUnary(), kind: 'unary', op }
    }
    if (this.is('punct', '++') || this.is('punct', '--')) {
      const op = this.next().value
      return { arg: this.parseUnary(), kind: 'update', op, prefix: true }
    }
    return this.parsePostfix()
  }
  private parsePostfix(): Expr {
    const expr = this.parseLeftHand()
    if (this.is('punct', '++') || this.is('punct', '--'))
      return { arg: expr, kind: 'update', op: this.next().value, prefix: false }
    return expr
  }
  private parseArgs(): { expr: Expr; spread?: boolean }[] {
    this.expect('punct', '(')
    const args: { expr: Expr; spread?: boolean }[] = []
    while (!this.is('punct', ')') && !this.is('eof')) {
      const spread = this.eat('punct', '...')
      args.push({ expr: this.parseAssign(), ...(spread ? { spread: true } : {}) })
      this.eat('punct', ',')
    }
    this.expect('punct', ')')
    return args
  }
  private parseLeftHand(): Expr {
    if (this.eat('ident', 'new')) {
      let callee = this.parsePrimary()
      while (this.is('punct', '.') || this.is('punct', '[')) {
        if (this.eat('punct', '.'))
          callee = {
            computed: false,
            kind: 'member',
            object: callee,
            optional: false,
            property: this.next().value,
          }
        else {
          this.next()
          const property = this.parseExpr()
          this.expect('punct', ']')
          callee = { computed: true, kind: 'member', object: callee, optional: false, property }
        }
      }
      const args = this.is('punct', '(') ? this.parseArgs() : []
      return this.parseCalls({ args, callee, kind: 'new' })
    }
    return this.parseCalls(this.parsePrimary())
  }
  private parseCalls(base: Expr): Expr {
    let expr = base
    for (;;) {
      if (this.eat('punct', '?.')) {
        if (this.is('punct', '('))
          expr = { args: this.parseArgs(), callee: expr, kind: 'call', optional: true }
        else if (this.eat('punct', '[')) {
          const property = this.parseExpr()
          this.expect('punct', ']')
          expr = { computed: true, kind: 'member', object: expr, optional: true, property }
        } else
          expr = {
            computed: false,
            kind: 'member',
            object: expr,
            optional: true,
            property: this.next().value,
          }
        continue
      }
      if (this.eat('punct', '.')) {
        expr = {
          computed: false,
          kind: 'member',
          object: expr,
          optional: false,
          property: this.next().value,
        }
        continue
      }
      if (this.eat('punct', '[')) {
        const property = this.parseExpr()
        this.expect('punct', ']')
        expr = { computed: true, kind: 'member', object: expr, optional: false, property }
        continue
      }
      if (this.is('punct', '(')) {
        expr = { args: this.parseArgs(), callee: expr, kind: 'call', optional: false }
        continue
      }
      break
    }
    return expr
  }
  private parseTemplate(raw: string): Expr {
    const parts: (string | Expr)[] = []
    let i = 0
    let text = ''
    while (i < raw.length) {
      if (raw[i] === '\\') {
        i++
        const esc = raw[i++] ?? ''
        if (esc === 'n') text += '\n'
        else if (esc === 'r') text += '\r'
        else if (esc === 't') text += '\t'
        else text += esc
        continue
      }
      if (raw[i] === '$' && raw[i + 1] === '{') {
        if (text) {
          parts.push(text)
          text = ''
        }
        i += 2
        let depth = 1
        let sub = ''
        while (i < raw.length && depth > 0) {
          const c = raw[i]!
          if (c === '"' || c === "'") {
            const q = c
            sub += c
            i++
            while (i < raw.length && raw[i] !== q) {
              if (raw[i] === '\\') {
                sub += raw[i]! + (raw[i + 1] ?? '')
                i += 2
              } else sub += raw[i++]!
            }
            sub += raw[i++] ?? ''
            continue
          }
          if (c === '{') depth++
          else if (c === '}') {
            depth--
            if (depth === 0) {
              i++
              break
            }
          }
          sub += c
          i++
        }
        parts.push(new Parser(sub).parseExpr())
        continue
      }
      text += raw[i++]!
    }
    if (text) parts.push(text)
    return { kind: 'template', parts }
  }
  private parsePrimary(): Expr {
    const tok = this.peek()
    if (tok.kind === 'number') {
      this.next()
      return {
        kind: 'literal',
        value: tok.value.endsWith('n') ? BigInt(tok.value.slice(0, -1)) : Number(tok.value),
      }
    }
    if (tok.kind === 'string') {
      this.next()
      return { kind: 'literal', value: tok.value }
    }
    if (tok.kind === 'template') {
      this.next()
      return this.parseTemplate(tok.value)
    }
    if (tok.kind === 'regex') {
      this.next()
      const [pattern, flags] = JSON.parse(tok.value) as [string, string]
      return { flags, kind: 'regex', pattern }
    }
    if (tok.kind === 'ident') {
      if (tok.value === 'true') {
        this.next()
        return { kind: 'literal', value: true }
      }
      if (tok.value === 'false') {
        this.next()
        return { kind: 'literal', value: false }
      }
      if (tok.value === 'null') {
        this.next()
        return { kind: 'literal', value: null }
      }
      if (tok.value === 'undefined') {
        this.next()
        return { kind: 'literal', value: undefined }
      }
      if (tok.value === 'this') {
        this.next()
        return { kind: 'this' }
      }
      if (tok.value === 'import' && this.peek(1).value === '(') {
        this.next()
        this.expect('punct', '(')
        const arg = this.parseAssign()
        this.expect('punct', ')')
        return { arg, kind: 'import' }
      }
      if (
        tok.value === 'function' ||
        (tok.value === 'async' &&
          this.peek(1).kind === 'ident' &&
          this.peek(1).value === 'function')
      )
        return this.parseFnExpr()
      this.next()
      return { kind: 'ident', name: tok.value }
    }
    if (this.eat('punct', '(')) {
      const expr = this.parseExpr()
      this.expect('punct', ')')
      return expr
    }
    if (this.eat('punct', '[')) {
      const items: { expr: Expr; spread?: boolean }[] = []
      while (!this.is('punct', ']') && !this.is('eof')) {
        if (this.eat('punct', ',')) {
          items.push({ expr: { kind: 'literal', value: undefined } })
          continue
        }
        const spread = this.eat('punct', '...')
        items.push({ expr: this.parseAssign(), ...(spread ? { spread: true } : {}) })
        this.eat('punct', ',')
      }
      this.expect('punct', ']')
      return { items, kind: 'array' }
    }
    if (this.eat('punct', '{')) {
      const props: Extract<Expr, { kind: 'object' }>['props'] = []
      while (!this.is('punct', '}') && !this.is('eof')) {
        if (this.eat('punct', '...')) {
          props.push({ expr: this.parseAssign(), kind: 'spread' })
          this.eat('punct', ',')
          continue
        }
        const isAsync =
          this.is('ident', 'async') &&
          this.peek(1).value !== ':' &&
          this.peek(1).value !== ',' &&
          this.peek(1).value !== '}' &&
          this.peek(1).value !== '('
        if (isAsync) this.next()
        let computed = false
        let key: Expr | string
        if (this.eat('punct', '[')) {
          computed = true
          key = this.parseAssign()
          this.expect('punct', ']')
        } else key = this.next().value
        if (this.is('punct', '(')) {
          const params = this.parseParams()
          props.push({
            ...(computed ? { computed: true } : {}),
            key,
            kind: 'prop',
            value: { async: isAsync, body: this.parseBlock(), kind: 'fn', params },
          })
        } else if (this.eat('punct', ':'))
          props.push({
            ...(computed ? { computed: true } : {}),
            key,
            kind: 'prop',
            value: this.parseAssign(),
          })
        else if (typeof key === 'string')
          props.push({ key, kind: 'prop', value: { kind: 'ident', name: key } })
        this.eat('punct', ',')
      }
      this.expect('punct', '}')
      return { kind: 'object', props }
    }
    throw new RuntimeError('unexpected token ' + JSON.stringify(tok.value || tok.kind))
  }
}

type Env = {
  parent: Env | null
  thisVal?: unknown
  vars: Map<string, { const: boolean; value: unknown }>
}
type Signal = { kind: 'break' } | { kind: 'continue' } | { kind: 'return'; value: unknown }
function envGet(env: Env, name: string): { found: boolean; value: unknown } {
  let cur: Env | null = env
  while (cur) {
    const e = cur.vars.get(name)
    if (e) return { found: true, value: e.value }
    cur = cur.parent
  }
  return { found: false, value: undefined }
}
function envSet(env: Env, name: string, value: unknown): void {
  let cur: Env | null = env
  while (cur) {
    const e = cur.vars.get(name)
    if (e) {
      if (e.const) throw new TypeError('Assignment to constant variable: ' + name)
      e.value = value
      return
    }
    cur = cur.parent
  }
  let root = env
  while (root.parent) root = root.parent
  root.vars.set(name, { const: false, value })
}
function envThis(env: Env): unknown {
  let cur: Env | null = env
  while (cur) {
    if ('thisVal' in cur) return cur.thisVal
    cur = cur.parent
  }
  return undefined
}

function applyBinary(op: string, a: unknown, b: unknown): unknown {
  const x = a as number
  const y = b as number
  switch (op) {
    case '+':
      return (a as string) + (b as string)
    case '-':
      return x - y
    case '*':
      return x * y
    case '/':
      return x / y
    case '%':
      return x % y
    case '**':
      return x ** y
    case '<':
      return x < y
    case '<=':
      return x <= y
    case '>':
      return x > y
    case '>=':
      return x >= y
    case '==':
      return a == b
    case '!=':
      return a != b
    case '===':
      return a === b
    case '!==':
      return a !== b
    case '&':
      return x & y
    case '|':
      return x | y
    case '^':
      return x ^ y
    case '<<':
      return x << y
    case '>>':
      return x >> y
    case '>>>':
      return x >>> y
    case 'in':
      return (a as string) in (b as object)
    case 'instanceof':
      return a instanceof (b as new (...args: unknown[]) => unknown)
    default:
      throw new RuntimeError('unsupported operator: ' + op)
  }
}

export async function execute(
  source: string,
  options: ExecuteOptions = {},
): Promise<{ exports: Record<string, unknown>; value: unknown }> {
  const program = new Parser(source).parseProgram()
  const exportsObj: Record<string, unknown> = {}
  const maxSteps = options.maxSteps ?? 500_000
  const filename = options.filename ?? '<eval>'
  let steps = 0
  const tick = () => {
    if (++steps > maxSteps) throw new RuntimeError('JavaScript execution step limit exceeded')
  }
  const rootEnv: Env = { parent: null, thisVal: options.globals?.['globalThis'], vars: new Map() }
  const builtins: Record<string, unknown> = {
    Array,
    BigInt,
    Boolean,
    Date,
    Error,
    Infinity,
    JSON,
    Map,
    Math,
    NaN,
    Number,
    Object,
    Promise,
    RangeError,
    ReferenceError,
    RegExp,
    Set,
    String,
    Symbol,
    SyntaxError,
    TypeError,
    URIError,
    URL,
    URLSearchParams,
    Uint8Array,
    decodeURIComponent,
    encodeURIComponent,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    structuredClone,
    undefined,
    ...options.globals,
  }
  for (const [k, v] of Object.entries(builtins)) rootEnv.vars.set(k, { const: false, value: v })

  const bindPatternSync = (
    env: Env,
    pattern: Pattern,
    value: unknown,
    isConst: boolean,
    declare: boolean,
  ): void => {
    if (pattern.kind === 'ident') {
      if (declare) env.vars.set(pattern.name, { const: isConst, value })
      else envSet(env, pattern.name, value)
      return
    }
    if (pattern.kind === 'array') {
      const arr = Array.isArray(value) ? value : [...(value as Iterable<unknown>)]
      for (let i = 0; i < pattern.items.length; i++) {
        const item = pattern.items[i]!
        if (item.rest) {
          bindPatternSync(env, item.pattern, arr.slice(i), isConst, declare)
          break
        }
        let v = arr[i]
        if (v === undefined && item.default) v = evalExprSync(env, item.default)
        bindPatternSync(env, item.pattern, v, isConst, declare)
      }
      return
    }
    const obj = (value ?? {}) as Record<string, unknown>
    const used = new Set<string>()
    for (const prop of pattern.props) {
      used.add(prop.key)
      let v = obj[prop.key]
      if (v === undefined && prop.default) v = evalExprSync(env, prop.default)
      bindPatternSync(env, prop.pattern, v, isConst, declare)
    }
    if (pattern.rest) {
      const restObj: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj)) if (!used.has(k)) restObj[k] = v
      if (declare) env.vars.set(pattern.rest, { const: isConst, value: restObj })
      else envSet(env, pattern.rest, restObj)
    }
  }

  const evalBlockSync = (env: Env, stmts: Stmt[]): Signal | undefined => {
    for (const stmt of stmts)
      if (stmt.kind === 'fn') env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
    for (const stmt of stmts) {
      const sig = evalStmtSync(env, stmt)
      if (sig) return sig
    }
    return undefined
  }

  const evalStmtSync = (env: Env, stmt: Stmt): Signal | undefined => {
    tick()
    switch (stmt.kind) {
      case 'empty':
        return undefined
      case 'block':
        return evalBlockSync({ parent: env, vars: new Map() }, stmt.body)
      case 'expr':
        evalExprSync(env, stmt.expr)
        return undefined
      case 'var':
        for (const d of stmt.decls)
          bindPatternSync(
            env,
            d.pattern,
            d.init ? evalExprSync(env, d.init) : undefined,
            stmt.varKind === 'const',
            true,
          )
        return undefined
      case 'fn':
        env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
        return undefined
      case 'if':
        if (evalExprSync(env, stmt.test)) return evalStmtSync(env, stmt.consequent)
        if (stmt.alternate) return evalStmtSync(env, stmt.alternate)
        return undefined
      case 'while':
        while (evalExprSync(env, stmt.test)) {
          tick()
          const sig = evalStmtSync(env, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
        }
        return undefined
      case 'doWhile':
        do {
          tick()
          const sig = evalStmtSync(env, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
        } while (evalExprSync(env, stmt.test))
        return undefined
      case 'for': {
        const loopEnv: Env = { parent: env, vars: new Map() }
        if (stmt.init) {
          if ('varKind' in stmt.init) evalStmtSync(loopEnv, stmt.init)
          else evalExprSync(loopEnv, stmt.init as Expr)
        }
        for (;;) {
          tick()
          if (stmt.test && !evalExprSync(loopEnv, stmt.test)) break
          const sig = evalStmtSync(loopEnv, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
          if (stmt.update) evalExprSync(loopEnv, stmt.update)
        }
        return undefined
      }
      case 'forOf': {
        const target = evalExprSync(env, stmt.right)
        const items: unknown[] =
          stmt.mode === 'in'
            ? Object.keys((target ?? {}) as Record<string, unknown>)
            : [...(target as Iterable<unknown>)]
        for (const item of items) {
          tick()
          const iterEnv: Env = { parent: env, vars: new Map() }
          bindPatternSync(iterEnv, stmt.pattern, item, stmt.varKind === 'const', true)
          const sig = evalStmtSync(iterEnv, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
        }
        return undefined
      }
      case 'switch': {
        const val = evalExprSync(env, stmt.discriminant)
        let matched = false
        for (const c of stmt.cases) {
          if (!matched) {
            if (!c.test) matched = true
            else if (evalExprSync(env, c.test) === val) matched = true
          }
          if (matched) {
            const sig = evalBlockSync({ parent: env, vars: new Map() }, c.body)
            if (sig?.kind === 'break') break
            if (sig) return sig
          }
        }
        return undefined
      }
      case 'try': {
        let sig: Signal | undefined
        try {
          sig = evalBlockSync({ parent: env, vars: new Map() }, stmt.block)
        } catch (err) {
          if (stmt.catchBody) {
            const catchEnv: Env = { parent: env, vars: new Map() }
            if (stmt.catchParam) bindPatternSync(catchEnv, stmt.catchParam, err, false, true)
            sig = evalBlockSync(catchEnv, stmt.catchBody)
          } else {
            if (stmt.finallyBody) evalBlockSync({ parent: env, vars: new Map() }, stmt.finallyBody)
            throw err
          }
        }
        if (stmt.finallyBody) {
          const finSig = evalBlockSync({ parent: env, vars: new Map() }, stmt.finallyBody)
          if (finSig) return finSig
        }
        return sig
      }
      case 'return':
        return { kind: 'return', value: stmt.arg ? evalExprSync(env, stmt.arg) : undefined }
      case 'throw':
        throw evalExprSync(env, stmt.arg)
      case 'break':
        return { kind: 'break' }
      case 'continue':
        return { kind: 'continue' }
      default:
        throw new RuntimeError('async statement inside synchronous function')
    }
  }

  const assignToSync = (env: Env, left: Expr | Pattern, op: string, right: Expr): unknown => {
    if (left.kind === 'ident') {
      if (op === '=') {
        const v = evalExprSync(env, right)
        envSet(env, left.name, v)
        return v
      }
      const cur = envGet(env, left.name).value
      if (op === '&&=') return cur ? assignToSync(env, left, '=', right) : cur
      if (op === '||=') return cur ? cur : assignToSync(env, left, '=', right)
      if (op === '??=') return cur ?? assignToSync(env, left, '=', right)
      const next = applyBinary(op.slice(0, -1), cur, evalExprSync(env, right))
      envSet(env, left.name, next)
      return next
    }
    if (left.kind === 'member') {
      const obj = evalExprSync(env, left.object) as Record<string, unknown>
      const key = left.computed
        ? String(evalExprSync(env, left.property as Expr))
        : (left.property as string)
      if (op === '=') {
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      const cur = obj[key]
      if (op === '&&=') {
        if (!cur) return cur
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      if (op === '||=') {
        if (cur) return cur
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      if (op === '??=') {
        if (cur !== null && cur !== undefined) return cur
        const v = evalExprSync(env, right)
        obj[key] = v
        return v
      }
      const next = applyBinary(op.slice(0, -1), cur, evalExprSync(env, right))
      obj[key] = next
      return next
    }
    throw new RuntimeError('invalid assignment target')
  }

  const evalExprSync = (env: Env, expr: Expr): unknown => {
    tick()
    switch (expr.kind) {
      case 'literal':
        return expr.value
      case 'regex':
        return new RegExp(expr.pattern, expr.flags)
      case 'template':
        return expr.parts
          .map((p) => (typeof p === 'string' ? p : String(evalExprSync(env, p))))
          .join('')
      case 'this':
        return envThis(env)
      case 'ident': {
        const found = envGet(env, expr.name)
        if (found.found) return found.value
        const g = options.globals?.['window'] as Record<string, unknown> | undefined
        if (g && expr.name in g) return g[expr.name]
        throw new ReferenceError(expr.name + ' is not defined')
      }
      case 'array': {
        const out: unknown[] = []
        for (const item of expr.items) {
          const v = evalExprSync(env, item.expr)
          if (item.spread) out.push(...(v as Iterable<unknown>))
          else out.push(v)
        }
        return out
      }
      case 'object': {
        const out: Record<string, unknown> = {}
        for (const p of expr.props) {
          if (p.kind === 'spread') Object.assign(out, evalExprSync(env, p.expr))
          else {
            const key = p.computed ? String(evalExprSync(env, p.key as Expr)) : (p.key as string)
            out[key] = evalExprSync(env, p.value)
          }
        }
        return out
      }
      case 'fn':
        return makeFn(env, expr)
      case 'member': {
        const obj = evalExprSync(env, expr.object)
        if (obj === null || obj === undefined) {
          if (expr.optional) return undefined
          throw new TypeError('cannot read property of ' + String(obj))
        }
        const key = expr.computed
          ? String(evalExprSync(env, expr.property as Expr))
          : (expr.property as string)
        return (obj as Record<string, unknown>)[key]
      }
      case 'call': {
        let thisArg: unknown = undefined
        let fn: unknown
        if (expr.callee.kind === 'member') {
          const obj = evalExprSync(env, expr.callee.object)
          if (obj === null || obj === undefined) {
            if (expr.callee.optional || expr.optional) return undefined
            throw new TypeError('cannot call method on ' + String(obj))
          }
          const key = expr.callee.computed
            ? String(evalExprSync(env, expr.callee.property as Expr))
            : (expr.callee.property as string)
          thisArg = obj
          fn = (obj as Record<string, unknown>)[key]
        } else fn = evalExprSync(env, expr.callee)
        if ((fn === null || fn === undefined) && expr.optional) return undefined
        if (typeof fn !== 'function') throw new TypeError(String(fn) + ' is not a function')
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = evalExprSync(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return (fn as (...a: unknown[]) => unknown).apply(thisArg, args)
      }
      case 'new': {
        const ctor = evalExprSync(env, expr.callee) as new (...a: unknown[]) => unknown
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = evalExprSync(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return new ctor(...args)
      }
      case 'unary': {
        if (expr.op === 'typeof') {
          if (expr.arg.kind === 'ident') {
            const found = envGet(env, expr.arg.name)
            if (!found.found) {
              const g = options.globals?.['window'] as Record<string, unknown> | undefined
              return g && expr.arg.name in g ? typeof g[expr.arg.name] : 'undefined'
            }
            return typeof found.value
          }
          return typeof evalExprSync(env, expr.arg)
        }
        if (expr.op === 'delete' && expr.arg.kind === 'member') {
          const obj = evalExprSync(env, expr.arg.object) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(evalExprSync(env, expr.arg.property as Expr))
            : (expr.arg.property as string)
          return delete obj[key]
        }
        const v = evalExprSync(env, expr.arg)
        if (expr.op === '!') return !v
        if (expr.op === '-') return -(v as number)
        if (expr.op === '+') return +(v as number)
        if (expr.op === '~') return ~(v as number)
        if (expr.op === 'void') return undefined
        return v
      }
      case 'update': {
        const delta = expr.op === '++' ? 1 : -1
        if (expr.arg.kind === 'ident') {
          const cur = Number(envGet(env, expr.arg.name).value)
          const next = cur + delta
          envSet(env, expr.arg.name, next)
          return expr.prefix ? next : cur
        }
        if (expr.arg.kind === 'member') {
          const obj = evalExprSync(env, expr.arg.object) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(evalExprSync(env, expr.arg.property as Expr))
            : (expr.arg.property as string)
          const cur = Number(obj[key])
          const next = cur + delta
          obj[key] = next
          return expr.prefix ? next : cur
        }
        throw new RuntimeError('invalid update target')
      }
      case 'binary':
        return applyBinary(expr.op, evalExprSync(env, expr.left), evalExprSync(env, expr.right))
      case 'logical': {
        const l = evalExprSync(env, expr.left)
        if (expr.op === '&&') return l ? evalExprSync(env, expr.right) : l
        if (expr.op === '||') return l ? l : evalExprSync(env, expr.right)
        return l !== null && l !== undefined ? l : evalExprSync(env, expr.right)
      }
      case 'cond':
        return evalExprSync(env, expr.test)
          ? evalExprSync(env, expr.consequent)
          : evalExprSync(env, expr.alternate)
      case 'assign':
        return assignToSync(env, expr.left, expr.op, expr.right)
      case 'seq': {
        let last: unknown
        for (const e of expr.exprs) last = evalExprSync(env, e)
        return last
      }
      default:
        throw new RuntimeError('await/import inside synchronous function')
    }
  }

  const bindPattern = async (
    env: Env,
    pattern: Pattern,
    value: unknown,
    isConst: boolean,
    declare: boolean,
  ): Promise<void> => {
    if (pattern.kind === 'ident') {
      if (declare) env.vars.set(pattern.name, { const: isConst, value })
      else envSet(env, pattern.name, value)
      return
    }
    if (pattern.kind === 'array') {
      const arr = Array.isArray(value) ? value : [...(value as Iterable<unknown>)]
      for (let i = 0; i < pattern.items.length; i++) {
        const item = pattern.items[i]!
        if (item.rest) {
          await bindPattern(env, item.pattern, arr.slice(i), isConst, declare)
          break
        }
        let v = arr[i]
        if (v === undefined && item.default) v = await evalExpr(env, item.default)
        await bindPattern(env, item.pattern, v, isConst, declare)
      }
      return
    }
    const obj = (value ?? {}) as Record<string, unknown>
    const used = new Set<string>()
    for (const prop of pattern.props) {
      used.add(prop.key)
      let v = obj[prop.key]
      if (v === undefined && prop.default) v = await evalExpr(env, prop.default)
      await bindPattern(env, prop.pattern, v, isConst, declare)
    }
    if (pattern.rest) {
      const restObj: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj)) if (!used.has(k)) restObj[k] = v
      if (declare) env.vars.set(pattern.rest, { const: isConst, value: restObj })
      else envSet(env, pattern.rest, restObj)
    }
  }

  const makeFn = (
    closure: Env,
    spec: {
      async: boolean
      body: Expr | Stmt[]
      name?: string
      params: { default?: Expr; pattern: Pattern; rest?: boolean }[]
    },
  ): ((...args: unknown[]) => unknown) => {
    if (spec.async) {
      const run = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
        const local: Env = { parent: closure, thisVal: this, vars: new Map() }
        local.vars.set('arguments', { const: false, value: args })
        if (spec.name) local.vars.set(spec.name, { const: true, value: run })
        for (let i = 0; i < spec.params.length; i++) {
          const param = spec.params[i]!
          if (param.rest) {
            await bindPattern(local, param.pattern, args.slice(i), false, true)
            break
          }
          let val = args[i]
          if (val === undefined && param.default) val = await evalExpr(local, param.default)
          await bindPattern(local, param.pattern, val, false, true)
        }
        if (!Array.isArray(spec.body)) return evalExpr(local, spec.body)
        const sig = await evalBlock(local, spec.body)
        return sig?.kind === 'return' ? sig.value : undefined
      }
      return run
    }
    const runSync = function (this: unknown, ...args: unknown[]): unknown {
      const local: Env = { parent: closure, thisVal: this, vars: new Map() }
      local.vars.set('arguments', { const: false, value: args })
      if (spec.name) local.vars.set(spec.name, { const: true, value: runSync })
      for (let i = 0; i < spec.params.length; i++) {
        const param = spec.params[i]!
        if (param.rest) {
          bindPatternSync(local, param.pattern, args.slice(i), false, true)
          break
        }
        let val = args[i]
        if (val === undefined && param.default) val = evalExprSync(local, param.default)
        bindPatternSync(local, param.pattern, val, false, true)
      }
      if (!Array.isArray(spec.body)) return evalExprSync(local, spec.body)
      const sig = evalBlockSync(local, spec.body)
      return sig?.kind === 'return' ? sig.value : undefined
    }
    return runSync
  }

  const evalBlock = async (env: Env, stmts: Stmt[]): Promise<Signal | undefined> => {
    for (const stmt of stmts)
      if (stmt.kind === 'fn') env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
    for (const stmt of stmts) {
      const sig = await evalStmt(env, stmt)
      if (sig) return sig
    }
    return undefined
  }

  let lastValue: unknown = undefined
  const evalStmt = async (env: Env, stmt: Stmt): Promise<Signal | undefined> => {
    tick()
    switch (stmt.kind) {
      case 'empty':
        return undefined
      case 'block':
        return evalBlock({ parent: env, vars: new Map() }, stmt.body)
      case 'expr':
        lastValue = await evalExpr(env, stmt.expr)
        return undefined
      case 'var':
        for (const decl of stmt.decls) {
          const val = decl.init ? await evalExpr(env, decl.init) : undefined
          await bindPattern(env, decl.pattern, val, stmt.varKind === 'const', true)
        }
        return undefined
      case 'fn':
        env.vars.set(stmt.name, { const: false, value: makeFn(env, stmt) })
        return undefined
      case 'class': {
        const superCtor = stmt.superClass
          ? ((await evalExpr(env, stmt.superClass)) as new (
              ...a: unknown[]
            ) => Record<string, unknown>)
          : undefined
        const ctorSpec = stmt.methods.find((m) => m.name === 'constructor' && !m.static)
        const ctor = function (this: Record<string, unknown>, ...args: unknown[]) {
          const obj = superCtor ? new superCtor(...args) : this
          for (const method of stmt.methods) {
            if (method.static || method.name === 'constructor') continue
            obj[method.name] = makeFn(env, method)
          }
          if (ctorSpec) void makeFn(env, ctorSpec).apply(obj, args)
          return obj
        } as unknown as Record<string, unknown>
        for (const method of stmt.methods)
          if (method.static) ctor[method.name] = makeFn(env, method)
        env.vars.set(stmt.name, { const: false, value: ctor })
        return undefined
      }
      case 'if':
        if (await evalExpr(env, stmt.test)) return evalStmt(env, stmt.consequent)
        if (stmt.alternate) return evalStmt(env, stmt.alternate)
        return undefined
      case 'while':
        while (await evalExpr(env, stmt.test)) {
          tick()
          const sig = await evalStmt(env, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
        }
        return undefined
      case 'doWhile':
        do {
          tick()
          const sig = await evalStmt(env, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
        } while (await evalExpr(env, stmt.test))
        return undefined
      case 'for': {
        const loopEnv: Env = { parent: env, vars: new Map() }
        if (stmt.init) {
          if ('varKind' in stmt.init) await evalStmt(loopEnv, stmt.init)
          else await evalExpr(loopEnv, stmt.init as Expr)
        }
        for (;;) {
          tick()
          if (stmt.test && !(await evalExpr(loopEnv, stmt.test))) break
          const sig = await evalStmt(loopEnv, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
          if (stmt.update) await evalExpr(loopEnv, stmt.update)
        }
        return undefined
      }
      case 'forOf': {
        const target = await evalExpr(env, stmt.right)
        const items: unknown[] =
          stmt.mode === 'in'
            ? Object.keys((target ?? {}) as Record<string, unknown>)
            : stmt.await
              ? await (async () => {
                  const out: unknown[] = []
                  for await (const x of target as AsyncIterable<unknown>) out.push(x)
                  return out
                })()
              : [...(target as Iterable<unknown>)]
        for (const item of items) {
          tick()
          const iterEnv: Env = { parent: env, vars: new Map() }
          await bindPattern(iterEnv, stmt.pattern, item, stmt.varKind === 'const', true)
          const sig = await evalStmt(iterEnv, stmt.body)
          if (sig?.kind === 'break') break
          if (sig?.kind === 'return') return sig
        }
        return undefined
      }
      case 'switch': {
        const val = await evalExpr(env, stmt.discriminant)
        let matched = false
        for (const c of stmt.cases) {
          if (!matched) {
            if (!c.test) matched = true
            else if ((await evalExpr(env, c.test)) === val) matched = true
          }
          if (matched) {
            const sig = await evalBlock({ parent: env, vars: new Map() }, c.body)
            if (sig?.kind === 'break') break
            if (sig) return sig
          }
        }
        return undefined
      }
      case 'try': {
        let sig: Signal | undefined
        try {
          sig = await evalBlock({ parent: env, vars: new Map() }, stmt.block)
        } catch (err) {
          if (stmt.catchBody) {
            const catchEnv: Env = { parent: env, vars: new Map() }
            if (stmt.catchParam) await bindPattern(catchEnv, stmt.catchParam, err, false, true)
            sig = await evalBlock(catchEnv, stmt.catchBody)
          } else {
            if (stmt.finallyBody)
              await evalBlock({ parent: env, vars: new Map() }, stmt.finallyBody)
            throw err
          }
        }
        if (stmt.finallyBody) {
          const finSig = await evalBlock({ parent: env, vars: new Map() }, stmt.finallyBody)
          if (finSig) return finSig
        }
        return sig
      }
      case 'return':
        return { kind: 'return', value: stmt.arg ? await evalExpr(env, stmt.arg) : undefined }
      case 'throw':
        throw await evalExpr(env, stmt.arg)
      case 'break':
        return { kind: 'break' }
      case 'continue':
        return { kind: 'continue' }
      case 'import': {
        if (!options.loadModule) throw new RuntimeError('module imports are not supported here')
        const mod = await options.loadModule(stmt.source, filename)
        if (stmt.defaultName)
          env.vars.set(stmt.defaultName, {
            const: true,
            value: 'default' in mod ? mod['default'] : mod,
          })
        if (stmt.namespace) env.vars.set(stmt.namespace, { const: true, value: mod })
        for (const spec of stmt.named)
          env.vars.set(spec.local, { const: true, value: mod[spec.imported] })
        return undefined
      }
      case 'exportDefault':
        exportsObj['default'] = await evalExpr(env, stmt.expr)
        return undefined
      case 'export': {
        if (stmt.decl) {
          await evalStmt(env, stmt.decl)
          if (stmt.decl.kind === 'var') {
            for (const d of stmt.decl.decls)
              if (d.pattern.kind === 'ident')
                exportsObj[d.pattern.name] = envGet(env, d.pattern.name).value
          } else if (stmt.decl.kind === 'fn' || stmt.decl.kind === 'class')
            exportsObj[stmt.decl.name] = envGet(env, stmt.decl.name).value
        } else if (stmt.named) {
          const src =
            stmt.source && options.loadModule
              ? await options.loadModule(stmt.source, filename)
              : undefined
          for (const spec of stmt.named)
            exportsObj[spec.exported] = src ? src[spec.local] : envGet(env, spec.local).value
        }
        return undefined
      }
    }
  }

  const assignTo = async (
    env: Env,
    left: Expr | Pattern,
    op: string,
    right: Expr,
  ): Promise<unknown> => {
    if (left.kind === 'ident') {
      if (op === '=') {
        const v = await evalExpr(env, right)
        envSet(env, left.name, v)
        return v
      }
      const cur = envGet(env, left.name).value
      if (op === '&&=') return cur ? assignTo(env, left, '=', right) : cur
      if (op === '||=') return cur ? cur : assignTo(env, left, '=', right)
      if (op === '??=') return cur ?? assignTo(env, left, '=', right)
      const next = applyBinary(op.slice(0, -1), cur, await evalExpr(env, right))
      envSet(env, left.name, next)
      return next
    }
    if (left.kind === 'member') {
      const obj = (await evalExpr(env, left.object)) as Record<string, unknown>
      const key = left.computed
        ? String(await evalExpr(env, left.property as Expr))
        : (left.property as string)
      if (op === '=') {
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      const cur = obj[key]
      if (op === '&&=') {
        if (!cur) return cur
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      if (op === '||=') {
        if (cur) return cur
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      if (op === '??=') {
        if (cur !== null && cur !== undefined) return cur
        const v = await evalExpr(env, right)
        obj[key] = v
        return v
      }
      const next = applyBinary(op.slice(0, -1), cur, await evalExpr(env, right))
      obj[key] = next
      return next
    }
    throw new RuntimeError('invalid assignment target')
  }

  const evalExpr = async (env: Env, expr: Expr): Promise<unknown> => {
    tick()
    switch (expr.kind) {
      case 'literal':
        return expr.value
      case 'regex':
        return new RegExp(expr.pattern, expr.flags)
      case 'template': {
        let out = ''
        for (const p of expr.parts)
          out += typeof p === 'string' ? p : String(await evalExpr(env, p))
        return out
      }
      case 'this':
        return envThis(env)
      case 'ident': {
        const found = envGet(env, expr.name)
        if (found.found) return found.value
        const g = options.globals?.['window'] as Record<string, unknown> | undefined
        if (g && expr.name in g) return g[expr.name]
        throw new ReferenceError(expr.name + ' is not defined')
      }
      case 'array': {
        const out: unknown[] = []
        for (const item of expr.items) {
          const val = await evalExpr(env, item.expr)
          if (item.spread) out.push(...(val as Iterable<unknown>))
          else out.push(val)
        }
        return out
      }
      case 'object': {
        const out: Record<string, unknown> = {}
        for (const p of expr.props) {
          if (p.kind === 'spread') Object.assign(out, await evalExpr(env, p.expr))
          else {
            const key = p.computed ? String(await evalExpr(env, p.key as Expr)) : (p.key as string)
            out[key] = await evalExpr(env, p.value)
          }
        }
        return out
      }
      case 'fn':
        return makeFn(env, expr)
      case 'member': {
        const obj = await evalExpr(env, expr.object)
        if (obj === null || obj === undefined) {
          if (expr.optional) return undefined
          throw new TypeError('cannot read property of ' + String(obj))
        }
        const key = expr.computed
          ? String(await evalExpr(env, expr.property as Expr))
          : (expr.property as string)
        return (obj as Record<string, unknown>)[key]
      }
      case 'call': {
        let thisArg: unknown = undefined
        let fn: unknown
        if (expr.callee.kind === 'member') {
          const obj = await evalExpr(env, expr.callee.object)
          if (obj === null || obj === undefined) {
            if (expr.callee.optional || expr.optional) return undefined
            throw new TypeError('cannot call method on ' + String(obj))
          }
          const key = expr.callee.computed
            ? String(await evalExpr(env, expr.callee.property as Expr))
            : (expr.callee.property as string)
          thisArg = obj
          fn = (obj as Record<string, unknown>)[key]
        } else fn = await evalExpr(env, expr.callee)
        if ((fn === null || fn === undefined) && expr.optional) return undefined
        if (typeof fn !== 'function') throw new TypeError(String(fn) + ' is not a function')
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = await evalExpr(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return (fn as (...a: unknown[]) => unknown).apply(thisArg, args)
      }
      case 'new': {
        const ctor = (await evalExpr(env, expr.callee)) as new (...a: unknown[]) => unknown
        const args: unknown[] = []
        for (const a of expr.args) {
          const v = await evalExpr(env, a.expr)
          if (a.spread) args.push(...(v as Iterable<unknown>))
          else args.push(v)
        }
        return new ctor(...args)
      }
      case 'await':
        return await evalExpr(env, expr.arg)
      case 'import': {
        if (!options.loadModule) throw new RuntimeError('dynamic import is not supported here')
        const spec = String(await evalExpr(env, expr.arg))
        return options.loadModule(spec, filename)
      }
      case 'unary': {
        if (expr.op === 'typeof') {
          if (expr.arg.kind === 'ident') {
            const found = envGet(env, expr.arg.name)
            if (!found.found) {
              const g = options.globals?.['window'] as Record<string, unknown> | undefined
              return g && expr.arg.name in g ? typeof g[expr.arg.name] : 'undefined'
            }
            return typeof found.value
          }
          return typeof (await evalExpr(env, expr.arg))
        }
        if (expr.op === 'delete' && expr.arg.kind === 'member') {
          const obj = (await evalExpr(env, expr.arg.object)) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(await evalExpr(env, expr.arg.property as Expr))
            : (expr.arg.property as string)
          return delete obj[key]
        }
        const v = await evalExpr(env, expr.arg)
        if (expr.op === '!') return !v
        if (expr.op === '-') return -(v as number)
        if (expr.op === '+') return +(v as number)
        if (expr.op === '~') return ~(v as number)
        if (expr.op === 'void') return undefined
        return v
      }
      case 'update': {
        const delta = expr.op === '++' ? 1 : -1
        if (expr.arg.kind === 'ident') {
          const cur = Number(envGet(env, expr.arg.name).value)
          const next = cur + delta
          envSet(env, expr.arg.name, next)
          return expr.prefix ? next : cur
        }
        if (expr.arg.kind === 'member') {
          const obj = (await evalExpr(env, expr.arg.object)) as Record<string, unknown>
          const key = expr.arg.computed
            ? String(await evalExpr(env, expr.arg.property as Expr))
            : (expr.arg.property as string)
          const cur = Number(obj[key])
          const next = cur + delta
          obj[key] = next
          return expr.prefix ? next : cur
        }
        throw new RuntimeError('invalid update target')
      }
      case 'binary':
        return applyBinary(expr.op, await evalExpr(env, expr.left), await evalExpr(env, expr.right))
      case 'logical': {
        const l = await evalExpr(env, expr.left)
        if (expr.op === '&&') return l ? evalExpr(env, expr.right) : l
        if (expr.op === '||') return l ? l : evalExpr(env, expr.right)
        return l !== null && l !== undefined ? l : evalExpr(env, expr.right)
      }
      case 'cond':
        return (await evalExpr(env, expr.test))
          ? evalExpr(env, expr.consequent)
          : evalExpr(env, expr.alternate)
      case 'assign':
        return assignTo(env, expr.left, expr.op, expr.right)
      case 'seq': {
        let last: unknown
        for (const e of expr.exprs) last = await evalExpr(env, e)
        return last
      }
    }
  }

  await evalBlock(rootEnv, program)
  return { exports: exportsObj, value: lastValue }
}
