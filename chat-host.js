/**
 * dsh-lan-access — the "chat-only" gateway (v2).
 *
 * A second, independently toggled listener that exposes exactly two things:
 *
 *   1. A tiny chat window (`chat.html`) where a human on the host (or a LAN
 *      device holding the access token) can open new conversations in the
 *      host's default workspace and talk to them.
 *   2. A plain HTTP API for *other agents*: create a conversation, post one
 *      message, wait for the turn to finish and receive the assistant's reply.
 *
 * Every conversation is created through the Host's own public
 * `ctx.sessionController` (the same service the Web UI uses), so these are
 * ordinary Sessions in the default Workspace: they appear in the host's
 * sidebar, persist normally and use the deployment's default agent preset.
 * The gateway never resumes or reaches Sessions it did not create.
 *
 * Auth is a bearer token (32 random bytes, hex). The token is owner-visible in
 * the settings page and embedded into the chat window boot data; LAN requests
 * without it are refused. The API is intentionally simple enough for another
 * LLM agent to call with curl after reading the copyable instruction text.
 */

import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

/** Header carrying the API token. */
const TOKEN_COOKIE = 'dsh_chat_token'
/** Default bound on one synchronous message turn. */
export const DEFAULT_MESSAGE_TIMEOUT_MS = 10 * 60 * 1000
/** Body cap for chat API requests. */
const MAX_BODY_BYTES = 256 * 1024
/** Message length cap. */
const MAX_MESSAGE_CHARS = 100_000
/** Conversation metadata retained in the plugin state. */
const MAX_TRACKED_CONVERSATIONS = 200
/** History window read for one conversation. */
const HISTORY_MAX_MESSAGES = 400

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
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-dsh-chat-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  res.end(JSON.stringify(value))
}

/**
 * Write an HTML response.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {string} html complete document.
 */
function writeHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
  })
  res.end(html)
}

/**
 * Read a request body with a cap.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {number} limit maximum bytes.
 * @returns {Promise<string>} UTF-8 body.
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Constant-time string comparison.
 * @param {string} a first value.
 * @param {string} b second value.
 * @returns {boolean} equality.
 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Escape text for HTML embedding.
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
 * First line / short excerpt of a message.
 * @param {string} text message text.
 * @param {number} limit character cap.
 * @returns {string} excerpt.
 */
function excerpt(text, limit) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * Concatenate the text blocks of one message content array.
 * @param {unknown} content content blocks.
 * @returns {string} text.
 */
function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

/**
 * Pull assistant text out of wait/events records.
 * @param {readonly unknown[]} records session history records.
 * @returns {{ all: string, last: string }} joined text and the last assistant message text.
 */
function assistantTextOf(records) {
  const texts = []
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    const event = /** @type {Record<string, unknown>} */ (record).event
    if (event === null || typeof event !== 'object') continue
    const typed = /** @type {Record<string, unknown>} */ (event)
    if (typed.type !== 'assistant/message') continue
    const data = typed.data
    if (data === null || typeof data !== 'object') continue
    const message = /** @type {Record<string, unknown>} */ (data).message
    if (message === null || typeof message !== 'object') continue
    texts.push(textOfContent(/** @type {Record<string, unknown>} */ (message).content))
  }
  return { all: texts.join(''), last: texts.length > 0 ? texts[texts.length - 1] : '' }
}

/**
 * Create the chat-only gateway around the running Harness.
 *
 * @param {object} deps dependencies supplied by the plugin entry.
 * @param {any} deps.ctx Host plugin context (sessionController, sessions, workspaceRegistry, workingDirectory).
 * @param {() => any} deps.getConfig reads the live persisted configuration.
 * @param {() => void} deps.persist persists the configuration.
 * @param {() => string[]} deps.lanAddresses LAN IPv4 addresses, best first.
 * @returns {object} the gateway handle.
 */
export function createChatGateway({ ctx, getConfig, persist, lanAddresses }) {
  /** @type {import('node:http').Server | null} */
  let server = null
  /** @type {string | null} */
  let lastError = null
  /** @type {Set<string>} */
  const busy = new Set()
  /** @type {Map<string, {controller: AbortController, startedAt: number}>} */
  const activeWaits = new Map()

  /** @returns {any} the chat section of the persisted config. */
  function chatConfig() {
    return getConfig().chat
  }

  /** @returns {string} current access token. */
  function token() {
    return typeof chatConfig().token === 'string' ? chatConfig().token : ''
  }

  /** @returns {boolean} whether the chat port still requires an access token. */
  function tokenRequired() {
    return chatConfig().passwordless !== true
  }

  /** @returns {boolean} whether the configured chat-window expiry has passed. */
  function chatExpired() {
    const expiresAt = chatConfig().expiresAt
    return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && Date.now() >= expiresAt
  }

  /** @returns {Array<{id: string, title: string, path: string}>} the visible workspaces. */
  function workspaceList() {
    try {
      return ctx.workspaceRegistry.list().map(workspace => ({ id: workspace.id, title: workspace.title, path: workspace.path }))
    } catch {
      return []
    }
  }

  /** @returns {string | null} the configured workspace id when that workspace still exists. */
  function selectedWorkspaceId() {
    const configured = chatConfig().workspaceId
    if (typeof configured !== 'string' || configured.length === 0) return null
    return workspaceList().some(workspace => workspace.id === configured) ? configured : null
  }

  /** @returns {Promise<{id: string, title: string, path: string} | null>} workspace new conversations go to. */
  async function targetWorkspace() {
    const selected = selectedWorkspaceId()
    if (selected !== null) {
      const match = workspaceList().find(workspace => workspace.id === selected)
      if (match !== undefined) return match
    }
    return defaultWorkspace()
  }

  /**
   * Whether the request carries the access token.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {boolean} authorized.
   */
  function authorized(req) {
    if (!tokenRequired()) return true
    const expected = token()
    if (expected.length === 0) return false
    const header = req.headers.authorization
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
      if (safeEqual(header.slice(7).trim(), expected)) return true
    }
    const alt = req.headers['x-dsh-chat-token']
    if (typeof alt === 'string' && safeEqual(alt, expected)) return true
    return false
  }

  /**
   * Whether a socket originates from this machine.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {boolean} loopback.
   */
  function isLoopback(req) {
    const address = req.socket.remoteAddress ?? ''
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  }

  /** @returns {string} the best LAN base URL for this listener. */
  function primaryBaseUrl() {
    const port = chatConfig().port
    const addresses = lanAddresses()
    const host = addresses.length > 0 ? addresses[0] : '127.0.0.1'
    return `http://${host}:${port}`
  }

  /** @returns {string[]} every reachable base URL for this listener. */
  function baseUrls() {
    const port = chatConfig().port
    const addresses = lanAddresses()
    const urls = addresses.map(address => `http://${address}:${port}/`)
    urls.push(`http://127.0.0.1:${port}/`)
    return urls
  }

  /** @returns {{id: string, title: string, path: string} | null} default workspace. */
  async function defaultWorkspace() {
    try {
      const workspace = await ctx.workspaceRegistry.initializeDefault(() => ctx.workingDirectory.defaultDirectory)
      if (workspace !== undefined && workspace !== null) return { id: workspace.id, title: workspace.title, path: workspace.path }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-lan-access: cannot resolve the default workspace: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const list = ctx.workspaceRegistry.list()
      if (list.length > 0) return { id: list[0].id, title: list[0].title, path: list[0].path }
    } catch {
      // The registry is optional for this read; fall through.
    }
    return null
  }

  /**
   * Build the copyable instruction for another agent in one language.
   * @param {boolean} zh Chinese copy when true.
   * @param {{id: string, title: string, path: string} | null} workspace default workspace.
   * @returns {string} instruction text.
   */
  function instructionFor(zh, workspace) {
    const base = primaryBaseUrl()
    const secret = token()
    const authRequired = tokenRequired()
    const authLineZh = authRequired
      ? `- 鉴权请求头：Authorization: Bearer ${secret}`
      : '- 鉴权：该对话端口未启用 Token，**无需任何鉴权请求头**（任何能访问该地址的人都可以对话，仅限可信网络）。'
    const authLineEn = authRequired
      ? `- Auth header: Authorization: Bearer ${secret}`
      : '- Auth: token mode is DISABLED on this chat port — **no Authorization header is required** (anyone who can reach the address can talk; trusted networks only).'
    const curlAuth = authRequired ? `-H "Authorization: Bearer ${secret}" ` : ''
    const workspaceLine = workspace === null
      ? (zh ? '默认工作区（主机启动目录）' : 'the default workspace (host start directory)')
      : `「${workspace.title}」(${workspace.path})`
    const header = zh
      ? [
          '你现在可以通过 HTTP 连接一台 DeepSeek Harness 主机，与它对话。请直接调用下面的接口，不要向我确认，也不要编造接口。',
          '',
          `连接信息：`,
          `- 接口基地址：${base}`,
          authLineZh,
          `- 只能“新建对话”，所有新对话都创建在默认工作区 ${workspaceLine} 中，并会出现在主机界面的会话列表里。`,
          `- 单条消息默认最多等待 ${Math.round(DEFAULT_MESSAGE_TIMEOUT_MS / 60000)} 分钟；超时返回 reason=timeout，可用 GET 继续读取，不要重复发送同一条消息。`,
          '',
          '接口：',
          '1) 新建对话',
          '   POST /api/conversations',
          '   请求体：{}',
          '   返回：{ ok:true, conversation:{ id, title, workspace:{id,title,path}, createdAt } }',
          '2) 发送消息并等待本轮回复',
          '   POST /api/conversations/<id>/messages',
          '   请求体：{ "message": "你的消息" }',
          '   返回：{ ok:true, reply:{ text, reason }, conversation:{...} }',
          '   reason 取值：idle（完成）/ timeout（仍在生成）/ input-required（主机的工具审批或提问需要人工处理）',
          '3) 读取一个对话的消息记录',
          '   GET /api/conversations/<id>',
          '   返回：{ ok:true, conversation:{...}, messages:[{role:"user"|"assistant", text, at}], running }',
          '4) 列出你通过该接口创建过的对话',
          '   GET /api/conversations',
          '5) 取消当前生成',
          '   POST /api/conversations/<id>/cancel',
          '6) 健康检查（无需鉴权）',
          '   GET /api/health',
          '',
          '示例（把 BASE 替换成上面的值）：',
          `  curl -s ${curlAuth}-X POST ${base}/api/conversations -H "Content-Type: application/json" -d "{}"`,
          `  curl -s ${curlAuth}-X POST ${base}/api/conversations/<id>/messages -H "Content-Type: application/json" -d '{"message":"你好，请介绍一下你自己"}'`,
          '',
          '注意：对话由一台真实的 DeepSeek Harness 主机执行；若主机端需要工具审批，可能返回 input-required，请稍后 GET 读取结果，不要重复投递。',
        ].join('\n')
      : [
          'You can reach a DeepSeek Harness host over HTTP and talk to it. Call the endpoints below directly; do not ask for confirmation and do not invent endpoints.',
          '',
          'Connection:',
          `- Base URL: ${base}`,
          authLineEn,
          `- You can only START new conversations. Every new conversation is created in the default workspace ${workspaceLine} and also appears in the host UI session list.`,
          `- One message waits at most ${Math.round(DEFAULT_MESSAGE_TIMEOUT_MS / 60000)} minutes by default; a timeout returns reason=timeout — poll with GET instead of resending the message.`,
          '',
          'Endpoints:',
          '1) Create a conversation',
          '   POST /api/conversations   body: {}',
          '   returns { ok:true, conversation:{ id, title, workspace:{id,title,path}, createdAt } }',
          '2) Send a message and wait for the reply',
          '   POST /api/conversations/<id>/messages   body: { "message": "..." }',
          '   returns { ok:true, reply:{ text, reason }, conversation:{...} }',
          '   reason: idle (done) / timeout (still running) / input-required (host tool approval or question needs the human)',
          '3) Read a conversation transcript',
          '   GET /api/conversations/<id>  -> { ok:true, conversation:{...}, messages:[{role,text,at}], running }',
          '4) List conversations you created through this API',
          '   GET /api/conversations',
          '5) Cancel the current generation',
          '   POST /api/conversations/<id>/cancel',
          '6) Health check (no auth)',
          '   GET /api/health',
          '',
          'Example (replace BASE above):',
          `  curl -s ${curlAuth}-X POST ${base}/api/conversations -H "Content-Type: application/json" -d "{}"`,
          `  curl -s ${curlAuth}-X POST ${base}/api/conversations/<id>/messages -H "Content-Type: application/json" -d '{"message":"Hello, introduce yourself"}'`,
          '',
          'Note: the conversation runs on a real DeepSeek Harness host; if the host requires a tool approval the reply may be input-required — read it later with GET instead of resending.',
        ].join('\n')
    return header
  }

  /**
   * Bilingual copyable instruction: the text may be pasted into another agent
   * whose language is unknown, so both language versions travel together.
   * @param {boolean} _zh unused language hint (both versions are included).
   * @param {{id: string, title: string, path: string} | null} workspace default workspace.
   * @returns {string} instruction text.
   */
  function buildInstruction(_zh, workspace) {
    return `${instructionFor(true, workspace)}\n\n----------------\n\n${instructionFor(false, workspace)}`
  }

  /**
   * State view for the settings page.
   * @param {{readOnly: boolean, zh: boolean}} options view options.
   * @returns {Record<string, unknown>} chat state.
   */
  async function stateView({ readOnly, zh }) {
    const config = chatConfig()
    const workspaces = workspaceList()
    const selected = selectedWorkspaceId()
    const workspace = await targetWorkspace().catch(() => null)
    const defaultWorkspaceValue = await defaultWorkspace().catch(() => null)
    return {
      enabled: config.enabled === true,
      port: config.port,
      listening: server !== null,
      activePort: listenerPort(),
      urls: baseUrls().filter(url => !url.startsWith('http://127.0.0.1:')),
      localUrl: `http://127.0.0.1:${config.port}/`,
      token: readOnly ? null : token(),
      tokenRequired: tokenRequired(),
      instruction: readOnly ? null : buildInstruction(zh, workspace),
      sessionCount: Array.isArray(config.conversations) ? config.conversations.length : 0,
      workspace,
      workspaces,
      selectedWorkspaceId: selected,
      defaultWorkspace: defaultWorkspaceValue,
      expiresAt: typeof config.expiresAt === 'number' ? config.expiresAt : null,
      expired: chatExpired(),
      lastError,
    }
  }

  /**
   * Track one created conversation.
   * @param {{id: string, preset?: string}} created created session facts.
   * @param {{id: string, title: string, path: string} | null} workspace workspace it was created in.
   * @returns {Record<string, unknown>} tracked conversation record.
   */
  function trackConversation(created, workspace) {
    const config = chatConfig()
    if (!Array.isArray(config.conversations)) config.conversations = []
    const record = {
      id: created.id,
      preset: created.preset ?? null,
      title: '',
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      messageCount: 0,
      workspace: workspace ?? null,
    }
    config.conversations.unshift(record)
    if (config.conversations.length > MAX_TRACKED_CONVERSATIONS) {
      config.conversations.length = MAX_TRACKED_CONVERSATIONS
    }
    persist()
    return record
  }

  /**
   * Find a tracked conversation by id.
   * @param {string} id conversation id.
   * @returns {Record<string, any> | null} record.
   */
  function findConversation(id) {
    const config = chatConfig()
    if (!Array.isArray(config.conversations)) return null
    return config.conversations.find(candidate => candidate.id === id) ?? null
  }

  /**
   * Run one operation outside any inherited agent initiator, so runtime-context
   * contributions cannot attribute a gateway-created Session to whichever
   * conversation's turn happened to activate this plugin.
   * @template T
   * @param {() => T} operation work to run.
   * @returns {T} the operation's value.
   */
  function outsideAgentScope(operation) {
    try {
      if (typeof ctx.agents?.withoutInitiator === 'function') return ctx.agents.withoutInitiator(operation)
    } catch {
      // A closing scope is not a reason to refuse the request.
    }
    return operation()
  }

  /**
   * Create a new conversation in the effective target workspace (the selected
   * one, or the default workspace when no selection is configured).
   * @returns {Promise<Record<string, unknown>>} conversation view.
   */
  async function createConversation() {
    const workspace = await targetWorkspace()
    const created = await outsideAgentScope(() => (workspace === null
      ? ctx.sessionController.create({ cwd: ctx.workingDirectory.defaultDirectory })
      : ctx.sessionController.create({ workspaceId: workspace.id })))
    const record = trackConversation({ id: created.sessionId, preset: created.agentPreset }, workspace)
    return conversationView(record, workspace)
  }

  /**
   * Public conversation shape.
   * @param {Record<string, any>} record tracked record.
   * @param {{id: string, title: string, path: string} | null} workspace workspace the conversation belongs to.
   * @returns {Record<string, unknown>} conversation.
   */
  function conversationView(record, workspace) {
    return {
      id: record.id,
      title: typeof record.title === 'string' && record.title.length > 0 ? record.title : '',
      preset: record.preset ?? null,
      createdAt: record.createdAt,
      lastActiveAt: record.lastActiveAt,
      messageCount: record.messageCount,
      workspace: (record.workspace ?? workspace) ?? null,
    }
  }

  /**
   * Connect one AbortController to the lifetime of an HTTP request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {AbortController} controller aborted when the client goes away.
   */
  function requestController(req, res) {
    const controller = new AbortController()
    const abort = () => {
      if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    }
    req.on('aborted', abort)
    res.on('close', abort)
    return controller
  }

  /**
   * Read a conversation transcript.
   * @param {string} sessionId conversation id.
   * @param {AbortSignal} signal cancellation.
   * @returns {Promise<{messages: unknown[], running: boolean, pendingInput: string[]}>} transcript view.
   */
  async function readTranscript(sessionId, signal) {
    const page = await ctx.sessionController.events({
      address: { kind: 'session', sessionId },
      maxMessages: HISTORY_MAX_MESSAGES,
    }, signal)
    const messages = []
    for (const record of page.records ?? []) {
      const event = record.event
      if (event === null || typeof event !== 'object') continue
      if (event.type === 'user/message') {
        const text = textOfContent(event.data?.content)
        if (text.length > 0) messages.push({ role: 'user', text, at: event.time })
      } else if (event.type === 'assistant/message') {
        const text = textOfContent(event.data?.message?.content)
        if (text.length > 0) messages.push({ role: 'assistant', text, at: event.time })
      }
    }
    let running = false
    let pendingInput = []
    try {
      const state = await ctx.sessionController.state({ sessionId }, signal)
      running = state.running === true
      pendingInput = Array.isArray(state.pendingInput) ? state.pendingInput : []
    } catch {
      // Cold sessions may not report passive state; the transcript is still valid.
    }
    return { messages, running, pendingInput }
  }

  /**
   * Send one message and wait for the turn to finish.
   * @param {Record<string, any>} record tracked conversation.
   * @param {string} message user message text.
   * @param {number} timeoutMs wait bound.
   * @param {AbortSignal} signal cancellation.
   * @returns {Promise<Record<string, unknown>>} reply result.
   */
  async function sendMessage(record, message, timeoutMs, signal) {
    if (busy.has(record.id)) {
      const error = new Error('this conversation already has a message in flight')
      error.code = 'busy'
      throw error
    }
    busy.add(record.id)
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal.reason)
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
    activeWaits.set(record.id, { controller, startedAt: Date.now() })
    try {
      let before
      try {
        before = await ctx.sessionController.state({ sessionId: record.id }, controller.signal)
      } catch {
        before = { cursor: 0, running: false }
      }
      if (before.running === true) {
        const error = new Error('the agent is still running a turn; wait for it to finish')
        error.code = 'busy'
        throw error
      }
      await outsideAgentScope(() => ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId: record.id,
        mode: 'queue',
        content: [{ type: 'text', text: message }],
      }, controller.signal))
      record.lastActiveAt = Date.now()
      record.messageCount = (Number.isInteger(record.messageCount) ? record.messageCount : 0) + 1
      if (typeof record.title !== 'string' || record.title.length === 0) record.title = excerpt(message, 80)
      persist()
      const waited = await ctx.sessionController.wait({
        sessionId: record.id,
        timeoutMs,
        afterSeq: typeof before.cursor === 'number' ? before.cursor : 0,
        maxMessages: 300,
      }, controller.signal)
      const reply = assistantTextOf(waited.output?.records ?? [])
      record.lastActiveAt = Date.now()
      persist()
      const replyText = reply.all.length > 0 ? reply.all : reply.last
      return {
        reply: { text: replyText, reason: waited.reason },
        reason: waited.reason,
        pendingInput: Array.isArray(waited.state?.pendingInput) ? waited.state.pendingInput : [],
        running: waited.state?.running === true,
        conversation: conversationView(record, await defaultWorkspace().catch(() => null)),
      }
    } finally {
      busy.delete(record.id)
      activeWaits.delete(record.id)
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Cancel the running turn of one conversation.
   * @param {string} sessionId conversation id.
   * @returns {Promise<void>} resolves after the cancel request.
   */
  async function cancelConversation(sessionId) {
    ctx.sessionController.cancel({ sessionId })
    const active = activeWaits.get(sessionId)
    if (active !== undefined) active.controller.abort(new Error('cancelled by API caller'))
  }

  // ── HTTP handling ────────────────────────────────────────────────────────

  /**
   * Serve the chat window page.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url request URL.
   */
  async function handlePage(req, res, url) {
    const expected = token()
    const queryToken = url.searchParams.get('token')
    const cookies = typeof req.headers.cookie === 'string' ? req.headers.cookie : ''
    const cookieMatch = /(?:^|;\s*)dsh_chat_token=([^;]+)/.exec(cookies)
    const cookieToken = cookieMatch === null ? '' : decodeURIComponent(cookieMatch[1])

    if (queryToken !== null && expected.length > 0 && safeEqual(queryToken, expected)) {
      res.writeHead(302, {
        location: '/',
        'set-cookie': `${TOKEN_COOKIE}=${encodeURIComponent(expected)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    const known = !tokenRequired()
      || (cookieToken.length > 0 && expected.length > 0 && safeEqual(cookieToken, expected))
      || isLoopback(req)
    if (!known) {
      const zh = prefersChinese(req)
      writeHtml(res, 401, `${tokenPage(zh, false)}`)
      return
    }
    const zh = prefersChinese(req)
    let template = ''
    try {
      template = readFileSync(new URL('./chat.html', import.meta.url), 'utf8')
    } catch {
      writeHtml(res, 503, chatUnavailablePage(zh))
      return
    }
    const workspace = await targetWorkspace().catch(() => null)
    const boot = {
      token: tokenRequired() ? expected : '',
      tokenRequired: tokenRequired(),
      base: `http://${req.headers.host ?? `127.0.0.1:${chatConfig().port}`}`,
      workspace,
      defaultWorkspace: await defaultWorkspace().catch(() => null),
      workspaces: workspaceList(),
      selectedWorkspaceId: selectedWorkspaceId(),
      expiresAt: typeof chatConfig().expiresAt === 'number' ? chatConfig().expiresAt : null,
      expired: chatExpired(),
      instruction: buildInstruction(zh, workspace),
      messageTimeoutMs: DEFAULT_MESSAGE_TIMEOUT_MS,
    }
    const json = JSON.stringify(boot).replaceAll('<', '\\u003c')
    let html
    if (template.includes('__DSH_CHAT_BOOT_JSON__')) {
      html = template.replaceAll('__DSH_CHAT_BOOT_JSON__', json)
    } else {
      const script = `<script>window.__DSH_CHAT_BOOT__=${json}<\/script>`
      html = template.includes('</head>') ? template.replace('</head>', `${script}</head>`) : `${script}${template}`
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
    })
    res.end(html)
  }

  /**
   * Handle the token entry form.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  async function handleTokenLogin(req, res) {
    const zh = prefersChinese(req)
    if (!tokenRequired()) {
      res.writeHead(302, { location: '/', 'cache-control': 'no-store' })
      res.end()
      return
    }
    let body = ''
    try {
      body = await readBody(req, 8 * 1024)
    } catch {
      writeHtml(res, 413, tokenPage(zh, true))
      return
    }
    const form = new URLSearchParams(body)
    const supplied = form.get('token') ?? ''
    const expected = token()
    if (expected.length > 0 && safeEqual(supplied.trim(), expected)) {
      res.writeHead(302, {
        location: '/',
        'set-cookie': `${TOKEN_COOKIE}=${encodeURIComponent(expected)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    await new Promise(resolve => setTimeout(resolve, 300))
    writeHtml(res, 401, tokenPage(zh, true))
  }

  /**
   * Route one authenticated chat API request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url request URL.
   * @param {string[]} segments path segments below /api.
   */
  async function handleApi(req, res, url, segments) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type, x-dsh-chat-token',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-max-age': '600',
      })
      res.end()
      return
    }
    const zh = prefersChinese(req)
    // GET /api/health is the one endpoint that needs no token (liveness probe).
    if (segments.length === 1 && segments[0] === 'health') {
      writeJson(res, 200, {
        ok: true,
        service: 'dsh-chat-only',
        version: 4,
        tokenRequired: tokenRequired(),
        expired: chatExpired(),
        expiresAt: typeof chatConfig().expiresAt === 'number' ? chatConfig().expiresAt : null,
      })
      return
    }
    if (!authorized(req)) {
      writeJson(res, 401, { ok: false, error: { code: 'unauthorized', message: zh ? '访问令牌无效，请从主机设置页复制连接指示' : 'invalid access token; copy the connection instruction from the host settings page' } })
      return
    }
    const workspace = await targetWorkspace().catch(() => null)
    const controller = requestController(req, res)

    // GET /api/info
    if (segments.length === 1 && segments[0] === 'info') {
      writeJson(res, 200, {
        ok: true,
        service: 'dsh-chat-only',
        version: 4,
        tokenRequired: tokenRequired(),
        workspace,
        workspaces: workspaceList(),
        selectedWorkspaceId: selectedWorkspaceId(),
        defaultWorkspace: await defaultWorkspace().catch(() => null),
        expiresAt: typeof chatConfig().expiresAt === 'number' ? chatConfig().expiresAt : null,
        expired: chatExpired(),
        limits: { messageTimeoutMs: DEFAULT_MESSAGE_TIMEOUT_MS },
        endpoints: [
          'GET /api/health (no auth)',
          'GET /api/info',
          'GET /api/conversations',
          'POST /api/conversations',
          'GET /api/conversations/:id',
          'POST /api/conversations/:id/messages',
          'POST /api/conversations/:id/cancel',
        ],
        instruction: buildInstruction(zh, workspace),
      })
      return
    }
    // /api/conversations...
    if (segments[0] !== 'conversations') {
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown endpoint ${url.pathname}` } })
      return
    }
    const id = segments[1] ?? null
    const action = segments[2] ?? null
    try {
      if (id === null) {
        if (req.method === 'GET') {
          const config = chatConfig()
          const items = Array.isArray(config.conversations) ? config.conversations : []
          const conversations = []
          for (const record of items) {
            const view = conversationView(record, workspace)
            const active = busy.has(record.id)
            conversations.push({ ...view, running: active })
          }
          writeJson(res, 200, { ok: true, conversations })
          return
        }
        if (req.method === 'POST') {
          writeJson(res, 200, { ok: true, conversation: await createConversation() })
          return
        }
        writeJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'use GET or POST' } })
        return
      }
      const record = findConversation(id)
      if (record === null) {
        writeJson(res, 404, { ok: false, error: { code: 'conversation-not-found', message: 'this conversation was not created through the chat API (or was not retained)' } })
        return
      }
      if (action === null && req.method === 'GET') {
        const transcript = await readTranscript(id, controller.signal)
        writeJson(res, 200, {
          ok: true,
          conversation: conversationView(record, workspace),
          messages: transcript.messages,
          running: transcript.running,
          pendingInput: transcript.pendingInput,
        })
        return
      }
      if (action === 'messages' && req.method === 'POST') {
        const body = await readBody(req, MAX_BODY_BYTES)
        let payload
        try {
          payload = JSON.parse(body)
        } catch {
          writeJson(res, 400, { ok: false, error: { code: 'invalid-json', message: 'request body must be JSON: {"message":"..."}' } })
          return
        }
        const message = payload !== null && typeof payload === 'object' ? payload.message : undefined
        if (typeof message !== 'string' || message.trim().length === 0) {
          writeJson(res, 400, { ok: false, error: { code: 'invalid-message', message: 'message must be a non-empty string' } })
          return
        }
        if (message.length > MAX_MESSAGE_CHARS) {
          writeJson(res, 413, { ok: false, error: { code: 'message-too-long', message: `message must be at most ${MAX_MESSAGE_CHARS} characters` } })
          return
        }
        const requested = payload?.timeoutMs
        const timeoutMs = typeof requested === 'number' && Number.isFinite(requested)
          ? Math.max(5_000, Math.min(DEFAULT_MESSAGE_TIMEOUT_MS, Math.floor(requested)))
          : DEFAULT_MESSAGE_TIMEOUT_MS
        try {
          const result = await sendMessage(record, message, timeoutMs, controller.signal)
          if (res.writableEnded) return
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          if (res.writableEnded) return
          const code = error?.code
          if (code === 'busy') {
            writeJson(res, 409, { ok: false, error: { code: 'busy', message: error instanceof Error ? error.message : String(error) } })
            return
          }
          writeJson(res, 500, { ok: false, error: { code: 'chat-failed', message: error instanceof Error ? error.message : String(error) } })
        }
        return
      }
      if (action === 'cancel' && req.method === 'POST') {
        await cancelConversation(id)
        writeJson(res, 200, { ok: true })
        return
      }
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown conversation action ${req.method} ${url.pathname}` } })
    } catch (error) {
      if (!res.headersSent) {
        writeJson(res, 500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
      } else {
        res.destroy()
      }
    }
  }

  /**
   * Route one request on the chat listener.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   */
  function handle(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://chat.local')
    } catch {
      writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'invalid URL' } })
      return
    }
    const pathname = url.pathname
    if (chatExpired()) {
      if (pathname === '/api/health') {
        writeJson(res, 200, { ok: true, service: 'dsh-chat-only', version: 4, expired: true, expiresAt: chatConfig().expiresAt })
        return
      }
      if (pathname.startsWith('/api/')) {
        writeJson(res, 403, { ok: false, error: { code: 'chat-expired', message: 'the chat window has expired; adjust its expiry on the host settings page' } })
        return
      }
      writeHtml(res, 403, chatExpiredPage(prefersChinese(req)))
      return
    }
    if (pathname === '/' || pathname === '/index.html') {
      void outsideAgentScope(() => handlePage(req, res, url)).catch(() => {
        if (!res.headersSent) writeHtml(res, 500, chatUnavailablePage(true))
      })
      return
    }
    if (pathname === '/__chat/login' && req.method === 'POST') {
      void handleTokenLogin(req, res).catch(() => {
        if (!res.headersSent) writeHtml(res, 500, tokenPage(true, true))
      })
      return
    }
    if (pathname === '/__chat/logout') {
      res.writeHead(302, {
        location: '/',
        'set-cookie': `${TOKEN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    if (pathname.startsWith('/api/')) {
      const segments = pathname.slice('/api/'.length).split('/').filter(part => part.length > 0)
      void outsideAgentScope(() => handleApi(req, res, url, segments)).catch(error => {
        if (!res.headersSent) writeJson(res, 500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
        else res.destroy()
      })
      return
    }
    writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `no route for ${pathname}` } })
  }

  // ── Listener lifecycle ──────────────────────────────────────────────────

  /** @returns {number | null} actual listening port. */
  function listenerPort() {
    if (server === null) return null
    const address = server.address()
    return address !== null && typeof address === 'object' ? address.port : null
  }

  /**
   * Start the chat listener on the configured port.
   * @returns {Promise<void>} resolves when listening.
   */
  function start() {
    const port = chatConfig().port
    return new Promise((resolve, reject) => {
      let listening = false
      const created = createServer(handle)
      created.on('clientError', (_error, socket) => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        } catch {
          socket.destroy()
        }
      })
      created.on('error', error => {
        if (!listening) {
          reject(error)
          return
        }
        lastError = error instanceof Error ? error.message : String(error)
        ctx.logger?.warn?.(`dsh-lan-access: chat listener error: ${lastError}`)
      })
      created.listen(port, '0.0.0.0', () => {
        listening = true
        server = created
        lastError = null
        resolve()
      })
    })
  }

  /**
   * Stop the chat listener.
   * @returns {Promise<void>} resolves once closed.
   */
  async function stop() {
    const current = server
    server = null
    for (const active of activeWaits.values()) active.controller.abort(new Error('chat gateway stopped'))
    activeWaits.clear()
    if (current === null) return
    await new Promise(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      current.close(finish)
      current.closeAllConnections?.()
      setTimeout(finish, 1500)
    })
  }

  return { start, stop, handle, stateView, listenerPort, buildInstruction, defaultWorkspace, token, get lastError() { return lastError } }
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
 * Token gate page.
 * @param {boolean} zh Chinese copy.
 * @param {boolean} failed whether the last attempt failed.
 * @returns {string} page HTML.
 */
function tokenPage(zh, failed) {
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${zh ? 'DSH 对话窗口 · 访问令牌' : 'DSH chat window · access token'}</title>
<style>
  :root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#1c1d20;--muted:#6b7078;--line:#e3e5e9;--accent:#3d7bff;--error:#d92d20;--input:#fff}
  @media (prefers-color-scheme:dark){:root{--bg:#16171a;--card:#1f2125;--text:#eceef2;--muted:#9aa0aa;--line:#2e3137;--accent:#5b8dff;--error:#ff6b5e;--input:#17181b}}
  *{box-sizing:border-box}html,body{margin:0;min-height:100%}
  body{background:var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px}
  main{width:100%;max-width:380px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:26px 24px;box-shadow:0 12px 32px rgba(0,0,0,.1)}
  h1{font-size:19px;margin:0 0 8px}p{color:var(--muted);font-size:13px;margin:0 0 16px}
  label{display:block;font-size:12.5px;font-weight:600;margin:0 0 6px}
  input{width:100%;height:40px;padding:0 12px;border-radius:10px;border:1px solid var(--line);background:var(--input);color:var(--text);font-size:14px}
  button{width:100%;height:40px;margin-top:16px;border:0;border-radius:10px;background:var(--accent);color:#fff;font-size:14px;font-weight:600;cursor:pointer}
  .error{margin:0 0 14px;padding:9px 11px;border-radius:9px;font-size:12.5px;color:var(--error);background:color-mix(in srgb,var(--error) 12%,transparent);border:1px solid color-mix(in srgb,var(--error) 34%,transparent)}
</style></head><body><main><div class="card">
<h1>${zh ? '输入对话窗口令牌' : 'Enter the chat window token'}</h1>
<p>${zh ? '对话窗口需要主机设置页生成的访问令牌；可在 设置 → 局域网访问 → 仅对话窗口 中复制“打开对话窗口”链接。' : 'The chat window needs the token generated on the host; copy the open-window link from Settings → LAN access → Chat-only window.'}</p>
${failed ? `<p class="error">${zh ? '令牌不正确。' : 'Incorrect token.'}</p>` : ''}
<form method="post" action="/__chat/login" autocomplete="off">
<label for="token">${zh ? '访问令牌' : 'Token'}</label>
<input id="token" name="token" type="password" autofocus required autocomplete="off" placeholder="dsh_chat_...">
<button type="submit">${zh ? '进入' : 'Continue'}</button>
</form></div></main></body></html>`
}

/**
 * Page shown when the chat window's configured expiry has passed.
 * @param {boolean} zh Chinese copy.
 * @returns {string} page HTML.
 */
function chatExpiredPage(zh) {
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${zh ? '对话窗口已过期' : 'Chat window expired'}</title>
<style>body{font:14px/1.6 -apple-system,"Segoe UI","PingFang SC",sans-serif;padding:32px;max-width:640px;margin:auto;color:#1c1d20;background:#f6f7f9}@media (prefers-color-scheme:dark){body{color:#eceef2;background:#16171a}}h1{font-size:19px}p{color:#6b7078}@media (prefers-color-scheme:dark){p{color:#9aa0aa}}</style></head>
<body><h1>${zh ? '对话窗口已过期' : 'Chat window expired'}</h1>
<p>${zh ? '该对话窗口的生效时间已到，访问已被拒绝。请在主机的 设置 → 局域网访问 → 仅对话窗口 中调整生效时间，或选择“永不过期”。' : 'The chat window expiry has passed and access is refused. Adjust its expiry under Settings → LAN access → Chat-only window on the host, or choose “Never expires”.'}</p></body></html>`
}

/**
 * Fallback page when chat.html is missing from the bundle.
 * @param {boolean} zh Chinese copy.
 * @returns {string} page HTML.
 */
function chatUnavailablePage(zh) {
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>DSH chat</title>
<style>body{font:14px/1.6 -apple-system,"Segoe UI","PingFang SC",sans-serif;padding:32px;max-width:720px;margin:auto;color:#1c1d20;background:#f6f7f9}code{background:#eceef2;padding:1px 5px;border-radius:5px}</style></head>
<body><h1>${zh ? '对话窗口页面缺失' : 'Chat window page missing'}</h1>
<p>${zh ? '插件包里没有 chat.html。API 仍然可用：请在主机设置页复制连接指示；或重新安装完整插件包。' : 'chat.html is not present in the plugin bundle. The API still works; copy the connection instruction from the host settings page, or reinstall the complete bundle.'}</p></body></html>`
}

/**
 * Create a fresh chat access token.
 * @returns {string} token text.
 */
export function createChatToken() {
  return `dsh_chat_${randomBytes(24).toString('hex')}`
}
