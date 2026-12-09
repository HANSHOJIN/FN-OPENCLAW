import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash, createHmac, timingSafeEqual, randomBytes } from 'node:crypto'
import { Core, validVersion } from './core.mjs'
import { PREFIX, UI_PATH, CORE_PORT, FNOS_DESKTOP_PORT } from './defaults.mjs'

const files = new Map([
  ['/shell.css', ['shell.css', 'text/css']],
  ['/titlebar.css', ['titlebar.css', 'text/css']],
])
const phases = {
  stopped: '已停止', installing: '正在安装', starting: '正在启动', running: '运行中',
  stopping: '正在停止', retrying: '等待自动恢复', failed: 'Gateway 故障',
}
const readShell = name => fs.readFileSync(new URL('./' + name, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const shellScript = '\n(() => {\n' + readShell('titlebar.js') + '\n' +
  readShell('shell.js').replace('__FN_OPENCLAW_PHASES__', JSON.stringify(phases)) + '\n})()\n'
const scriptHash = createHash('sha256').update(shellScript).digest('base64')
const shellTemplate = readShell('index.html')
const shellCSP = `default-src 'self'; script-src 'sha256-${scriptHash}'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'`
const escapeHTML = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const originCookie = 'fn_openclaw_origin'

function isAdmin(req) {
  return /^\d+$/.test(req.headers['x-trim-userid'] ?? '') && req.headers['x-trim-isadmin'] === 'true'
}

function isRelayOrigin(origin) {
  return origin.protocol === 'https:' && /^[a-z0-9-]+\.app\.5ddd\.com$/.test(origin.hostname)
}

function isLoopbackHost(req) {
  const host = new URL('http://' + req.headers.host).hostname
  return ['localhost', '127.0.0.1', '[::1]'].includes(host)
}

function isForwardedRelay(req, origin) {
  return isRelayOrigin(origin) && req.headers['x-forwarded-proto'] === 'https' && isLoopbackHost(req)
}

function isLocalRelay(req, origin) {
  // FN Connect can keep its HTTPS WebView origin while reaching fnOS over
  // plain HTTP on Wi-Fi. Only use this path with a signed ticket or proof.
  return isRelayOrigin(origin) && req.headers['x-forwarded-proto'] === 'http' && isLoopbackHost(req)
}

function isForwardedLAN(req, origin, desktopPort) {
  if (origin.protocol !== 'http:' || origin.port !== String(desktopPort) || !isPrivateIPv4(origin.hostname)) return false
  return req.headers['x-forwarded-proto'] === 'http' && isLoopbackHost(req)
}

function isPrivateIPv4(host) {
  if (net.isIP(host) !== 4) return false
  const [a, b] = host.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function isLocalRelayLAN(req, origin) {
  if (!isRelayOrigin(origin) || req.headers['x-forwarded-proto'] !== 'http') return false
  const host = new URL('http://' + req.headers.host)
  if (host.port || !isPrivateIPv4(host.hostname)) return false
  // fnOS may forward its own LAN address as Host while the WebView keeps
  // its HTTPS relay origin. Only accept an address assigned to this NAS.
  return Object.values(os.networkInterfaces()).flat().some(entry => entry?.address === host.hostname)
}

function sameAppReferrer(req, origin) {
  const referrer = new URL(req.headers.referer)
  return referrer.origin === origin.origin &&
    (referrer.pathname === PREFIX || referrer.pathname.startsWith(PREFIX + '/'))
}

function sameOrigin(req, desktopPort, { allowRelayReferrer = true } = {}) {
  const site = req.headers['sec-fetch-site']
  if (site && site !== 'same-origin' && site !== 'none') return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    if (!['http:', 'https:'].includes(parsed.protocol) || !req.headers.host) return false
    const forwardedHost = new URL(parsed.protocol + '//' + req.headers.host)
    if (parsed.host === forwardedHost.host) return true
    // The native FN Connect bridge can replace Host with loopback. Require
    // both the browser's same-origin metadata and this application's referrer.
    if (parsed.hostname !== forwardedHost.hostname) {
      return allowRelayReferrer && site === 'same-origin' && isForwardedRelay(req, parsed) && sameAppReferrer(req, parsed)
    }
    if (forwardedHost.port) return false
    if (parsed.port === String(desktopPort) || site === 'same-origin') return true
    // fnOS forwards $host without its port. FN Connect may choose another
    // port for each connection, and the WebView may omit Fetch Metadata.
    return allowRelayReferrer && isRelayOrigin(parsed) && sameAppReferrer(req, parsed)
  } catch { return false }
}

function originProof(req, core, origin) {
  return createHmac('sha256', core.token)
    .update(JSON.stringify([origin, req.headers['x-trim-userid']]))
    .digest('hex')
}

function proofCookieName(origin) {
  return originCookie + '_' + createHash('sha256').update(origin).digest('hex').slice(0, 16)
}

function cookies(req) {
  return (req.headers.cookie || '').split(';').map(value => value.trim().split('=')).filter(parts => parts.length === 2)
}

function navigationTicket(req, core, now = Date.now()) {
  const value = now + '.' + randomBytes(16).toString('hex')
  const signature = createHmac('sha256', core.token).update(JSON.stringify([value, req.headers['x-trim-userid']])).digest('hex')
  return value + '.' + signature
}

function validNavigationTicket(req, core) {
  const value = req.headers['x-fn-openclaw-navigation']
  if (typeof value !== 'string' || !/^\d{13}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(value)) return false
  const [issued, salt, signature] = value.split('.')
  const age = Date.now() - Number(issued)
  if (age < 0 || age > 300000) return false
  const expected = createHmac('sha256', core.token).update(JSON.stringify([issued + '.' + salt, req.headers['x-trim-userid']])).digest('hex')
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
}

function navigationOrigin(req, desktopPort) {
  if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return
  try {
    const origin = new URL(req.headers.origin)
    if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== req.headers.origin) return
    if (sameOrigin(req, desktopPort, { allowRelayReferrer: false }) || isForwardedRelay(req, origin) || isForwardedLAN(req, origin, desktopPort)) return origin
    if (isLocalRelay(req, origin) && (!req.headers.referer || sameAppReferrer(req, origin))) return origin
    if (req.headers['sec-fetch-site'] === 'same-origin' && isLocalRelayLAN(req, origin) && sameAppReferrer(req, origin)) return origin
    const host = new URL('http://' + req.headers.host)
    if (!host.port && isRelayOrigin(origin) && origin.hostname === host.hostname) return origin
  } catch { /* Missing or opaque origins cannot bootstrap a connection. */ }
}

function issueOriginCookie(req, core, headers, origin) {
  const name = proofCookieName(origin.origin)
  const attributes = `; Path=${PREFIX}; HttpOnly; SameSite=Strict` + (origin.protocol === 'https:' ? '; Secure' : '')
  const value = `${name}=${originProof(req, core, origin.origin)}${attributes}`
  // Cookies share a hostname across ports. Keep independent proofs for a few
  // concurrent FN Connect entrances, while bounding the cookie header size.
  const old = [...new Set(cookies(req).map(([key]) => key).filter(key =>
    /^fn_openclaw_origin_[a-f0-9]{16}$/.test(key) && key !== name))]
  headers['set-cookie'] = [...(headers['set-cookie'] || []), value,
    ...old.slice(0, Math.max(0, old.length - 5)).map(key => `${key}=${attributes}; Max-Age=0`)]
}

function hasOriginProof(req, core) {
  if (!req.headers.origin) return false
  const name = proofCookieName(req.headers.origin)
  return cookies(req).some(([key, proof]) => (key === name || key === originCookie) &&
    /^[a-f\d]{64}$/.test(proof) && timingSafeEqual(Buffer.from(proof), Buffer.from(originProof(req, core, req.headers.origin))))
}

function httpOrigin(req, core, desktopPort) {
  if (sameOrigin(req, desktopPort)) return true
  if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return false
  try {
    const origin = new URL(req.headers.origin)
    // HTTP WebViews can omit Fetch Metadata. A previously authenticated app
    // navigation must have issued this origin-bound cookie before any fallback.
    return (Boolean(navigationOrigin(req, desktopPort)) || isLocalRelayLAN(req, origin)) &&
      (!req.headers.referer || sameAppReferrer(req, origin)) && hasOriginProof(req, core)
  } catch { return false }
}

function setOriginCookie(req, core, headers, desktopPort) {
  try {
    const source = new URL(req.headers.origin || req.headers.referer)
    const headersForOrigin = { headers: { ...req.headers, origin: source.origin } }
    const site = req.headers['sec-fetch-site']
    const forwardedNavigation = !req.headers.origin && req.method === 'GET' && (!site || site === 'same-origin') &&
      (isForwardedLAN(req, source, desktopPort) || isForwardedRelay(req, source)) && sameAppReferrer(req, source)
    if (!sameOrigin(headersForOrigin, desktopPort) && !forwardedNavigation && !httpOrigin(headersForOrigin, core, desktopPort)) return
    issueOriginCookie(req, core, headers, source)
  } catch { /* A later same-origin resource request can supply the origin. */ }
}

function websocketOrigin(req, core, desktopPort) {
  if (!req.headers.origin) return false
  if (sameOrigin(req, desktopPort, { allowRelayReferrer: false })) return true
  if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return false
  // Chromium omits Sec-Fetch-Site on WebSocket upgrades. In that case,
  // require a proof issued to this admin on a same-origin HTTP request.
  try {
    const origin = new URL(req.headers.origin)
    if (!sameOrigin({ headers: { ...req.headers, 'sec-fetch-site': 'same-origin' } }, desktopPort) &&
        !isForwardedRelay(req, origin) && !isLocalRelay(req, origin) && !isLocalRelayLAN(req, origin) &&
        !isForwardedLAN(req, origin, desktopPort)) return false
  } catch { return false }
  return hasOriginProof(req, core)
}

function requestURL(req) {
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return
  try { return new URL(req.url, 'http://openclaw-fnos.local') } catch {}
}

function json(res, code, value) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function backendHeaders(req, port) {
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) =>
    !hop.has(name) && !name.startsWith('x-trim-') && !name.startsWith('x-forwarded-') &&
    !['forwarded', 'cookie', 'x-real-ip'].includes(name)))
  headers.host = '127.0.0.1:' + port
  if (headers.origin) headers.origin = 'http://' + headers.host
  return headers
}

function proxyHTTP(req, res, url, core, desktopPort) {
  const upstream = http.request({
    hostname: '127.0.0.1', port: core.port, method: req.method,
    path: url.pathname + url.search, headers: backendHeaders(req, core.port),
  }, response => {
    const headers = Object.fromEntries(Object.entries(response.headers).filter(([key]) => !hop.has(key)))
    // Keep referrers for same-origin imports, including imports from modules.
    headers['referrer-policy'] = 'same-origin'
    if (req.headers.origin || String(headers['content-type']).startsWith('text/html')) setOriginCookie(req, core, headers, desktopPort)
    if (String(headers['content-type']).startsWith('text/html')) {
      if (String(headers['content-security-policy']).includes("frame-ancestors 'none'")) {
        // Keep upstream script restrictions. Only permit embedding by the NAS shell.
        headers['content-security-policy'] = headers['content-security-policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'")
        headers['x-frame-options'] = 'SAMEORIGIN'
      }
    }
    response.on('error', () => res.destroy())
    res.writeHead(response.statusCode, headers)
    response.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) json(res, 503, { error: 'OpenClaw 网关暂不可用。' })
    else res.destroy()
  })
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

function acceptAction(core, res, action, version, options) {
  if (['update', 'activate'].includes(action) && core.paused) {
    json(res, 409, { error: 'Gateway 已手动停止。请在维护结束后启动，再更新核心。' })
    return false
  }
  if (['update', 'rollback'].includes(action) && version === core.version) {
    json(res, 409, { error: '已是指定版本。' })
    return false
  }
  try {
    if (core.action(action, version, options)) return true
    json(res, 409, { error: '正在处理，请稍候。' })
  } catch (error) {
    core.log(error.message)
    json(res, 500, { error: '无法保存 Gateway 的启停状态，请查看日志。' })
  }
  return false
}

export function createServer(core, { desktopPort = FNOS_DESKTOP_PORT } = {}) {
  let lastRejection = 0
  const rejected = (req, reason = 'ingress') => {
    if (!isAdmin(req) || Date.now() - lastRejection < 30000) return
    lastRejection = Date.now()
    // Deliberately omit origins, cookies, tokens and user/session identifiers.
    core.log?.('入口来源校验拒绝请求：' + JSON.stringify({
      reason, transport: ['http', 'https'].includes(req.headers['x-forwarded-proto']) ? req.headers['x-forwarded-proto'] : 'missing/other',
      relayLANHost: (() => {
        try { return isLocalRelayLAN(req, new URL(req.headers.origin)) } catch { return false }
      })(),
      fetchSite: ['same-origin', 'cross-site', 'same-site', 'none'].includes(req.headers['sec-fetch-site']) ? req.headers['sec-fetch-site'] : 'missing',
      originPresent: Boolean(req.headers.origin), referrerPresent: Boolean(req.headers.referer),
      proofPresent: cookies(req).some(([name]) => name === originCookie || /^fn_openclaw_origin_[a-f0-9]{16}$/.test(name)),
      requestKind: req.headers.upgrade === 'websocket' ? 'websocket' : 'http', proofValid: hasOriginProof(req, core),
    }))
  }
  const server = http.createServer((req, res) => {
    const url = requestURL(req)
    if (!url || (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/'))) return json(res, 404, { error: '路径不存在。' })
    if (url.pathname === PREFIX + '/api/navigation-proof' && req.method === 'POST') {
      // A fresh authenticated HTML navigation supplies the short-lived ticket.
      // It lets a WebView prove its real Origin even without Referer/Fetch Metadata.
      const origin = navigationOrigin(req, desktopPort)
      if (!isAdmin(req) || !origin || !validNavigationTicket(req, core)) {
        rejected(req, origin ? 'navigation-ticket' : 'navigation-origin')
        return json(res, 403, { error: '连接凭据校验未通过，请从飞牛关闭并重新打开应用。' })
      }
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      issueOriginCookie(req, core, headers, origin)
      res.writeHead(200, headers)
      return res.end('{"ready":true}')
    }
    if (!isAdmin(req) || !httpOrigin(req, core, desktopPort)) {
      rejected(req)
      return json(res, 403, { error: '请通过飞牛管理员入口访问。' })
    }
    const route = url.pathname.slice(PREFIX.length)
    if (route === '/api/navigation-proof' && req.method === 'GET') {
      return json(res, 200, { ticket: navigationTicket(req, core) })
    }
    if (!route && req.method === 'GET') {
      res.writeHead(308, { location: PREFIX + '/' })
      return res.end()
    }
    if (route === '/' && req.method === 'GET') {
      const status = core.status()
      const page = shellTemplate.replace(/__FN_OPENCLAW_(STATUS|LOG|SCRIPT|NAVIGATION)__/g, (_, key) => {
        if (key === 'SCRIPT') return shellScript
        if (key === 'NAVIGATION') return navigationTicket(req, core)
        if (key === 'STATUS') return escapeHTML(status.maintenance?.stage === 'preparing-framework'
          ? '准备自动升级 · 目标 ' + status.maintenance.target
          : phases[status.phase] + ' · ' + status.version)
        return escapeHTML(core.tail() || '暂无运行日志。')
      })
      const headers = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': shellCSP,
        'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'cache-control': 'no-store' }
      setOriginCookie(req, core, headers, desktopPort)
      res.writeHead(200, headers)
      return res.end(page)
    }
    if (route === '/favicon.png' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(fs.readFileSync(new URL('../ui/images/icon_64.png', import.meta.url)))
    }
    const file = files.get(route)
    if (req.method === 'GET' && file) {
      const [name, mime] = file
      res.writeHead(200, { 'content-type': mime + '; charset=utf-8', 'content-security-policy': shellCSP,
        'x-content-type-options': 'nosniff', 'cache-control': 'no-store' })
      return res.end(fs.readFileSync(new URL('./' + name, import.meta.url)))
    }
    if (route === '/api/status' && req.method === 'GET') return json(res, 200, core.status())
    if (route === '/api/upstream' && req.method === 'GET') {
      return core.checkUpstream().then(value => json(res, 200, value))
        .catch(() => json(res, 503, { error: '无法检测上游版本，请检查网络后重试；当前内核不会改变。' }))
    }
    if (route === '/api/log' && req.method === 'GET') return json(res, 200, { log: core.tail() })
    if (route === '/api/snapshots' && req.method === 'GET') return json(res, 200, { snapshots: core.snapshots() })
    if (route === '/api/action' && req.method === 'POST') {
      if (req.headers['x-fn-openclaw-action'] !== '1') return json(res, 403, { error: '操作请求无效。' })
      const action = url.searchParams.get('action')
      if (action === 'cancel-update') { core.cancelMaintenance(); return json(res, 200, {}) }
      if (action === 'update') {
        const version = url.searchParams.get('version')
        if (!validVersion(version)) return json(res, 400, { error: '版本格式无效。' })
        if (acceptAction(core, res, action, version)) return json(res, 202, {})
        return
      }
      if (action === 'activate') {
        const approval = url.searchParams.get('approval')
        if (!/^[a-f0-9]{32}$/.test(approval ?? '')) return json(res, 400, { error: '请先完成兼容性检查。' })
        if (approval !== core.preparedKernel?.id) return json(res, 409, { error: '检查结果已失效，请重新检查。' })
        if (acceptAction(core, res, action, undefined, { approval, force: url.searchParams.get('force') === '1' })) return json(res, 202, {})
        return
      }
      if (action === 'rollback') {
        const restore = core.snapshots().find(item => item.name === url.searchParams.get('snapshot') && item.rollbackAvailable)
        if (!restore) return json(res, 400, { error: '没有可校验的回退快照。' })
        if (acceptAction(core, res, 'rollback', restore.version, { restore })) return json(res, 202, {})
        return
      }
      if (!['start', 'stop', 'restart'].includes(action)) return json(res, 400, { error: '未知操作。' })
      if (acceptAction(core, res, action)) return json(res, 202, {})
      return
    }
    if (route === '/open' && req.method === 'GET') {
      if (core.chatBlocked) return json(res, 503, { error: 'OpenClaw 正在更新或回滚，请在控制台查看进度。' })
      if (core.phase !== 'running' || core.available === false) return json(res, 503, { error: 'OpenClaw 正在维护或尚未启动。' })
      const headers = { location: UI_PATH + '/#token=' + core.token, 'referrer-policy': 'same-origin', 'cache-control': 'no-store' }
      setOriginCookie(req, core, headers, desktopPort)
      res.writeHead(303, headers)
      return res.end()
    }
    if (url.pathname === UI_PATH || url.pathname.startsWith(UI_PATH + '/')) {
      if (core.phase !== 'running' || core.available === false) return json(res, 503, { error: 'OpenClaw 正在维护或尚未启动。' })
      return proxyHTTP(req, res, url, core, desktopPort)
    }
    return json(res, 404, { error: '路径不存在。' })
  })
  server.on('upgrade', (req, socket, head) => {
    const url = requestURL(req)
    if (![UI_PATH, UI_PATH + '/'].includes(url?.pathname) ||
        !isAdmin(req) || !websocketOrigin(req, core, desktopPort) || core.phase !== 'running' || core.available === false) {
      rejected(req)
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
    const headers = backendHeaders(req, core.port)
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
    const upstream = http.request({
      hostname: '127.0.0.1', port: core.port, path: '/', method: 'GET', headers,
    })
    upstream.on('upgrade', (response, remote, rest) => {
      if (isRelayOrigin(new URL(req.headers.origin))) core.log?.('FN Connect WebSocket 来源校验已通过，上游连接已建立。')
      socket.write('HTTP/1.1 101 Switching Protocols\r\n' +
        response.rawHeaders.reduce((lines, value, index) => lines + value + (index % 2 ? '\r\n' : ': '), '') + '\r\n')
      if (rest.length) socket.write(rest)
      if (head.length) remote.write(head)
      remote.on('error', () => socket.destroy())
      socket.on('close', () => remote.destroy())
      remote.on('close', () => socket.destroy())
      socket.pipe(remote).pipe(socket)
    })
    upstream.on('response', response => { response.resume(); socket.destroy() })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
    socket.on('close', () => upstream.destroy())
    upstream.end()
  })
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { TRIM_APPDEST: app, TRIM_PKGVAR: data, TRIM_PKGETC: config, TRIM_PKGHOME: home } = process.env
  process.umask(0o077)
  const ca = '/etc/ssl/certs/ca-certificates.crt'
  // A separate internal port lets isolated diagnostics use the shipped
  // lifecycle without binding the production Gateway's listener.
  const port = Number(process.env.FN_OPENCLAW_CORE_PORT ?? CORE_PORT)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('内部 Gateway 端口无效。')
  const core = new Core({ data, config, home, port, npm: process.env.FN_OPENCLAW_NPM, ca: fs.existsSync(ca) && ca,
    updatePlugin: path.join(app, 'fn-update') })
  const server = createServer(core)
  const socket = path.join(app, 'app.sock')
  const adminSocket = path.join(data, 'run', 'core-control.sock')
  if (fs.existsSync(adminSocket)) {
    if (!fs.lstatSync(adminSocket).isSocket()) throw new Error('Core control socket path is occupied')
    fs.unlinkSync(adminSocket)
  }
  // Local CLI and console share the same lifecycle controls.
  const admin = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/status') return json(res, 200, core.status())
    if (req.method === 'GET' && req.url === '/snapshots') return json(res, 200, { snapshots: core.snapshots() })
    if (req.method === 'GET' && req.url === '/check-updates') {
      try { return json(res, 200, await core.checkUpstream()) }
      catch { return json(res, 503, { error: '无法检测上游版本，请检查网络后重试。' }) }
    }
    if (req.method === 'POST' && req.url === '/cancel-update') { core.cancelMaintenance(); return json(res, 200, {}) }
    if (req.method === 'POST' && req.url === '/prepare-latest') {
      if (core.preparedKernel) return json(res, 200, { prepared: core.preparedKernel.target })
      if (acceptAction(core, res, 'update')) return json(res, 202, {})
      return
    }
    const localURL = requestURL(req)
    if (req.method === 'POST' && localURL?.pathname.startsWith('/rollback/')) {
      const restore = core.snapshots().find(item => item.name === localURL.pathname.slice('/rollback/'.length) && item.rollbackAvailable)
      if (!restore) return json(res, 400, { error: '没有可校验的回退快照。' })
      if (acceptAction(core, res, 'rollback', restore.version, { restore })) return json(res, 202, {})
      return
    }
    const action = req.url?.slice(1)
    if (req.method === 'POST' && ['start', 'stop', 'restart'].includes(action)) {
      if (!acceptAction(core, res, action)) return
      if (action !== 'stop') return json(res, 202, {})
      await core.job
      const status = core.status()
      return json(res, status.phase === 'stopped' ? 200 : 500, status)
    }
    const version = localURL?.pathname.slice('/update/'.length)
    if (req.method !== 'POST' || !localURL?.pathname.startsWith('/update/') || !validVersion(version)) return json(res, 400, { error: '版本格式无效。' })
    if (acceptAction(core, res, 'update', version)) return json(res, 202, {})
  })
  admin.listen(adminSocket)
  server.listen(socket, () => {
    fs.chmodSync(socket, 0o600)
    core.action(core.paused ? 'stop' : 'boot')
  })
  const stop = async () => {
    if (core.closing) return
    admin.close()
    server.close()
    try { await core.close(); process.exit(0) }
    catch (error) { console.error(error.message); process.exit(1) }
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
