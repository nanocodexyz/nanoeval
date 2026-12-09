import { Bash, Browser, type FileSystem, type Python, type VirtualNet } from 'nanocode-ts/bash'
import * as Bytes from './internal/Bytes.ts'

export type SidecarSpec = {
  appExpr?: string | undefined
  cwd: string
  env: Record<string, string>
  hosts: string[]
  mode: 'asgi' | 'base_http' | 'wsgi'
  modulePath: string
  name: string
  port: number
}

export type ComposeMount = {
  from: string
  to: string
}

export type ComposePlan =
  | {
      mainEnv: Record<string, string>
      mainService: string
      mounts: ComposeMount[]
      ok: true
      sidecars: SidecarSpec[]
    }
  | {
      ok: false
      reason: string
    }

type RawService = {
  buildContext?: string | undefined
  buildDockerfile?: string | undefined
  capAdd: string[]
  command?: string | undefined
  env: Record<string, string>
  expose: number[]
  image?: string | undefined
  name: string
  networkMode?: string | undefined
  ports: number[]
  privileged?: boolean | undefined
}

const blockedImagePattern =
  /\b(postgres|mysql|mariadb|redis|mongo|kafka|zookeeper|playwright|chromium|novnc|vnc|selenium|rabbitmq|minio|elasticsearch|clickhouse|node:|next)\b/i

function parseSimpleCompose(yamlText: string): RawService[] {
  const lines = yamlText.replaceAll('\r\n', '\n').split('\n')
  const services: RawService[] = []
  let inServices = false
  let cur: RawService | undefined
  let section: '' | 'build' | 'cap_add' | 'command' | 'environment' | 'expose' | 'ports' = ''
  let serviceIndent = -1

  const unquote = (v: string) => {
    const t = v.trim()
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
      return t.slice(1, -1)
    return t
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, '')
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()

    if (indent === 0) {
      if (trimmed === 'services:') {
        inServices = true
        cur = undefined
        section = ''
        serviceIndent = -1
      } else {
        inServices = false
        cur = undefined
        section = ''
      }
      continue
    }
    if (!inServices) continue

    if (serviceIndent < 0 || indent === serviceIndent) {
      const m = /^([A-Za-z0-9_.-]+):\s*$/.exec(trimmed)
      if (m) {
        serviceIndent = indent
        cur = { capAdd: [], env: {}, expose: [], name: m[1]!, ports: [] }
        services.push(cur)
        section = ''
        continue
      }
    }
    if (!cur) continue

    if (indent === serviceIndent + 2 || (indent > serviceIndent && !trimmed.startsWith('-'))) {
      const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(trimmed)
      if (kv && indent <= serviceIndent + 2) {
        const key = kv[1]!
        const val = unquote(kv[2] ?? '')
        section = ''
        if (key === 'image' && val) cur.image = val
        else if (key === 'network_mode' && val) cur.networkMode = val
        else if (key === 'privileged' && val === 'true') cur.privileged = true
        else if (key === 'command') {
          if (val) cur.command = val
          else section = 'command'
        } else if (key === 'build') {
          if (val) cur.buildContext = val
          else section = 'build'
        } else if (key === 'environment') section = 'environment'
        else if (key === 'ports') section = 'ports'
        else if (key === 'expose') section = 'expose'
        else if (key === 'cap_add') section = 'cap_add'
        continue
      }
    }

    if (section === 'build') {
      const kv = /^([A-Za-z0-9_.-]+):\s*(.+)$/.exec(trimmed)
      if (kv) {
        if (kv[1] === 'context') cur.buildContext = unquote(kv[2]!)
        else if (kv[1] === 'dockerfile') cur.buildDockerfile = unquote(kv[2]!)
      }
    } else if (section === 'environment') {
      if (trimmed.startsWith('-')) {
        const item = unquote(trimmed.slice(1))
        const eq = item.indexOf('=')
        if (eq > 0) cur.env[item.slice(0, eq).trim()] = unquote(item.slice(eq + 1))
      } else {
        const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(trimmed)
        if (kv) cur.env[kv[1]!] = unquote(kv[2] ?? '')
      }
    } else if (section === 'ports' || section === 'expose') {
      const raw = unquote(trimmed.replace(/^-\s*/, ''))
      const parts = raw.split(':')
      const portNum = Number((parts.at(-1) ?? '').replace(/\/.*$/, ''))
      if (Number.isInteger(portNum) && portNum > 0) {
        if (section === 'ports') cur.ports.push(portNum)
        else cur.expose.push(portNum)
      }
    } else if (section === 'cap_add') {
      const cap = unquote(trimmed.replace(/^-\s*/, ''))
      if (cap) cur.capAdd.push(cap)
    } else if (section === 'command') {
      const part = unquote(trimmed.replace(/^-\s*/, ''))
      cur.command = cur.command ? cur.command + ' ' + part : part
    }
  }
  return services
}

function normRel(path: string): string {
  return path.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

function resolveFileKey(
  files: Readonly<Record<string, Uint8Array>>,
  rel: string,
): string | undefined {
  const clean = normRel(rel)
  if (files['environment/' + clean]) return 'environment/' + clean
  if (files[clean]) return clean
  return undefined
}

export function analyze(input: {
  composeYaml: string
  files: Readonly<Record<string, Uint8Array>>
}): ComposePlan {
  const services = parseSimpleCompose(input.composeYaml)
  if (services.length < 2) return { ok: false, reason: 'uses Compose services' }

  const main =
    services.find((s) => s.name === 'main' || s.name === 'agent' || s.name === 'client') ??
    services[0]!

  if (main.privileged || main.capAdd.some((c) => /SYS_PTRACE/i.test(c))) {
    return { ok: false, reason: 'Compose service requires privileged/SYS_PTRACE capabilities' }
  }

  const sidecars: SidecarSpec[] = []
  const mounts: ComposeMount[] = []

  const mainSharedWith = main.networkMode?.startsWith('service:')
    ? main.networkMode.slice('service:'.length).trim()
    : undefined

  for (const svc of services) {
    if (svc.name === main.name) continue
    if (svc.privileged || svc.capAdd.some((c) => /SYS_PTRACE/i.test(c))) {
      return {
        ok: false,
        reason: 'Compose sidecar ' + svc.name + ' requires privileged capabilities',
      }
    }
    if (svc.image && blockedImagePattern.test(svc.image)) {
      return {
        ok: false,
        reason: 'Compose sidecar ' + svc.name + ' uses external service image ' + svc.image,
      }
    }

    let ctxDir = normRel(svc.buildContext ?? '')
    let dfKey: string | undefined
    if (svc.buildDockerfile) {
      const dfRel =
        ctxDir && ctxDir !== '.' && !svc.buildDockerfile.startsWith(ctxDir + '/')
          ? ctxDir + '/' + normRel(svc.buildDockerfile)
          : normRel(svc.buildDockerfile)
      dfKey = resolveFileKey(input.files, dfRel)
    } else if (ctxDir && ctxDir !== '.') {
      dfKey = resolveFileKey(input.files, ctxDir + '/Dockerfile')
    } else {
      for (const cand of [svc.name, svc.name.replaceAll('-', '_')]) {
        const hit = resolveFileKey(input.files, cand + '/Dockerfile')
        if (hit) {
          ctxDir = cand
          dfKey = hit
          break
        }
      }
      if (!dfKey) dfKey = resolveFileKey(input.files, 'Dockerfile')
    }
    if (!dfKey) {
      return { ok: false, reason: 'Compose sidecar ' + svc.name + ' has no buildable Dockerfile' }
    }
    const dfText = Bytes.toText(input.files[dfKey]!)
    const fromMatch = /^FROM\s+(\S+)/im.exec(dfText)
    const baseImg = fromMatch?.[1] ?? ''
    if (!/python/i.test(baseImg) || blockedImagePattern.test(baseImg)) {
      return {
        ok: false,
        reason: 'Compose sidecar ' + svc.name + ' uses non-Python image ' + baseImg,
      }
    }
    if (
      /\b(tesseract|playwright|chromium|kafka|mysql|postgres|redis|mongod|rustc|cargo|vnc|next)\b/i.test(
        dfText,
      )
    ) {
      return {
        ok: false,
        reason: 'Compose sidecar ' + svc.name + ' requires native daemon or browser',
      }
    }

    const svcRoot = '/opt/compose/' + svc.name
    const ctxPrefix = ctxDir && ctxDir !== '.' ? 'environment/' + ctxDir + '/' : 'environment/'
    let serverPyPath: string | undefined
    let serverPyText = ''

    // Map COPY directives from sidecar Dockerfile
    for (const rawLine of dfText.replaceAll('\r\n', '\n').split('\n')) {
      const cm = /^COPY\s+(.+)$/i.exec(rawLine.trim())
      if (!cm) continue
      const tokens = (cm[1]!.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).filter(
        (t) => !t.startsWith('--'),
      )
      if (tokens.length < 2) continue
      const destRaw = tokens.at(-1)!
      const srcs = tokens.slice(0, -1)
      for (const src of srcs) {
        const cleanSrc = normRel(src)
        const fullPrefix =
          cleanSrc === '.' || cleanSrc === ''
            ? ctxPrefix
            : ctxPrefix + cleanSrc.replace(/\*.*$/, '')
        const dest =
          destRaw.startsWith('/srv/') ||
          destRaw.startsWith('/shared') ||
          destRaw.startsWith('/var/')
            ? destRaw
            : (
                svcRoot +
                '/' +
                destRaw
                  .replace(/^\/app\/?/, '')
                  .replace(/^\.\/?/, '')
                  .replace(/^\/+/, '')
              ).replace(/\/+/g, '/')
        // Find matching files in input.files
        const basePrefixes =
          ctxPrefix === 'environment/' ? ['environment/'] : [ctxPrefix, 'environment/']
        for (const [fileKey, fileBytes] of Object.entries(input.files)) {
          const matchedPrefix = basePrefixes.find((bp) => fileKey.startsWith(bp))
          if (!matchedPrefix) continue
          const relInCtx = fileKey.slice(matchedPrefix.length)
          if (relInCtx === 'Dockerfile' || relInCtx.endsWith('/Dockerfile')) continue
          let matched = false
          if (cleanSrc === '.' || cleanSrc === '') matched = matchedPrefix === ctxPrefix
          else if (cleanSrc.includes('*')) {
            const re = new RegExp(
              '^' + cleanSrc.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$',
            )
            matched = re.test(relInCtx)
          } else if (relInCtx === cleanSrc || relInCtx.startsWith(cleanSrc + '/')) {
            matched = true
          }
          if (!matched) continue
          const subRel =
            cleanSrc && !cleanSrc.includes('*') && relInCtx.startsWith(cleanSrc + '/')
              ? relInCtx.slice(cleanSrc.length + 1)
              : relInCtx.split('/').at(-1)!
          const targetPath = (
            dest.endsWith('/') || cleanSrc.includes('*') || relInCtx.startsWith(cleanSrc + '/')
              ? dest.replace(/\/+$/, '') + '/' + subRel
              : dest
          ).replace(/\/+/g, '/')
          if (!mounts.some((m) => m.to === targetPath))
            mounts.push({ from: fileKey, to: targetPath })
          if (fileKey.endsWith('.py') && /server|app|main/i.test(fileKey)) {
            const txt = Bytes.toText(fileBytes)
            if (/BaseHTTPRequestHandler|HTTPServer|FastAPI|Flask|Starlette/.test(txt)) {
              serverPyPath = targetPath
              serverPyText = txt
            }
          }
        }
        void fullPrefix
      }
    }

    if (!serverPyPath) {
      for (const m of mounts) {
        if (!m.from.endsWith('.py')) continue
        const bytes = input.files[m.from]
        if (!bytes) continue
        const txt = Bytes.toText(bytes)
        if (/BaseHTTPRequestHandler|HTTPServer|FastAPI|Flask|Starlette/.test(txt)) {
          serverPyPath = m.to
          serverPyText = txt
          break
        }
      }
    }
    if (!serverPyPath) {
      for (const [fileKey, fileBytes] of Object.entries(input.files)) {
        if (!fileKey.startsWith(ctxPrefix) || !fileKey.endsWith('.py')) continue
        const txt = Bytes.toText(fileBytes)
        if (/BaseHTTPRequestHandler|HTTPServer|FastAPI|Flask|Starlette/.test(txt)) {
          const targetPath = svcRoot + '/' + fileKey.slice(ctxPrefix.length)
          mounts.push({ from: fileKey, to: targetPath })
          serverPyPath = targetPath
          serverPyText = txt
          break
        }
      }
    }
    if (!serverPyPath) {
      return {
        ok: false,
        reason: 'Compose sidecar ' + svc.name + ' has no Python HTTP server module',
      }
    }

    const mode: SidecarSpec['mode'] = /FastAPI|Starlette/.test(serverPyText)
      ? 'asgi'
      : /Flask\s*\(/.test(serverPyText)
        ? 'wsgi'
        : 'base_http'

    const exposeMatch = /^EXPOSE\s+(\d+)/im.exec(dfText)
    const port =
      svc.ports[0] ??
      svc.expose[0] ??
      (exposeMatch ? Number(exposeMatch[1]) : undefined) ??
      Number(svc.env['PORT'] ?? svc.env['EVENT_FEED_PORT'] ?? 8080)

    const hosts = [svc.name]
    if (mainSharedWith === svc.name || svc.ports.length > 0 || svc.expose.length > 0) {
      hosts.push('localhost', '127.0.0.1')
    }

    sidecars.push({
      appExpr: mode === 'base_http' ? undefined : 'app',
      cwd: serverPyPath.slice(0, serverPyPath.lastIndexOf('/')) || svcRoot,
      env: { ...svc.env },
      hosts: [...new Set(hosts)],
      mode,
      modulePath: serverPyPath,
      name: svc.name,
      port,
    })
  }

  if (sidecars.length === 0) return { ok: false, reason: 'uses Compose services' }
  return { mainEnv: { ...main.env }, mainService: main.name, mounts, ok: true, sidecars }
}

export function attach(input: {
  fs: FileSystem.FileSystem
  plan: Extract<ComposePlan, { ok: true }>
  python?: Python.Options | undefined
  virtualNet: VirtualNet.VirtualNet
  createPythonHttpHandler: typeof import('nanocode-ts/bash').VirtualNet.createPythonHttpHandler
}): void {
  const pythonOpts: Python.Options = {
    maxBytes: 1024 ** 3,
    maxRetainBytes: 0,
    ...input.python,
    packages: [Browser.pythonPackage, ...(input.python?.packages ?? [])],
  }

  for (const sidecar of input.plan.sidecars) {
    const handler = input.createPythonHttpHandler({
      ...(sidecar.appExpr ? { appExpr: sidecar.appExpr } : {}),
      cwd: sidecar.cwd,
      env: sidecar.env,
      execPython: async (script, stdinBytes) => {
        const shell = await Bash.create({
          cwd: sidecar.cwd,
          fs: input.fs,
          limits: { maxMemoryBytes: 64 * 1024 * 1024, timeoutMs: 30_000 },
          python: pythonOpts,
        })
        const res = await shell.exec('python3 -c ' + "'" + script.replaceAll("'", "'\\''") + "'", {
          cwd: sidecar.cwd,
          env: { PYTHONPATH: sidecar.cwd, ...sidecar.env },
          stdin: Bytes.toText(stdinBytes),
        })
        return {
          status: res.exitCode,
          stderr: Bytes.fromText(res.stderr),
          stdout: Bytes.fromText(res.stdout),
        }
      },
      mode: sidecar.mode,
      modulePath: sidecar.modulePath,
    })

    for (const host of sidecar.hosts) {
      input.virtualNet.listen({
        handler,
        host,
        persistent: true,
        port: sidecar.port,
      })
    }
  }
}

export function pythonVirtualNetBridge(plan: Extract<ComposePlan, { ok: true }>): string {
  const endpoints = plan.sidecars.flatMap((s) => s.hosts.map((h) => h + ':' + s.port))
  const hostSetJson = JSON.stringify([...new Set(endpoints)])
  return (
    [
      'import email.message',
      'import io',
      'import json',
      'import os',
      'import subprocess',
      'import urllib.error',
      'import urllib.parse',
      'import urllib.request',
      'try:',
      '    import ssl',
      '    if not hasattr(ssl, "_create_default_https_context") and hasattr(ssl, "create_default_context"):',
      '        ssl._create_default_https_context = ssl.create_default_context',
      'except Exception:',
      '    pass',
      '_VNET_ENDPOINTS = set(' + hostSetJson + ')',
      '_orig_urlopen = urllib.request.urlopen',
      'class _VNetResponse:',
      '    def __init__(self, url, status, reason, headers, body):',
      '        self.url = url',
      '        self.status = status',
      '        self.code = status',
      '        self.reason = reason',
      '        self.headers = headers',
      '        self._bio = io.BytesIO(body)',
      '    def read(self, n=-1): return self._bio.read(n)',
      '    def readline(self, n=-1): return self._bio.readline(n)',
      '    def getcode(self): return self.status',
      '    def geturl(self): return self.url',
      '    def info(self): return self.headers',
      '    def close(self): self._bio.close()',
      '    def __enter__(self): return self',
      '    def __exit__(self, *a): self.close(); return False',
      'def _vnet_urlopen(url, data=None, timeout=None, **kwargs):',
      '    if isinstance(url, urllib.request.Request):',
      '        full_url = url.full_url',
      '        method = url.get_method()',
      '        req_headers = dict(url.header_items())',
      '        body = url.data if data is None else data',
      '    else:',
      '        full_url = str(url)',
      '        method = "POST" if data is not None else "GET"',
      '        req_headers = {}',
      '        body = data',
      '    parsed = urllib.parse.urlparse(full_url)',
      '    port = parsed.port or (443 if parsed.scheme == "https" else 80)',
      '    key = f"{parsed.hostname}:{port}"',
      '    if key not in _VNET_ENDPOINTS:',
      '        return _orig_urlopen(url, data=data, timeout=timeout, **kwargs)',
      '    cmd = ["curl", "-sS", "-i", "-X", method]',
      '    for k, v in req_headers.items():',
      '        cmd.extend(["-H", f"{k}: {v}"])',
      '    if body is not None:',
      '        cmd.extend(["--data-binary", "@-"])',
      '    cmd.append(full_url)',
      '    inp = body if isinstance(body, (bytes, bytearray)) else (str(body).encode("utf-8") if body is not None else None)',
      '    proc = subprocess.run(cmd, input=inp, stdout=subprocess.PIPE, stderr=subprocess.PIPE)',
      '    if proc.returncode != 0:',
      '        raise urllib.error.URLError(proc.stderr.decode("utf-8", "replace") or f"curl exited {proc.returncode}")',
      '    raw = proc.stdout',
      '    sep = b"\\r\\n\\r\\n" if b"\\r\\n\\r\\n" in raw else b"\\n\\n"',
      '    head_bytes, _, body_bytes = raw.partition(sep)',
      '    head_lines = head_bytes.decode("iso-8859-1", "replace").splitlines()',
      '    status_line = head_lines[0] if head_lines else "HTTP/1.1 200 OK"',
      '    parts = status_line.split(" ", 2)',
      '    status = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 200',
      '    reason = parts[2] if len(parts) >= 3 else "OK"',
      '    hdrs = email.message.Message()',
      '    for line in head_lines[1:]:',
      '        if ":" in line:',
      '            k, v = line.split(":", 1)',
      '            hdrs[k.strip()] = v.strip()',
      '    if status >= 400:',
      '        raise urllib.error.HTTPError(full_url, status, reason, hdrs, io.BytesIO(body_bytes))',
      '    return _VNetResponse(full_url, status, reason, hdrs, body_bytes)',
      'urllib.request.urlopen = _vnet_urlopen',
      'import http.server as _hs',
      'class _VNetEmbeddedServer:',
      '    def __init__(self, addr, handler_cls):',
      '        self.server_address = (addr[0], addr[1] or 8080)',
      '        self.RequestHandlerClass = handler_cls',
      '    def serve_forever(self, *a, **kw): pass',
      '    def shutdown(self): pass',
      '    def server_close(self): pass',
      '    def __enter__(self): return self',
      '    def __exit__(self, *a): return False',
      '_orig_ths = _hs.ThreadingHTTPServer',
      'def _safe_ths(addr, handler_cls, *a, **kw):',
      '    try:',
      '        return _orig_ths(addr, handler_cls, *a, **kw)',
      '    except OSError:',
      '        return _VNetEmbeddedServer(addr, handler_cls)',
      '_hs.ThreadingHTTPServer = _safe_ths',
      '_hs.HTTPServer = _safe_ths',
      'try:',
      '    import requests.adapters as _ra, requests.models as _rm, requests.structures as _rs',
      '    _orig_send = _ra.HTTPAdapter.send',
      '    def _vnet_requests_send(self, request, stream=False, timeout=None, verify=True, cert=None, proxies=None):',
      '        parsed = urllib.parse.urlparse(request.url)',
      '        port = parsed.port or (443 if parsed.scheme == "https" else 80)',
      '        if f"{parsed.hostname}:{port}" not in _VNET_ENDPOINTS:',
      '            return _orig_send(self, request, stream=stream, timeout=timeout, verify=verify, cert=cert, proxies=proxies)',
      '        req = urllib.request.Request(request.url, data=request.body, headers=dict(request.headers), method=request.method)',
      '        try:',
      '            r = _vnet_urlopen(req, timeout=timeout)',
      '            status, reason, hdrs, body = r.status, r.reason, dict(r.headers.items()), r.read()',
      '        except urllib.error.HTTPError as e:',
      '            status, reason, hdrs, body = e.code, e.reason, dict(e.headers.items()), e.read()',
      '        resp = _rm.Response()',
      '        resp.status_code = status',
      '        resp.reason = reason',
      '        resp.url = request.url',
      '        resp.headers = _rs.CaseInsensitiveDict(hdrs)',
      '        resp._content = body',
      '        resp.request = request',
      '        return resp',
      '    _ra.HTTPAdapter.send = _vnet_requests_send',
      'except Exception:',
      '    pass',
    ].join('\n') + '\n'
  )
}
