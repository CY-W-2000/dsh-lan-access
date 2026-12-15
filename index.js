/**
 * dsh-lan-access — Host half (v2).
 *
 * Two independently switchable network features over one password-less
 * localhost / password-protected LAN carrier:
 *
 *   ┌─ network port (localhost) ──────────────────────────────────────────┐
 *   │ 127.0.0.1:<port>  →  the real DSH web GUI, for this machine only    │
 *   │ 0.0.0.0:<port>    →  the same GUI for LAN devices, password-gated   │
 *   └─────────────────────────────────────────────────────────────────────┘
 *   ┌─ chat-only window (separate port) ──────────────────────────────────┐
 *   │ 0.0.0.0:<chatPort> → token-gated mini chat window + HTTP API that  │
 *   │                      other agents call to open conversations in    │
 *   │                      the host's default workspace                 │
 *   └─────────────────────────────────────────────────────────────────────┘
 *
 * The "network port" switch starts the reverse proxy listener bound to
 * loopback; the "LAN share" switch rebinds the same listener to 0.0.0.0 and
 * requires the access password. Requests that arrive over loopback are the
 * machine owner's own: they skip the password and may change settings.
 * Requests forwarded from a LAN client carry the gateway marker header and are
 * read-only for the settings API.
 *
 * The chat-only half lives in ./chat-host.js and drives conversations through
 * the Host's public `ctx.sessionController` (the same service the Web UI uses),
 * so every conversation is an ordinary Session in the default Workspace.
 *
 * All settings apply immediately: the settings page posts one field per
 * control to `POST /dsh-lan/api/update`; there is no save step.
 */

import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { createChatGateway, createChatToken } from './chat-host.js'

/** Cordis plugin name (matches the Loader row's package specifier). */
export const name = 'dsh-lan-access'

/** Services required before this plugin may mount. */
export const inject = ['webServer', 'connection', 'sessionController', 'workspaceRegistry', 'workingDirectory', 'sessions', 'agents']

// ── Wire contract shared with client.js ─────────────────────────────────────

/** Loopback API prefix served by the DSH web server (no trailing slash: prefix routes are path-aware). */
const API_PREFIX = '/dsh-lan'
/** Settings operations below that prefix. */
const API_STATE = 'api/state'
const API_UPDATE = 'api/update'
const API_LEGACY_SAVE = 'api/save'
/** Marker header added to requests forwarded for a LAN client; presence means read-only. */
const GATEWAY_MARKER = 'x-dsh-lan-gateway'
/**
 * Random per-activation secret the gateway attaches when forwarding a request
 * to the loopback DSH web server. The plugin registers a Connection
 * authentication provider that exchanges it for an owner Peer (DSH 0.3+).
 */
const BRIDGE_HEADER = 'x-dsh-lan-bridge'
/** Gateway browser-session cookie name. */
const COOKIE_NAME = 'dsh_lan_session'
/** Gateway-internal paths on the network listener. */
const LOGIN_PATH = '/__dsh_lan/login'
const LOGOUT_PATH = '/__dsh_lan/logout'

// ── Tuning ──────────────────────────────────────────────────────────────────

const DEFAULT_PORT = 8090
const DEFAULT_CHAT_PORT = 8091
const MIN_PORT = 1
const MAX_PORT = 65535
const MIN_PASSWORD_LENGTH = 4
const MAX_PASSWORD_LENGTH = 128
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_API_BODY_BYTES = 256 * 1024
const MAX_LOGIN_BODY_BYTES = 8 * 1024
const HTTP_IDLE_TIMEOUT_MS = 5 * 60 * 1000
const TOKEN_FETCH_TIMEOUT_MS = 8_000
const AUTH_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

// ── Small utilities ─────────────────────────────────────────────────────────

/**
 * Write an HTML response with a strict, self-contained CSP.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {string} html complete document.
 */
function writeHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'",
  })
  res.end(html)
}

/**
 * Write a JSON response.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {unknown} value JSON body.
 */
function writeJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

/** One request-level failure carrying the status the API should answer. */
class GatewayError extends Error {
  /**
   * @param {string} code stable error code for the client.
   * @param {string} message human-readable message.
   * @param {number} [status] HTTP status, default 400.
   */
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

/**
 * Read a full request body with a byte cap.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {number} limit maximum accepted bytes.
 * @returns {Promise<Buffer>} body bytes.
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new GatewayError('body-too-large', 'request body is too large', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * Compare two strings without leaking their common prefix length.
 * @param {string} a first value.
 * @param {string} b second value.
 * @returns {boolean} whether they are equal.
 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Escape a string for HTML text/attribute context.
 * @param {unknown} value raw value.
 * @returns {string} escaped text.
 */
function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Message of an unknown error.
 * @param {unknown} error caught value.
 * @returns {string} diagnostic text.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The HTTP(S) request factory matching one DSH listener origin.
 * @param {URL} target the DSH listener origin.
 * @returns {typeof httpRequest} `node:http` or `node:https` request.
 */
function upstreamRequest(target) {
  return target.protocol === 'https:' ? httpsRequest : httpRequest
}

/**
 * Connection options for one exchange with the DSH listener.
 * @param {URL} target the DSH listener origin.
 * @returns {{hostname: string, port: number, rejectUnauthorized?: boolean}} options.
 */
function upstreamConnectionOptions(target) {
  const secure = target.protocol === 'https:'
  return {
    hostname: target.hostname,
    port: target.port === '' ? (secure ? 443 : 80) : Number(target.port),
    ...(secure ? { rejectUnauthorized: false } : {}),
  }
}

/**
 * Parse a Cookie header into a name → value map.
 * @param {string | undefined} header raw Cookie header.
 * @returns {Map<string, string>} parsed cookies.
 */
function parseCookies(header) {
  const cookies = new Map()
  if (typeof header !== 'string') return cookies
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
  }
  return cookies
}

/**
 * Join the client's non-gateway cookies with the Host's own DSH cookie.
 * @param {string | undefined} clientCookie raw incoming Cookie header.
 * @param {string} hostCookie "name=value" of the DSH browser-session cookie.
 * @returns {string} Cookie header for the upstream request.
 */
function mergeCookies(clientCookie, hostCookie) {
  const parts = []
  for (const [key, value] of parseCookies(clientCookie)) {
    if (key === COOKIE_NAME || key.startsWith('dsh-auth-') || key.length === 0) continue
    parts.push(`${key}=${value}`)
  }
  if (hostCookie.length > 0) parts.push(hostCookie)
  return parts.join('; ')
}

/**
 * Validate a port number.
 * @param {unknown} value candidate.
 * @param {string} [field] field name for the message.
 * @returns {number} valid port.
 */
function portOf(value, field = 'port') {
  const port = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new GatewayError('invalid-port', `${field} must be an integer between ${MIN_PORT} and ${MAX_PORT}`)
  }
  return port
}

/**
 * Validate an absolute expiry timestamp.
 * @param {unknown} value candidate (epoch ms or null/undefined).
 * @returns {number | null} valid timestamp or null.
 */
function expiresAtOf(value) {
  if (value === null || value === undefined) return null
  const time = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(time) || time <= 0) throw new GatewayError('invalid-expiry', 'expiry must be an absolute timestamp or null')
  return Math.floor(time)
}

/**
 * Validate a new password.
 * @param {unknown} value candidate.
 * @returns {string} valid password.
 */
function passwordOf(value) {
  if (typeof value !== 'string') throw new GatewayError('invalid-password', 'password must be a string')
  if (value.length < MIN_PASSWORD_LENGTH) throw new GatewayError('invalid-password', `password must be at least ${MIN_PASSWORD_LENGTH} characters`)
  if (value.length > MAX_PASSWORD_LENGTH) throw new GatewayError('invalid-password', `password must be at most ${MAX_PASSWORD_LENGTH} characters`)
  return value
}

/**
 * Hash a password with scrypt and a fresh random salt.
 * @param {string} password plaintext password.
 * @returns {{salt: string, hash: string}} stored record.
 */
function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64, SCRYPT_OPTIONS).toString('hex')
  return { salt, hash }
}

/**
 * Verify a password against a stored record in constant time.
 * @param {string} password candidate password.
 * @param {{salt: string, hash: string} | null} record stored record.
 * @returns {boolean} whether the password matches.
 */
function verifyPassword(password, record) {
  if (record === null || typeof record.salt !== 'string' || typeof record.hash !== 'string') return false
  try {
    const expected = Buffer.from(record.hash, 'hex')
    const actual = scryptSync(password, record.salt, expected.length, SCRYPT_OPTIONS)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

/**
 * Whether a socket address is loopback.
 * @param {string | undefined} address socket remote address.
 * @returns {boolean} loopback when true.
 */
function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Whether the request comes from this machine.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {boolean} loopback when true.
 */
function isLoopbackRequest(req) {
  return isLoopbackAddress(req.socket.remoteAddress)
}

/**
 * Whether the request prefers Chinese copy.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {boolean} Chinese when true.
 */
function prefersChinese(req) {
  const accept = typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'].toLowerCase() : ''
  if (accept.length === 0) return true
  const first = accept.split(',')[0] ?? ''
  if (first.startsWith('zh')) return true
  if (first.startsWith('en')) return false
  return accept.includes('zh')
}

/**
 * Sanitize a `next` target to a local absolute path.
 * @param {unknown} value raw value.
 * @returns {string} a path beginning with "/", or "/".
 */
function safeNext(value) {
  if (typeof value !== 'string') return '/'
  const normalized = value.replaceAll('\\', '/')
  if (!normalized.startsWith('/') || normalized.startsWith('//')) return '/'
  if (normalized.includes('\r') || normalized.includes('\n')) return '/'
  return normalized
}

/**
 * Whether a request is a top-level browser navigation.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {boolean} whether an HTML page is acceptable.
 */
function wantsHtml(req) {
  const accept = typeof req.headers.accept === 'string' ? req.headers.accept.toLowerCase() : ''
  return accept.includes('text/html') || accept.includes('application/xhtml')
}

/**
 * Deep-clone the plain persisted configuration.
 * @param {any} value configuration.
 * @returns {any} detached copy.
 */
function cloneConfig(value) {
  return JSON.parse(JSON.stringify(value))
}

// ── Gateway pages ───────────────────────────────────────────────────────────

/**
 * Shared page shell for the gateway's own HTML documents.
 * @param {{title: string, lang: string, body: string}} input document parts.
 * @returns {string} complete document.
 */
function pageShell({ title, lang, body }) {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9; --card: #ffffff; --text: #1c1d20; --muted: #6b7078;
    --line: #e3e5e9; --accent: #3d7bff; --accent-hover: #2f68e0; --error: #d92d20;
    --warn: #b54708; --input: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #16171a; --card: #1f2125; --text: #eceef2; --muted: #9aa0aa; --line: #2e3137; --accent: #5b8dff; --accent-hover: #467ef2; --error: #ff6b5e; --warn: #f0b45c; --input: #17181b; }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background: var(--bg); color: var(--text);
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  main { width: 100%; max-width: 380px; }
  .brand { display: flex; align-items: center; gap: 10px; justify-content: center; margin-bottom: 22px; color: var(--muted); font-size: 13px; letter-spacing: .2px; }
  .brand svg { width: 26px; height: 26px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 26px 24px; box-shadow: 0 12px 32px rgba(0,0,0,.10); }
  h1 { font-size: 19px; line-height: 1.3; margin: 0 0 6px; font-weight: 600; }
  p.lead { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  label { display: block; font-size: 12.5px; font-weight: 600; margin: 0 0 6px; }
  input[type=password] {
    width: 100%; height: 40px; padding: 0 12px; border-radius: 10px;
    border: 1px solid var(--line); background: var(--input); color: var(--text); font-size: 14px;
  }
  input[type=password]:focus { outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 1px; border-color: var(--accent); }
  button {
    width: 100%; height: 40px; margin-top: 16px; border: 0; border-radius: 10px;
    background: var(--accent); color: #fff; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: var(--accent-hover); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .error { margin: 0 0 14px; padding: 9px 11px; border-radius: 9px; font-size: 12.5px; color: var(--error); background: color-mix(in srgb, var(--error) 12%, transparent); border: 1px solid color-mix(in srgb, var(--error) 34%, transparent); }
  .note { margin: 16px 0 0; font-size: 12px; color: var(--muted); text-align: center; }
  .icon { display: flex; justify-content: center; margin-bottom: 14px; }
  .icon svg { width: 44px; height: 44px; }
</style>
</head>
<body><main>${body}</main></body>
</html>`
}

/**
 * Small inline SVG mark shared by every gateway page.
 * @returns {string} svg markup.
 */
function markSvg() {
  return '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="4" y="4" width="56" height="56" rx="14" fill="#3d7bff"/><circle cx="23" cy="27" r="6" fill="none" stroke="#eaf1ff" stroke-width="2.6"/><circle cx="43" cy="21" r="3.6" fill="#eaf1ff"/><circle cx="45" cy="39" r="4.6" fill="#eaf1ff" opacity=".92"/><path d="M28.4 24.2 39.4 21.8M28.3 30.4 40.4 37.4" stroke="#cfe0ff" stroke-width="2.4" stroke-linecap="round"/><rect x="33.5" y="43" width="18" height="13" rx="3.4" fill="#0d2a66" stroke="#eaf1ff" stroke-width="2"/><path d="M37.6 43v-2.6a4.9 4.9 0 0 1 9.8 0V43" fill="none" stroke="#eaf1ff" stroke-width="2" stroke-linecap="round"/></svg>'
}

/**
 * Render the password form shown to LAN clients.
 * @param {import('node:http').IncomingMessage} req request (for language).
 * @param {{message?: string, next?: string}} [options] page options.
 * @returns {string} page document.
 */
function renderLoginPage(req, options = {}) {
  const zh = prefersChinese(req)
  const message = options.message ?? ''
  const next = options.next ?? '/'
  const title = zh ? '局域网访问' : 'LAN access'
  const body = `
  <div class="brand">${markSvg()}<span>DeepSeek Harness</span></div>
  <div class="card">
    <div class="icon"><svg viewBox="0 0 64 64" aria-hidden="true"><rect x="8" y="8" width="48" height="48" rx="12" fill="color-mix(in srgb, currentColor 8%, transparent)"/><rect x="20" y="29" width="24" height="17" rx="4" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M24 29v-4a8 8 0 0 1 16 0v4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="32" cy="37" r="2.2" fill="currentColor"/></svg></div>
    <h1>${zh ? '输入访问密码' : 'Enter access password'}</h1>
    <p class="lead">${zh ? '这台设备正在局域网内访问 DeepSeek Harness，请输入主机设置的访问密码。' : 'This device is reaching DeepSeek Harness over the local network. Enter the access password set on the host machine.'}</p>
    ${message.length > 0 ? `<p class="error">${escapeHtml(message)}</p>` : ''}
    <form method="post" action="${LOGIN_PATH}" autocomplete="off">
      <input type="hidden" name="next" value="${escapeHtml(next)}">
      <label for="password">${zh ? '访问密码' : 'Password'}</label>
      <input id="password" name="password" type="password" autofocus required autocomplete="current-password" placeholder="${zh ? '请输入密码' : 'Password'}">
      <button type="submit">${zh ? '进入' : 'Continue'}</button>
    </form>
    <p class="note">${zh ? '密码由运行 DSH 的主机在 设置 → 局域网访问 中管理。' : 'Managed on the host machine under Settings → LAN access.'}</p>
  </div>`
  return pageShell({ title, lang: zh ? 'zh-CN' : 'en', body })
}

/**
 * Render a terminal notice page (expired / not configured).
 * @param {import('node:http').IncomingMessage} req request.
 * @param {{title: string, titleEn: string, message: string, messageEn: string, tone?: 'warn' | 'error'}} options page content.
 * @returns {string} page document.
 */
function renderNoticePage(req, options) {
  const zh = prefersChinese(req)
  const tone = options.tone === 'error' ? 'var(--error)' : 'var(--warn)'
  const displayTitle = zh ? options.title : options.titleEn
  const displayMessage = zh ? options.message : options.messageEn
  const body = `
  <div class="brand">${markSvg()}<span>DeepSeek Harness</span></div>
  <div class="card">
    <h1 style="color:${tone}">${escapeHtml(displayTitle)}</h1>
    <p class="lead">${escapeHtml(displayMessage)}</p>
    <p class="note">${zh ? '请在主机上打开 设置 → 局域网访问 调整配置。' : 'Adjust the gateway under Settings → LAN access on the host machine.'}</p>
  </div>`
  return pageShell({ title: displayTitle, lang: zh ? 'zh-CN' : 'en', body })
}

// ── Plugin body ─────────────────────────────────────────────────────────────

/**
 * Mount the v2 gateway: persisted settings, the loopback settings API, the
 * localhost/LAN reverse proxy listener, and the chat-only gateway.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 */
export function apply(ctx) {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  const stateDir = join(home, 'lan-access')
  const statePath = join(stateDir, 'state.json')

  /**
   * @typedef {{
   *   version: 4,
   *   portEnabled: boolean,
   *   lanShared: boolean,
   *   port: number,
   *   password: {salt: string, hash: string} | null,
   *   passwordless: boolean,
   *   expiresAt: number | null,
   *   secret: string,
   *   chat: {
   *     enabled: boolean,
   *     port: number,
   *     token: string,
   *     passwordless: boolean,
   *     expiresAt: number | null,
   *     workspaceId: string | null,
   *     conversations: Array<Record<string, any>>,
   *   }
   * }} PersistedState
   */

  /**
   * Default persisted configuration.
   * @returns {PersistedState} defaults.
   */
  function defaultConfig() {
    return {
      version: 4,
      portEnabled: false,
      lanShared: false,
      port: DEFAULT_PORT,
      password: null,
      passwordless: false,
      expiresAt: null,
      secret: randomBytes(32).toString('hex'),
      chat: {
        enabled: false,
        port: DEFAULT_CHAT_PORT,
        token: createChatToken(),
        passwordless: false,
        expiresAt: null,
        workspaceId: null,
        conversations: [],
      },
    }
  }

  /**
   * Read the persisted state, migrating the v1 single-switch shape.
   * @returns {PersistedState} complete state.
   */
  function loadPersisted() {
    const fallback = defaultConfig()
    let raw
    try {
      raw = readFileSync(statePath, 'utf8')
    } catch {
      return fallback
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return fallback
    }
    if (parsed === null || typeof parsed !== 'object') return fallback
    const record = /** @type {Record<string, any>} */ (parsed)
    const state = fallback
    if (typeof record.secret === 'string' && record.secret.length >= 32) state.secret = record.secret
    const port = Number(record.port)
    if (Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT) state.port = port
    const password = record.password
    if (password !== null && typeof password === 'object' && typeof password.salt === 'string' && typeof password.hash === 'string') {
      state.password = { salt: password.salt, hash: password.hash }
    }
    if (typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) && record.expiresAt > 0) state.expiresAt = record.expiresAt
    if (record.version === 2 || record.version === 3 || record.version === 4) {
      state.portEnabled = record.portEnabled === true
      state.lanShared = record.lanShared === true && record.portEnabled === true
      state.passwordless = record.passwordless === true
      const chat = record.chat
      if (chat !== null && typeof chat === 'object') {
        state.chat.enabled = chat.enabled === true
        const chatPort = Number(chat.port)
        if (Number.isInteger(chatPort) && chatPort >= MIN_PORT && chatPort <= MAX_PORT) state.chat.port = chatPort
        if (typeof chat.token === 'string' && chat.token.length >= 20) state.chat.token = chat.token
        state.chat.passwordless = chat.passwordless === true
        if (typeof chat.expiresAt === 'number' && Number.isFinite(chat.expiresAt) && chat.expiresAt > 0) state.chat.expiresAt = chat.expiresAt
        if (typeof chat.workspaceId === 'string' && chat.workspaceId.length > 0) state.chat.workspaceId = chat.workspaceId
        if (Array.isArray(chat.conversations)) {
          state.chat.conversations = chat.conversations.filter(item => item !== null && typeof item === 'object' && typeof item.id === 'string')
        }
      }
    } else {
      // v1: one `enabled` switch meant "listening on 0.0.0.0 with a password".
      state.portEnabled = record.enabled === true
      state.lanShared = record.enabled === true && state.password !== null
    }
    if (!state.portEnabled) state.lanShared = false
    if (state.chat.port === state.port) state.chat.port = state.port === DEFAULT_CHAT_PORT ? DEFAULT_CHAT_PORT + 1 : DEFAULT_CHAT_PORT
    return state
  }

  /** @type {PersistedState} */
  let config = loadPersisted()
  /** @type {string | null} */
  let gatewayError = null
  /** @type {string | null} */
  let lastLanguage = 'zh'

  /** Persist {@link config} atomically with owner-only permissions. */
  function persist() {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const temporary = `${statePath}.tmp`
    writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, statePath)
    try {
      chmodSync(statePath, 0o600)
    } catch {
      // Windows ignores POSIX modes; the file is still inside the user profile.
    }
  }

  /** Ensure a chat token exists (it is the bearer credential for the chat API). */
  function ensureChatToken() {
    if (typeof config.chat.token !== 'string' || config.chat.token.length < 20) {
      config.chat.token = createChatToken()
      persist()
    }
  }

  // ── Chat-only gateway ────────────────────────────────────────────────────

  /**
   * Rank an interface by name: physical adapters first, VPN/Hyper-V/container
   * virtual adapters last (their addresses are rarely reachable by peers).
   * @param {string} name interface name.
   * @returns {number} sort rank.
   */
  function interfaceRank(name) {
    const lower = name.toLowerCase()
    if (/vethernet|hyper-v|virtual|vmware|vbox|virtualbox|docker|wsl|tap-|tun\d|bluetooth|蓝牙|vpn|zerotier|tailscale/.test(lower)) return 3
    if (/ethernet|以太网|wlan|wi-?fi|wireless|无线/.test(lower)) return 0
    return 1
  }

  /**
   * Rank an IPv4 address for display: private ranges first, APIPA last.
   * @param {string} address IPv4 literal.
   * @returns {number} sort rank.
   */
  function addressRank(address) {
    if (address.startsWith('192.168.') || address.startsWith('10.')) return 0
    const parts = address.split('.').map(Number)
    if (parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 1
    if (address.startsWith('169.254.')) return 3
    return 2
  }

  /**
   * LAN IPv4 addresses of this machine, best first.
   * @returns {string[]} addresses.
   */
  function lanAddresses() {
    const interfaces = networkInterfaces()
    const candidates = []
    for (const [name, entries] of Object.entries(interfaces)) {
      if (entries === undefined) continue
      for (const entry of entries) {
        const family = typeof entry.family === 'string' ? entry.family : String(entry.family)
        if (family !== 'IPv4' || entry.internal) continue
        candidates.push({ name, address: entry.address })
      }
    }
    candidates.sort((a, b) => interfaceRank(a.name) - interfaceRank(b.name)
      || addressRank(a.address) - addressRank(b.address)
      || a.address.localeCompare(b.address))
    const seen = new Set()
    const ordered = []
    for (const candidate of candidates) {
      if (seen.has(candidate.address)) continue
      seen.add(candidate.address)
      ordered.push(candidate.address)
    }
    const usable = ordered.filter(address => !address.startsWith('169.254.'))
    return usable.length > 0 ? usable : ordered
  }

  const chat = createChatGateway({
    ctx,
    getConfig: () => config,
    persist,
    lanAddresses,
  })

  // ── Gateway authentication ──────────────────────────────────────────────

  /**
   * Whether the configured LAN expiry has passed.
   * @returns {boolean} true once expired.
   */
  function isExpired() {
    return config.expiresAt !== null && Date.now() >= config.expiresAt
  }

  /**
   * Sign one gateway session cookie value.
   * @param {number} nowMs current time.
   * @returns {string} signed cookie value.
   */
  function signSession(nowMs) {
    const hardCap = config.expiresAt === null ? Number.POSITIVE_INFINITY : config.expiresAt
    const expiresAtMs = Math.min(nowMs + SESSION_TTL_MS, hardCap)
    const payload = Buffer.from(JSON.stringify({
      v: 1,
      iat: Math.floor(nowMs / 1000),
      exp: Math.floor(expiresAtMs / 1000),
      n: randomBytes(6).toString('hex'),
    })).toString('base64url')
    const signature = createHmac('sha256', Buffer.from(config.secret, 'hex')).update(payload).digest('base64url')
    return `${payload}.${signature}`
  }

  /**
   * Validate a gateway session cookie value.
   * @param {unknown} value raw cookie value.
   * @returns {{exp: number} | null} payload when valid.
   */
  function verifySession(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null
    const dot = value.lastIndexOf('.')
    if (dot <= 0) return null
    const payload = value.slice(0, dot)
    const signature = value.slice(dot + 1)
    const expected = createHmac('sha256', Buffer.from(config.secret, 'hex')).update(payload).digest('base64url')
    if (!safeEqual(signature, expected)) return null
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1 || typeof parsed.exp !== 'number') return null
      if (parsed.exp * 1000 <= Date.now()) return null
      if (isExpired()) return null
      return { exp: parsed.exp }
    } catch {
      return null
    }
  }

  /**
   * The gateway session behind a request, if any.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {{exp: number} | null} session when authenticated.
   */
  function sessionOf(req) {
    return verifySession(parseCookies(req.headers.cookie).get(COOKIE_NAME))
  }

  /**
   * Client address used for login throttling.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {string} stable address key.
   */
  function clientIp(req) {
    return req.socket.remoteAddress ?? ''
  }

  /** @type {Map<string, {first: number, count: number, until: number}>} */
  const attempts = new Map()

  /**
   * Current throttle record, pruning stale entries.
   * @param {string} ip client address.
   * @returns {{first: number, count: number, until: number} | null} record.
   */
  function throttleOf(ip) {
    const record = attempts.get(ip)
    if (record === undefined) return null
    if (Date.now() - record.first > 10 * 60 * 1000) {
      attempts.delete(ip)
      return null
    }
    return record
  }

  /**
   * Record one failed login attempt and arm a backoff window.
   * @param {string} ip client address.
   */
  function recordFailure(ip) {
    const now = Date.now()
    const record = throttleOf(ip) ?? { first: now, count: 0, until: 0 }
    record.count += 1
    if (record.count >= 5) {
      record.until = now + Math.min(15 * 60 * 1000, 5 * 1000 * 2 ** (record.count - 5))
    }
    attempts.set(ip, record)
    if (attempts.size > 1000) {
      for (const [key, value] of attempts) {
        if (now - value.first > 10 * 60 * 1000) attempts.delete(key)
      }
    }
  }

  // ── DSH browser-session cookie acquisition ──────────────────────────────

  /** @type {string | null} */
  let gatewayOrigin = null

  /**
   * The DSH home origin currently serving the GUI.
   * @returns {string | null} loopback origin.
   */
  function originOf() {
    try {
      gatewayOrigin = ctx.webServer.getOrigin()
      return gatewayOrigin
    } catch {
      return null
    }
  }

  /** @type {{cookie: string, at: number} | null} */
  let authCache = null
  /** @type {Promise<{cookie: string, at: number}> | null} */
  let authPromise = null

  /**
   * One loopback GET request that never follows redirects.
   * @param {string} url absolute loopback URL.
   * @returns {Promise<{status: number | undefined, headers: import('node:http').IncomingHttpHeaders}>} response facts.
   */
  function loopbackGet(url) {
    return new Promise((resolve, reject) => {
      const target = new URL(url)
      const request = upstreamRequest(target)({
        ...upstreamConnectionOptions(target),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        agent: false,
        headers: { accept: 'text/html' },
      }, response => {
        response.resume()
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers }))
        response.on('error', reject)
      })
      request.setTimeout(TOKEN_FETCH_TIMEOUT_MS, () => request.destroy(new Error('DSH token exchange timed out')))
      request.on('error', reject)
      request.end()
    })
  }

  /**
   * Exchange the process launch token for the DSH browser-session cookie.
   * @returns {Promise<{cookie: string, at: number}>} cached cookie record.
   */
  async function acquireAuthCookie() {
    const origin = originOf()
    if (origin === null) throw new Error('the DSH web server is not listening yet')
    if (typeof ctx.connection?.authenticatedUrl !== 'function') throw new Error('this composition carries no browser connection service')
    const url = ctx.connection.authenticatedUrl(`${origin.replace(/\/+$/, '')}/`)
    const response = await loopbackGet(url)
    const raw = response.headers['set-cookie']
    const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
    const pairs = []
    for (const entry of entries) {
      const separator = entry.indexOf(';')
      const pair = (separator < 0 ? entry : entry.slice(0, separator)).trim()
      const equals = pair.indexOf('=')
      if (equals > 0 && equals < pair.length - 1) pairs.push(pair)
    }
    if (pairs.length === 0) throw new Error(`DSH token exchange answered HTTP ${response.status ?? '?'} without a session cookie`)
    return { cookie: pairs.join('; '), at: Date.now() }
  }

  /**
   * Resolve the cached DSH cookie, exchanging it at most once at a time.
   * @param {boolean} [force] discard the cache first (used after a 401).
   * @returns {Promise<{cookie: string, at: number}>} cookie record.
   */
  function ensureAuthCookie(force = false) {
    if (force) authCache = null
    if (authCache !== null && Date.now() - authCache.at < AUTH_CACHE_TTL_MS) return Promise.resolve(authCache)
    if (authPromise !== null) return authPromise
    authPromise = acquireAuthCookie()
      .then(record => {
        authCache = record
        return record
      })
      .finally(() => {
        authPromise = null
      })
    return authPromise
  }

  // ── Loopback bridge authentication (DSH 0.3+) ────────────────────────────

  /** @type {string | null} */
  let bridgeSecret = null
  /** @type {any} */
  let bridgePeer = null
  /** @type {(() => void) | null} */
  let disposeBridgeProvider = null

  /**
   * Register an owner credential with DSH's Connection authentication
   * registry. The gateway attaches this secret when it forwards a request to
   * the loopback web server; DSH admits that request as an owner Peer. Builds
   * without the provider registry keep using the launch-token cookie exchange.
   * @returns {boolean} whether the bridge is available.
   */
  function ensureBridge() {
    if (bridgeSecret !== null) return true
    const connection = ctx.connection
    // `connection.authentication` is an optional service (DSH 0.3+ only): read it
    // without an inject requirement so older builds keep the cookie fallback.
    const authentication = typeof ctx.get === 'function' ? ctx.get('connection.authentication') : undefined
    if (connection === null || typeof connection !== 'object') return false
    if (typeof connection.createPeer !== 'function' || typeof authentication?.register !== 'function') return false
    const secret = randomBytes(32).toString('hex')
    const peer = connection.createPeer({ principal: { kind: 'owner' } })
    const dispose = authentication.register({
      authenticate(request) {
        const headers = request?.headers
        // Some verification paths pass Node's plain header object; the web-app
        // root resource passes a Fetch Headers instance.
        const value = headers === undefined || headers === null
          ? undefined
          : typeof headers.get === 'function' ? headers.get(BRIDGE_HEADER) : headers[BRIDGE_HEADER]
        if (typeof value !== 'string' || !safeEqual(value, secret)) return undefined
        if (peer?.signal?.aborted === true) return undefined
        return peer
      },
    })
    bridgePeer = peer
    disposeBridgeProvider = typeof dispose === 'function' ? dispose : null
    bridgeSecret = secret
    return true
  }

  /** Withdraw the bridge authentication registration and dispose its Peer. */
  function disposeBridge() {
    if (disposeBridgeProvider !== null) {
      try {
        disposeBridgeProvider()
      } catch {
        // The owning scope may already be disposed.
      }
      disposeBridgeProvider = null
    }
    const peer = bridgePeer
    bridgePeer = null
    bridgeSecret = null
    if (peer !== null && typeof peer.dispose === 'function') {
      void Promise.resolve(peer.dispose()).catch(() => undefined)
    }
  }

  // ── Network listener: password gate, login handling, proxy ──────────────

  /** @type {import('node:http').Server | null} */
  let gatewayServer = null
  /** @type {string} */
  let gatewayBind = '127.0.0.1'
  /** @type {Set<import('node:stream').Duplex>} */
  const upgradedSockets = new Set()

  /**
   * Answer a request with the HTML login form.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {{status?: number, message?: string, next?: string}} [options] page options.
   */
  function sendLoginPage(req, res, options = {}) {
    writeHtml(res, options.status ?? 200, renderLoginPage(req, options))
  }

  /**
   * Reject a request that has no valid gateway session.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} pathname request path.
   */
  function rejectUnauthenticated(req, res, pathname) {
    if (req.method === 'GET' && wantsHtml(req)) {
      sendLoginPage(req, res, { next: safeNext(pathname) })
      return
    }
    writeJson(res, 401, { ok: false, error: { code: 'lan-unauthorized', message: 'LAN access requires the gateway password' } })
  }

  /**
   * Expired-gateway answer (LAN clients only).
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  function rejectExpired(req, res) {
    writeHtml(res, 403, renderNoticePage(req, {
      title: '局域网访问已过期',
      titleEn: 'LAN access expired',
      message: '局域网分享已经到期，请在主机上调整过期时间或关闭分享。',
      messageEn: 'LAN sharing has expired. Extend the expiry or turn sharing off on the host machine.',
      tone: 'warn',
    }))
  }

  /**
   * Missing-password answer (LAN clients only).
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  function rejectUnconfigured(req, res) {
    writeHtml(res, 503, renderNoticePage(req, {
      title: '尚未设置访问密码',
      titleEn: 'No access password yet',
      message: '主机开启了局域网分享但还没有设置访问密码，请在主机设置页设置密码。',
      messageEn: 'The host enabled LAN sharing without an access password. Set one in the host settings page.',
      tone: 'warn',
    }))
  }

  /**
   * Handle GET/POST of the login path.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed request URL.
   */
  async function handleLogin(req, res, url) {
    if (isExpired()) {
      rejectExpired(req, res)
      return
    }
    if (config.passwordless) {
      // Open LAN access: there is no password gate to show.
      res.writeHead(302, { location: safeNext(url.searchParams.get('next')), 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (config.password === null) {
      rejectUnconfigured(req, res)
      return
    }
    const zh = prefersChinese(req)
    if (req.method === 'GET') {
      sendLoginPage(req, res, { next: safeNext(url.searchParams.get('next')) })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'GET, POST', 'content-type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }
    const ip = clientIp(req)
    const throttle = throttleOf(ip)
    if (throttle !== null && throttle.until > Date.now()) {
      const waitSeconds = Math.ceil((throttle.until - Date.now()) / 1000)
      sendLoginPage(req, res, {
        status: 429,
        message: zh ? `尝试过于频繁，请 ${waitSeconds} 秒后再试。` : `Too many attempts. Try again in ${waitSeconds} seconds.`,
      })
      return
    }
    let body
    try {
      body = await readBody(req, MAX_LOGIN_BODY_BYTES)
    } catch {
      sendLoginPage(req, res, { status: 413, message: zh ? '请求过大。' : 'Request body is too large.' })
      return
    }
    const form = new URLSearchParams(body.toString('utf8'))
    const password = form.get('password') ?? ''
    const next = safeNext(form.get('next'))
    if (!verifyPassword(password, config.password)) {
      recordFailure(ip)
      await new Promise(resolve => setTimeout(resolve, 400))
      sendLoginPage(req, res, {
        status: 401,
        message: zh ? '密码不正确，请重试。' : 'Incorrect password. Try again.',
        next,
      })
      return
    }
    attempts.delete(ip)
    const nowMs = Date.now()
    const hardCap = config.expiresAt === null ? Number.POSITIVE_INFINITY : config.expiresAt
    const expiresAtMs = Math.min(nowMs + SESSION_TTL_MS, hardCap)
    const remainingSeconds = Math.floor((expiresAtMs - nowMs) / 1000)
    if (remainingSeconds < 1) {
      rejectExpired(req, res)
      return
    }
    const cookie = `${COOKIE_NAME}=${signSession(nowMs)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${remainingSeconds}`
    res.writeHead(303, { location: next, 'set-cookie': cookie, 'cache-control': 'no-store' })
    res.end()
  }

  /**
   * Handle the logout path: drop the cookie and return to the login form.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  function handleLogout(req, res) {
    res.writeHead(303, {
      location: LOGIN_PATH,
      'set-cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      'cache-control': 'no-store',
    })
    res.end()
  }

  /**
   * Build the upstream request headers for one forwarded HTTP request.
   * @param {import('node:http').IncomingMessage} req incoming request.
   * @param {URL} target upstream origin.
   * @param {string} hostCookie DSH browser-session cookie pair ('' in bridge mode).
   * @param {string} clientOrigin origin the browser used.
   * @param {boolean} lanClient whether the request arrived over the LAN.
   * @param {string | null} bridgeSecretValue bridge secret, or null for cookie mode.
   * @returns {Record<string, string | string[]>} headers.
   */
  function forwardHeaders(req, target, hostCookie, clientOrigin, lanClient, bridgeSecretValue) {
    /** @type {Record<string, string | string[]>} */
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (key === 'host' || key === 'cookie' || key === 'connection' || key === 'proxy-connection' || key === 'expect' || key === GATEWAY_MARKER || key === BRIDGE_HEADER) continue
      headers[key] = value
    }
    headers.host = target.host
    if (typeof headers.origin === 'string') headers.origin = target.origin
    if (typeof headers.referer === 'string' && headers.referer.startsWith(clientOrigin)) {
      headers.referer = `${target.origin}${headers.referer.slice(clientOrigin.length)}`
    }
    headers.cookie = mergeCookies(req.headers.cookie, hostCookie)
    if (lanClient) headers[GATEWAY_MARKER] = '1'
    if (bridgeSecretValue !== null) headers[BRIDGE_HEADER] = bridgeSecretValue
    const remote = req.socket.remoteAddress
    if (typeof remote === 'string' && remote.length > 0) headers['x-forwarded-for'] = remote
    headers['x-forwarded-proto'] = 'http'
    return headers
  }

  /**
   * Rewrite an upstream redirect target onto the client origin.
   * @param {string} location raw Location header.
   * @param {string} upstreamOrigin DSH loopback origin.
   * @param {string} clientOrigin origin the browser used.
   * @returns {string} rewritten location.
   */
  function rewriteLocation(location, upstreamOrigin, clientOrigin) {
    if (location.startsWith(upstreamOrigin)) return `${clientOrigin}${location.slice(upstreamOrigin.length)}`
    return location
  }

  /**
   * Copy upstream response headers into a client response header set.
   * @param {import('node:http').IncomingHttpHeaders} source upstream headers.
   * @param {URL} target upstream origin.
   * @param {string} clientOrigin client origin.
   * @returns {Record<string, string | string[]>} response headers.
   */
  function responseHeaders(source, target, clientOrigin) {
    /** @type {Record<string, string | string[]>} */
    const headers = {}
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue
      if (key === 'set-cookie' || key === 'connection' || key === 'keep-alive' || key === 'proxy-authenticate' || key === 'transfer-encoding') continue
      if (key === 'location' && typeof value === 'string') {
        headers[key] = rewriteLocation(value, target.origin, clientOrigin)
        continue
      }
      headers[key] = value
    }
    return headers
  }

  /**
   * Reverse-proxy one HTTP request to the DSH web server.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {boolean} lanClient whether the request arrived over the LAN.
   * @param {boolean} [retried] whether this request already retried after a 401.
   */
  async function proxyHttp(req, res, lanClient, retried = false) {
    const origin = originOf()
    if (origin === null) {
      writeJson(res, 503, { ok: false, error: { code: 'lan-upstream-absent', message: 'the DSH web server is not listening yet' } })
      return
    }
    /** @type {string | null} */
    let bridge = null
    try {
      if (ensureBridge()) bridge = bridgeSecret
    } catch (error) {
      ctx.logger?.warn?.(`dsh-lan-access: loopback bridge registration failed: ${messageOf(error)}`)
    }
    let cookie = ''
    if (bridge === null) {
      try {
        cookie = (await ensureAuthCookie(retried)).cookie
      } catch (error) {
        writeHtml(res, 503, renderNoticePage(req, {
          title: '网关尚未就绪',
          titleEn: 'Gateway not ready',
          message: '无法从 DSH 获取会话凭证，请稍后刷新页面重试。',
          messageEn: 'The gateway could not obtain a DSH session. Reload to retry.',
          tone: 'error',
        }))
        ctx.logger?.warn?.(`dsh-lan-access: DSH session acquisition failed: ${messageOf(error)}`)
        return
      }
    }
    const target = new URL(origin)
    const clientOrigin = `http://${req.headers.host ?? 'localhost'}`
    const headers = forwardHeaders(req, target, cookie, clientOrigin, lanClient, bridge)
    /** @type {import('node:http').ClientRequest} */
    let upstream
    try {
      upstream = upstreamRequest(target)({
        ...upstreamConnectionOptions(target),
        method: req.method,
        path: req.url,
        headers,
        agent: false,
      }, upstreamRes => {
        const status = upstreamRes.statusCode ?? 502
        if (status === 401 && bridge === null && !retried && (req.method === 'GET' || req.method === 'HEAD')) {
          upstreamRes.resume()
          void proxyHttp(req, res, lanClient, true)
          return
        }
        const outgoing = responseHeaders(upstreamRes.headers, target, clientOrigin)
        res.writeHead(status, outgoing)
        upstreamRes.pipe(res)
        upstreamRes.on('error', () => res.destroy())
      })
    } catch {
      writeJson(res, 502, { ok: false, error: { code: 'lan-upstream-error', message: 'could not reach the DSH web server' } })
      return
    }
    upstream.setTimeout(HTTP_IDLE_TIMEOUT_MS, () => upstream.destroy(new Error('upstream idle timeout')))
    upstream.on('error', () => {
      if (!res.headersSent) writeJson(res, 502, { ok: false, error: { code: 'lan-upstream-error', message: 'could not reach the DSH web server' } })
      else res.destroy()
    })
    req.on('aborted', () => upstream.destroy())
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy()
    })
    req.pipe(upstream)
  }

  /**
   * Write a bare rejection on a raw upgrade socket.
   * @param {import('node:stream').Duplex} socket raw socket.
   * @param {number} status HTTP status.
   * @param {string} reason status text.
   */
  function rejectUpgrade(socket, status, reason) {
    try {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.end()
    } catch {
      socket.destroy()
    }
  }

  /**
   * Proxy one authenticated WebSocket upgrade.
   * @param {import('node:http').IncomingMessage} req upgrade request.
   * @param {import('node:stream').Duplex} socket raw socket.
   * @param {Buffer} head bytes read past the headers.
   * @param {boolean} lanClient whether the request arrived over the LAN.
   */
  async function proxyUpgrade(req, socket, head, lanClient) {
    socket.on('error', () => socket.destroy())
    upgradedSockets.add(socket)
    socket.once('close', () => upgradedSockets.delete(socket))
    const origin = originOf()
    if (origin === null) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }
    /** @type {string | null} */
    let bridge = null
    try {
      if (ensureBridge()) bridge = bridgeSecret
    } catch (error) {
      ctx.logger?.warn?.(`dsh-lan-access: loopback bridge registration failed: ${messageOf(error)}`)
    }
    /** @type {{cookie: string, at: number} | null} */
    let cookieRecord = null
    if (bridge === null) {
      try {
        cookieRecord = await ensureAuthCookie()
      } catch (error) {
        ctx.logger?.warn?.(`dsh-lan-access: upgrade session acquisition failed: ${messageOf(error)}`)
        rejectUpgrade(socket, 503, 'Service Unavailable')
        return
      }
    }
    const target = new URL(origin)
    const clientOrigin = `http://${req.headers.host ?? 'localhost'}`
    /** @type {Array<[string, string]>} */
    const headers = []
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const key = req.rawHeaders[index]
      const value = req.rawHeaders[index + 1]
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (lower === 'host' || lower === 'cookie' || lower === GATEWAY_MARKER || lower === BRIDGE_HEADER) continue
      if (lower === 'origin') {
        headers.push([key, target.origin])
        continue
      }
      if (lower === 'referer' && value.startsWith(clientOrigin)) {
        headers.push([key, `${target.origin}${value.slice(clientOrigin.length)}`])
        continue
      }
      headers.push([key, value])
    }
    headers.push(['Host', target.host])
    headers.push(['Cookie', mergeCookies(req.headers.cookie, cookieRecord === null ? '' : cookieRecord.cookie)])
    if (lanClient) headers.push([GATEWAY_MARKER, '1'])
    if (bridge !== null) headers.push([BRIDGE_HEADER, bridge])
    const secure = target.protocol === 'https:'
    const upstream = (secure ? tlsConnect : netConnect)({
      host: target.hostname,
      port: target.port === '' ? (secure ? 443 : 80) : Number(target.port),
      ...(secure ? { rejectUnauthorized: false } : {}),
    }, () => {
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
      for (const [key, value] of headers) lines.push(`${key}: ${value}`)
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.on('error', () => {
      try {
        socket.destroy()
      } catch {
        // Socket already gone.
      }
    })
    socket.on('error', () => upstream.destroy())
  }

  /**
   * Main HTTP handler of the network listener.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  function handleGateway(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://lan.invalid')
      const pathname = url.pathname
      if (pathname === LOGIN_PATH) {
        void handleLogin(req, res, url).catch(() => {
          if (!res.headersSent) writeHtml(res, 500, renderNoticePage(req, {
            title: '网关错误', titleEn: 'Gateway error', message: '登录处理失败。', messageEn: 'Login handling failed.', tone: 'error',
          }))
        })
        return
      }
      if (pathname === LOGOUT_PATH) {
        handleLogout(req, res)
        return
      }
      const local = isLoopbackRequest(req)
      if (!local) {
        if (!config.portEnabled) {
          writeJson(res, 503, { ok: false, error: { code: 'lan-disabled', message: 'LAN access is turned off' } })
          return
        }
        if (isExpired()) {
          rejectExpired(req, res)
          return
        }
        if (!config.passwordless) {
          if (config.password === null) {
            rejectUnconfigured(req, res)
            return
          }
          if (sessionOf(req) === null) {
            rejectUnauthenticated(req, res, `${pathname}${url.search}`)
            return
          }
        }
      }
      void proxyHttp(req, res, !local)
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Gateway error')
      }
    }
  }

  /**
   * Start the network listener, retrying a brief window where the previous
   * listener's port handle is still being released.
   * @param {number} port port to bind.
   * @param {string} bind bind address (loopback or wildcard).
   * @param {number} [attempt] current attempt number.
   * @returns {Promise<void>} resolves when listening.
   */
  function startGateway(port, bind, attempt = 1) {
    return new Promise((resolve, reject) => {
      let listening = false
      const created = createServer(handleGateway)
      created.on('upgrade', (req, socket, head) => {
        const local = isLoopbackRequest(req)
        if (!local) {
          const passwordBlocked = !config.passwordless && (config.password === null || sessionOf(req) === null)
          if (!config.portEnabled || isExpired() || passwordBlocked) {
            rejectUpgrade(socket, isExpired() ? 403 : 401, 'Unauthorized')
            return
          }
        }
        void proxyUpgrade(req, socket, head, !local).catch(() => rejectUpgrade(socket, 500, 'Internal Server Error'))
      })
      created.on('clientError', (_error, socket) => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        } catch {
          socket.destroy()
        }
      })
      created.on('error', error => {
        if (!listening) {
          if (error?.code === 'EADDRINUSE' && attempt < 4) {
            setTimeout(() => {
              startGateway(port, bind, attempt + 1).then(resolve, reject)
            }, 120)
            return
          }
          reject(error)
          return
        }
        gatewayError = messageOf(error)
        ctx.logger?.warn?.(`dsh-lan-access: network listener error: ${gatewayError}`)
      })
      created.listen(port, bind, () => {
        listening = true
        gatewayServer = created
        gatewayBind = bind
        gatewayError = null
        resolve()
      })
    })
  }

  /**
   * Stop the network listener. Existing connections are left to drain so a
   * settings response travelling over this listener can still be delivered;
   * only upgraded sockets are destroyed.
   * @returns {Promise<void>} resolves once the listening handle is released.
   */
  async function stopGateway() {
    const current = gatewayServer
    gatewayServer = null
    if (current === null) return
    for (const socket of upgradedSockets) {
      try {
        socket.destroy()
      } catch {
        // Socket already gone.
      }
    }
    upgradedSockets.clear()
    await new Promise(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      current.close(() => {
        // The listening handle is released before this callback; do not wait
        // for keep-alive clients to drain.
        finish()
      })
      // Node releases the listen handle synchronously around close(); resolve
      // on the next turns so a same-port rebind can proceed.
      setTimeout(finish, 60)
    })
  }

  /**
   * Actual port of the running network listener.
   * @returns {number | null} listening port.
   */
  function gatewayPort() {
    if (gatewayServer === null) return null
    const address = gatewayServer.address()
    return address !== null && typeof address === 'object' ? address.port : null
  }

  // ── Listener lifecycle ──────────────────────────────────────────────────

  /**
   * Apply the persisted configuration to both listeners.
   * @returns {Promise<string | null>} failure message, or null.
   */
  async function applyRuntime() {
    // Network listener.
    try {
      if (!config.portEnabled) {
        await stopGateway()
        gatewayError = null
      } else {
        const bind = config.lanShared ? '0.0.0.0' : '127.0.0.1'
        if (gatewayServer === null || gatewayPort() !== config.port || gatewayBind !== bind) {
          await stopGateway()
          await startGateway(config.port, bind)
        }
        gatewayError = null
      }
    } catch (error) {
      gatewayError = messageOf(error)
      ctx.logger?.warn?.(`dsh-lan-access: cannot listen on port ${config.port}: ${gatewayError}`)
      return `network port ${config.port}: ${gatewayError}`
    }
    // Chat listener.
    try {
      if (!config.chat.enabled) {
        await chat.stop()
      } else if (chat.listenerPort() === null || chat.listenerPort() !== config.chat.port) {
        await chat.stop()
        await chat.start()
      }
    } catch (error) {
      const message = messageOf(error)
      ctx.logger?.warn?.(`dsh-lan-access: cannot listen on chat port ${config.chat.port}: ${message}`)
      return `chat port ${config.chat.port}: ${message}`
    }
    return null
  }

  // ── Settings API on the loopback web server ─────────────────────────────

  /**
   * Describe the whole gateway for the settings page.
   * @param {boolean} readOnly whether the caller reached the Host through the LAN.
   * @param {boolean} zh Chinese copy when true.
   * @returns {Promise<Record<string, unknown>>} state view.
   */
  async function stateView(readOnly, zh) {
    lastLanguage = zh ? 'zh' : 'en'
    const chatState = await chat.stateView({ readOnly, zh })
    const workspace = chatState.workspace ?? null
    return {
      version: 4,
      readOnly,
      asOf: Date.now(),
      network: {
        portEnabled: config.portEnabled,
        port: config.port,
        bind: config.portEnabled ? (config.lanShared ? '0.0.0.0' : '127.0.0.1') : null,
        listening: gatewayServer !== null,
        activePort: gatewayPort(),
        localUrl: config.portEnabled ? `http://127.0.0.1:${config.port}/` : null,
        lanShared: config.lanShared,
        lanUrls: config.lanShared ? lanAddresses().map(address => `http://${address}:${config.port}/`) : [],
        passwordSet: config.password !== null,
        passwordless: config.passwordless === true,
        expiresAt: config.expiresAt,
        expired: isExpired(),
        lastError: gatewayError,
      },
      chat: chatState,
      host: {
        origin: originOf() ?? '',
        defaultWorkspace: workspace,
      },
    }
  }

  /**
   * Validate and apply one partial settings update to a draft configuration.
   * @param {any} draft mutable draft configuration.
   * @param {Record<string, unknown>} patch requested fields.
   */
  function applyPatch(draft, patch) {
    const has = key => Object.prototype.hasOwnProperty.call(patch, key)
    if (has('portEnabled')) {
      if (typeof patch.portEnabled !== 'boolean') throw new GatewayError('invalid-value', 'portEnabled must be a boolean')
      draft.portEnabled = patch.portEnabled
      if (!draft.portEnabled) draft.lanShared = false
    }
    if (has('lanShared')) {
      if (typeof patch.lanShared !== 'boolean') throw new GatewayError('invalid-value', 'lanShared must be a boolean')
      draft.lanShared = patch.lanShared
      if (draft.lanShared) draft.portEnabled = true
    }
    if (has('port')) draft.port = portOf(patch.port)
    if (has('password')) {
      if (patch.password === null || patch.password === '') {
        draft.password = null
      } else {
        draft.password = hashPassword(passwordOf(patch.password))
        // Choosing a real password always leaves the passwordless mode.
        draft.passwordless = false
      }
    }
    if (has('passwordless')) {
      if (typeof patch.passwordless !== 'boolean') throw new GatewayError('invalid-value', 'passwordless must be a boolean')
      draft.passwordless = patch.passwordless
    }
    if (has('expiresAt')) draft.expiresAt = expiresAtOf(patch.expiresAt)
    if (has('chatEnabled')) {
      if (typeof patch.chatEnabled !== 'boolean') throw new GatewayError('invalid-value', 'chatEnabled must be a boolean')
      draft.chat.enabled = patch.chatEnabled
    }
    if (has('chatPort')) draft.chat.port = portOf(patch.chatPort, 'chatPort')
    if (has('chatExpiresAt')) draft.chat.expiresAt = expiresAtOf(patch.chatExpiresAt)
    if (has('chatWorkspaceId')) {
      const requested = patch.chatWorkspaceId
      if (requested === null || requested === '') {
        draft.chat.workspaceId = null
      } else if (typeof requested === 'string') {
        const known = ctx.workspaceRegistry.list().some(workspace => workspace.id === requested)
        if (!known) throw new GatewayError('invalid-workspace', 'chatWorkspaceId is not a known workspace')
        draft.chat.workspaceId = requested
      } else {
        throw new GatewayError('invalid-value', 'chatWorkspaceId must be a workspace id string or null')
      }
    }
    if (has('chatTokenRequired')) {
      if (typeof patch.chatTokenRequired !== 'boolean') throw new GatewayError('invalid-value', 'chatTokenRequired must be a boolean')
      draft.chat.passwordless = !patch.chatTokenRequired
    }
    if (patch.rotateChatToken === true) draft.chat.token = createChatToken()
    if (draft.portEnabled && draft.port === draft.chat.port) {
      throw new GatewayError('port-conflict', 'the network port and the chat port must differ')
    }
    if (draft.lanShared && draft.password === null && draft.passwordless !== true) {
      throw new GatewayError('password-required', 'set an access password (or explicitly choose "no password") before turning on LAN sharing')
    }
    if (has('lanShared') && patch.lanShared === true && draft.expiresAt !== null && draft.expiresAt <= Date.now()) {
      throw new GatewayError('expiry-passed', 'the expiry time must be in the future to turn on LAN sharing')
    }
  }

  /** @type {Promise<unknown>} */
  let updateQueue = Promise.resolve()

  /**
   * Serialize one settings update, rolling the whole configuration back when a
   * listener cannot apply the candidate.
   * @param {Record<string, unknown>} patch requested fields.
   * @param {boolean} readOnly whether the caller is a LAN client.
   * @param {boolean} zh Chinese copy when true.
   * @returns {Promise<Record<string, unknown>>} new state view.
   */
  function updateSettings(patch, readOnly, zh) {
    if (readOnly) return Promise.reject(new GatewayError('read-only', 'settings cannot be changed from a LAN device', 403))
    const run = updateQueue.then(async () => {
      const previous = cloneConfig(config)
      try {
        const draft = cloneConfig(config)
        applyPatch(draft, patch)
        config = draft
        ensureChatToken()
        persist()
        const failure = await applyRuntime()
        if (failure !== null) {
          config = previous
          persist()
          await applyRuntime()
          throw new GatewayError('listen-failed', failure)
        }
        return await stateView(false, zh)
      } catch (error) {
        if (!(error instanceof GatewayError)) {
          config = previous
          persist()
          await applyRuntime()
          throw new GatewayError('internal', messageOf(error))
        }
        throw error
      }
    })
    updateQueue = run.catch(() => undefined)
    return run
  }

  /**
   * Handler for the `/dsh-lan` prefix route on the loopback web server.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  async function handleApi(req, res) {
    if (typeof ctx.connection?.requestRejection === 'function') {
      const rejection = ctx.connection.requestRejection({ headers: req.headers })
      if (rejection !== undefined) {
        writeJson(res, rejection, { ok: false, error: { code: 'unauthorized', message: 'the harness browser session is not authenticated' } })
        return
      }
    }
    const readOnly = typeof req.headers[GATEWAY_MARKER] === 'string'
    const zh = prefersChinese(req)
    lastLanguage = zh ? 'zh' : 'en'
    const pathname = new URL(req.url ?? '/', 'http://loopback.invalid').pathname
    const operation = pathname === API_PREFIX || !pathname.startsWith(`${API_PREFIX}/`)
      ? ''
      : pathname.slice(API_PREFIX.length + 1).replace(/\/+$/, '')
    try {
      if (operation === API_STATE && req.method === 'GET') {
        writeJson(res, 200, { ok: true, state: await stateView(readOnly, zh) })
        return
      }
      if (operation === API_STATE) {
        res.setHeader('allow', 'GET')
        throw new GatewayError('method-not-allowed', `${req.method ?? 'GET'} is not allowed here; use GET`, 405)
      }
      if ((operation === API_UPDATE || operation === API_LEGACY_SAVE) && req.method === 'POST') {
        if (readOnly) throw new GatewayError('read-only', 'settings cannot be changed from a LAN device', 403)
        const body = await readBody(req, MAX_API_BODY_BYTES)
        let payload
        try {
          payload = JSON.parse(body.toString('utf8'))
        } catch {
          throw new GatewayError('invalid-json', 'request body must be a JSON object')
        }
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new GatewayError('invalid-json', 'request body must be a JSON object')
        }
        const patch = /** @type {Record<string, unknown>} */ (payload)
        if (operation === API_LEGACY_SAVE) {
          // v1 compatibility: `enabled` meant "listening on 0.0.0.0 with a password".
          const legacy = {}
          if (typeof patch.enabled === 'boolean') {
            legacy.portEnabled = patch.enabled
            legacy.lanShared = patch.enabled
          }
          if ('port' in patch) legacy.port = patch.port
          if ('expiresAt' in patch) legacy.expiresAt = patch.expiresAt
          if ('password' in patch) legacy.password = patch.password
          writeJson(res, 200, { ok: true, state: await updateSettings(legacy, readOnly, zh) })
          return
        }
        writeJson(res, 200, { ok: true, state: await updateSettings(patch, readOnly, zh) })
        return
      }
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `${req.method ?? 'GET'} ${pathname} is not a gateway operation` } })
    } catch (error) {
      if (error instanceof GatewayError) {
        writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        return
      }
      writeJson(res, 500, { ok: false, error: { code: 'internal', message: messageOf(error) } })
    }
  }

  // ── Mount ────────────────────────────────────────────────────────────────

  ensureChatToken()

  ctx.effect(() => {
    try {
      ensureBridge()
    } catch (error) {
      ctx.logger?.warn?.(`dsh-lan-access: loopback bridge registration failed: ${messageOf(error)}`)
    }
    const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: handleApi })
    void applyRuntime().then(failure => {
      if (failure !== null) {
        ctx.logger?.warn?.(`dsh-lan-access: not listening: ${failure}`)
      } else {
        if (config.portEnabled) ctx.logger?.info?.(`dsh-lan-access: network port listening on ${config.lanShared ? '0.0.0.0' : '127.0.0.1'}:${config.port}`)
        if (config.chat.enabled) ctx.logger?.info?.(`dsh-lan-access: chat-only port listening on 0.0.0.0:${config.chat.port}`)
      }
    })
    return () => {
      disposeRoute()
      void stopGateway()
      void chat.stop()
      disposeBridge()
    }
  }, 'dsh-lan-access: gateway')

  ctx.on('dispose', () => {
    disposeBridge()
    void stopGateway()
    void chat.stop()
  })
}
