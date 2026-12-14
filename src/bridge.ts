/**
 * Thin stdio-to-Streamable-HTTP bridge for the SharpAPI MCP server.
 *
 * Forwards newline-delimited JSON-RPC 2.0 messages between stdin/stdout and the
 * hosted Streamable HTTP MCP endpoint (`https://mcp.sharpapi.io/mcp`), so local
 * stdio clients immediately receive every tool, resource, prompt, and protocol
 * update served by the hosted endpoint without waiting on package releases.
 *
 * Designed for stateless POST Streamable HTTP endpoints; interactive server
 * requests delivered inside a POST `text/event-stream` response are forwarded
 * incrementally as each SSE event completes, and client JSON-RPC responses
 * bypass the outbound request concurrency limit so open SSE streams cannot
 * deadlock.
 *
 * Security invariants:
 *  - SHARPAPI_KEY is sent strictly in the X-API-Key header, never in URLs.
 *  - Remote endpoints require `https://` (`http://` is permitted only on
 *    loopback addresses for local testing); credential-bearing URLs are refused.
 *  - Redirects are refused (`redirect: 'error'`) so X-API-Key is never
 *    forwarded across origins.
 *  - Control characters in SHARPAPI_KEY are rejected before any network call.
 *  - Every error string written to stdout or stderr is passed through the
 *    key redactor.
 *  - stdout carries only valid single-line JSON-RPC messages; diagnostics go
 *    to stderr.
 */
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { makeRedactor } from './redact.js'
import { VERSION } from './tools.js'

export const DEFAULT_MCP_URL = 'https://mcp.sharpapi.io/mcp'

// Gateway statuses on which a SAFE_RETRY_METHODS request is sent again.
const RETRY_STATUSES = new Set([502, 503, 504])
// Protocol methods that only read. Each may be sent up to `attempts` times:
// again after a dropped connection, and again after a 502/503/504.
const SAFE_RETRY_METHODS = new Set([
  'initialize',
  'server/discover',
  'ping',
  'tools/list',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'prompts/list',
  'prompts/get',
])
// Methods sent at most twice, the second time only when the first send got no
// HTTP response at all: the connection was refused, reset or closed before a
// status line arrived. The usual case is an idle keep-alive connection that the
// server closes just as a request goes out; Node's fetch does not send a POST
// again by itself, so without this the call fails. Nothing is sent again once
// any response has arrived, whatever it says (an HTTP error status, a JSON-RPC
// error, a tool result with isError, an answer that broke off part way): the
// server, or a gateway in front of it, has seen the call and may have run it,
// and part of a streamed answer may already be on stdout. Nor after a timeout:
// the server may still be working on the call.
//
// A second tools/call is safe because every tool the hosted server offers is
// read-only. tools/list marks each one readOnlyHint: true and
// destructiveHint: false, so calling it again reads fresh data and changes
// nothing. A tool may also be marked idempotentHint: false when its live answer
// can differ from one call to the next; MCP gives that hint meaning only for
// tools that are not read-only. If the server ever offers a tool that changes
// state, this rule has to exclude it before that tool ships.
const RETRY_ONCE_ON_DROP_METHODS = new Set(['tools/call'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const MAX_ERROR_BODY_BYTES = 64 * 1024
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024
const SAFE_HEADER_TOKEN = /^[\x21-\x7e]{1,256}$/

export interface StdioBridgeOptions {
  apiKey: string
  mcpUrl?: string
  userAgent?: string
  timeoutMs?: number
  /**
   * Most sends of one request (default 3) for a SAFE_RETRY_METHODS method. A
   * tool call gets at most two (RETRY_ONCE_ON_DROP_METHODS); any other method
   * is sent once.
   */
  attempts?: number
  maxInflight?: number
  input?: Readable
  output?: Writable
  errorOut?: Writable
  /** Optional custom fetch for testing. */
  fetchFn?: typeof fetch
}

/** Validate the hosted MCP URL before making any request. */
export function validateMcpUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('SHARPAPI_MCP_URL is not a valid URL.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('SHARPAPI_MCP_URL must use https:// (or http:// on loopback).')
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error('SHARPAPI_MCP_URL must use https:// for remote hosts (http:// is allowed only on localhost, 127.0.0.1, or [::1]).')
  }
  if (url.username || url.password) {
    throw new Error('SHARPAPI_MCP_URL must not contain embedded credentials.')
  }
  if (url.searchParams.has('api_key') || url.searchParams.has('key')) {
    throw new Error('SHARPAPI_MCP_URL must not carry an API key in the query string; use SHARPAPI_KEY.')
  }
  return url
}

type RpcObject = {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  result?: unknown
  error?: unknown
  params?: Record<string, unknown>
}

function isRpcResponseObject(v: unknown): v is RpcObject {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as RpcObject
  return 'id' in o && o.id !== undefined && !('method' in o) && ('result' in o || 'error' in o)
}

function isClientResponseMessage(msg: unknown): boolean {
  if (Array.isArray(msg)) return msg.length > 0 && msg.every(isRpcResponseObject)
  return isRpcResponseObject(msg)
}

/**
 * When a request may be sent again. `attempts` counts every send, the first
 * included. With `onGatewayStatus`, a 502/503/504 response is sent again too;
 * without it, only a send that got no HTTP response at all.
 */
interface RetryPolicy {
  attempts: number
  onGatewayStatus: boolean
}

/** The policy for one message; for a batch, the strictest among its messages. */
function retryPolicyFor(msg: unknown, attempts: number): RetryPolicy {
  const methods = (Array.isArray(msg) ? msg : [msg]).map((m) =>
    m && typeof m === 'object' && !Array.isArray(m) && typeof (m as RpcObject).method === 'string'
      ? ((m as RpcObject).method as string)
      : '',
  )
  if (methods.length > 0 && methods.every((m) => SAFE_RETRY_METHODS.has(m))) {
    return { attempts, onGatewayStatus: true }
  }
  if (methods.length > 0 && methods.every((m) => SAFE_RETRY_METHODS.has(m) || RETRY_ONCE_ON_DROP_METHODS.has(m))) {
    return { attempts: Math.min(attempts, 2), onGatewayStatus: false }
  }
  return { attempts: 1, onGatewayStatus: false }
}

function replyIds(msg: unknown): { isBatch: boolean; ids: Array<string | number | null> } {
  if (Array.isArray(msg)) {
    const ids = msg
      .filter((m): m is RpcObject => Boolean(m && typeof m === 'object' && 'method' in m && 'id' in m && (m as RpcObject).id !== undefined))
      .map((m) => m.id ?? null)
    return { isBatch: true, ids }
  }
  if (msg && typeof msg === 'object' && 'method' in msg && 'id' in msg && (msg as RpcObject).id !== undefined) {
    return { isBatch: false, ids: [(msg as RpcObject).id ?? null] }
  }
  return { isBatch: false, ids: [] }
}

function extractMcpHeaders(msg: unknown): { headers: Record<string, string>; method: string; metaVersion: string } {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { headers: {}, method: '', metaVersion: '' }
  }
  const rpc = msg as RpcObject
  const headers: Record<string, string> = {}
  const method = typeof rpc.method === 'string' ? rpc.method : ''
  if (method && SAFE_HEADER_TOKEN.test(method)) headers['Mcp-Method'] = method

  let metaVersion = ''
  const params = rpc.params && typeof rpc.params === 'object' ? rpc.params : undefined
  if (params) {
    const meta = params._meta && typeof params._meta === 'object'
      ? (params._meta as Record<string, unknown>)
      : undefined
    const proto = typeof meta?.['io.modelcontextprotocol/protocolVersion'] === 'string'
      ? meta['io.modelcontextprotocol/protocolVersion']
      : ''
    if (proto && SAFE_HEADER_TOKEN.test(proto)) {
      headers['Mcp-Protocol-Version'] = proto
      metaVersion = proto
    }

    let name = ''
    if ((method === 'tools/call' || method === 'prompts/get') && typeof params.name === 'string') {
      name = params.name
    } else if (method === 'resources/read' && typeof params.uri === 'string') {
      name = params.uri
    }
    if (name && SAFE_HEADER_TOKEN.test(name)) headers['Mcp-Name'] = name
  }
  return { headers, method, metaVersion }
}

/** Parse Server-Sent Events into individual data payloads. */
export function parseSseEvents(text: string): string[] {
  const events: string[] = []
  let dataLines: string[] = []
  const flush = () => {
    if (dataLines.length > 0) {
      events.push(dataLines.join('\n'))
      dataLines = []
    }
  }
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === '') {
      flush()
    } else if (rawLine.startsWith(':')) {
      continue
    } else if (rawLine.startsWith('data:')) {
      const value = rawLine.slice(5)
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
  flush()
  return events
}

async function readBoundedText(resp: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!resp.body) return { text: '', truncated: false }
  const reader = resp.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const remain = maxBytes - total
      if (value.length > remain) {
        if (remain > 0) chunks.push(value.subarray(0, remain))
        truncated = true
        break
      }
      chunks.push(value)
      total += value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

/**
 * Stream a `text/event-stream` response incrementally, invoking `onEvent` as
 * soon as each SSE event boundary arrives rather than buffering until EOF.
 */
async function streamSseResponse(
  resp: Response,
  maxBytes: number,
  onEvent: (payload: string) => void,
): Promise<{ truncated: boolean }> {
  if (!resp.body) return { truncated: false }
  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let total = 0
  let lineBuf = ''
  let dataLines: string[] = []
  let truncated = false

  const flushEvent = () => {
    if (dataLines.length > 0) {
      onEvent(dataLines.join('\n'))
      dataLines = []
    }
  }
  const consumeLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      flushEvent()
    } else if (!line.startsWith(':') && line.startsWith('data:')) {
      const value = line.slice(5)
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
  const feed = (text: string) => {
    lineBuf += text
    for (let nl; (nl = lineBuf.indexOf('\n')) >= 0; ) {
      consumeLine(lineBuf.slice(0, nl))
      lineBuf = lineBuf.slice(nl + 1)
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > maxBytes) {
        truncated = true
        break
      }
      feed(decoder.decode(value, { stream: true }))
    }
    if (!truncated) {
      feed(decoder.decode())
      if (lineBuf.length > 0) consumeLine(lineBuf)
      flushEvent()
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { truncated }
}

function isRedirectError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const causeMsg = err.cause instanceof Error ? err.cause.message : String(err.cause ?? '')
  return /redirect/i.test(err.message) || /redirect/i.test(causeMsg)
}

function backoff(attempt: number): Promise<void> {
  const ceiling = Math.min(500 * 2 ** (attempt - 1), 4000)
  return new Promise((r) => setTimeout(r, Math.random() * ceiling))
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: Record<string, unknown>) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data ? { data } : {}) },
  }
}

/**
 * Start forwarding stdio JSON-RPC messages to the hosted SharpAPI MCP endpoint.
 * Resolves once stdin closes and every in-flight request has finished.
 */
export function serveStdioBridge(opts: StdioBridgeOptions): Promise<void> {
  if (!opts.apiKey || /[\u0000-\u001f\u007f]/.test(opts.apiKey)) {
    throw new Error('SHARPAPI_KEY is missing or contains a control character.')
  }
  const target = validateMcpUrl(opts.mcpUrl || DEFAULT_MCP_URL)
  const redact = makeRedactor(opts.apiKey)
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout
  const errorOut = opts.errorOut ?? process.stderr
  const fetchFn = opts.fetchFn ?? fetch
  const userAgent = opts.userAgent ?? `sharpapi-mcp/${VERSION} (stdio-bridge)`
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 30_000)
  const attempts = Math.max(1, opts.attempts ?? 3)
  const maxInflight = Math.max(1, opts.maxInflight ?? 16)

  let sessionId = ''
  let lastProtocolVersion = ''
  let inflight = 0
  let bypassInflight = 0
  const queue: unknown[] = []
  let closed = false
  let resolveDone!: () => void
  const done = new Promise<void>((r) => { resolveDone = r })

  const writeJson = (payload: unknown) => {
    output.write(redact(JSON.stringify(payload)) + '\n')
  }
  const writeErr = (msg: string) => {
    errorOut.write(redact(msg) + '\n')
  }

  const captureNegotiatedVersion = (rpcResp: unknown, reqMethod: string) => {
    if (reqMethod !== 'initialize' || !rpcResp || typeof rpcResp !== 'object' || Array.isArray(rpcResp)) return
    const result = (rpcResp as { result?: unknown }).result
    const negotiated = result && typeof result === 'object'
      ? (result as { protocolVersion?: unknown }).protocolVersion
      : undefined
    if (typeof negotiated === 'string' && SAFE_HEADER_TOKEN.test(negotiated)) {
      lastProtocolVersion = negotiated
    }
  }

  const maybeFinish = () => {
    if (closed && inflight === 0 && bypassInflight === 0 && queue.length === 0) resolveDone()
  }

  async function postWithRetry(
    body: string,
    extraHeaders: Record<string, string>,
    policy: RetryPolicy,
  ): Promise<{ resp: Response; clearTimer: () => void }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'X-API-Key': opts.apiKey,
      'User-Agent': userAgent,
      ...extraHeaders,
    }
    if (sessionId) headers['Mcp-Session-Id'] = sessionId
    if (!headers['Mcp-Protocol-Version'] && lastProtocolVersion) {
      headers['Mcp-Protocol-Version'] = lastProtocolVersion
    }

    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`Upstream MCP request timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      const clearTimer = () => clearTimeout(timer)

      let resp: Response
      try {
        resp = await fetchFn(target, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: controller.signal,
        })
      } catch (err) {
        // fetch rejected: the send hit the timeout, met a redirect (refused by
        // redirect: 'error'), or got no HTTP response at all, for example
        // because the connection was refused, reset or closed before a status
        // line. Only that last case is sent again, up to policy.attempts.
        // fetch resolves as soon as response headers arrive; a body that
        // breaks off after that fails later, while handleMessage reads it,
        // and is never sent again.
        clearTimer()
        if (isRedirectError(err)) {
          throw new Error('Upstream MCP endpoint redirected; redirects are refused to protect SHARPAPI_KEY')
        }
        const isTimeout = timedOut || (err instanceof Error && err.name === 'TimeoutError')
        if (!isTimeout && attempt < policy.attempts) {
          await backoff(attempt)
          continue
        }
        throw isTimeout ? new Error(`Upstream MCP request timed out after ${timeoutMs}ms`) : err
      }
      // A response arrived. From here only a gateway status is sent again, and
      // only for a method whose policy allows it.
      if (policy.onGatewayStatus && RETRY_STATUSES.has(resp.status) && attempt < policy.attempts) {
        clearTimer()
        await resp.body?.cancel().catch(() => {})
        await backoff(attempt)
        continue
      }
      return { resp, clearTimer }
    }
  }

  async function handleMessage(parsed: unknown): Promise<void> {
    const { isBatch, ids } = replyIds(parsed)
    const expects = ids.length > 0
    const pendingIds = new Set<string | number | null>(ids)
    const clearMatchedIds = (payload: unknown): number => {
      const items = Array.isArray(payload) ? payload : [payload]
      let matched = 0
      for (const item of items) {
        if (isRpcResponseObject(item) && pendingIds.has(item.id ?? null)) {
          pendingIds.delete(item.id ?? null)
          matched++
        }
      }
      return matched
    }
    const emitRpcError = (code: number, message: string, data?: Record<string, unknown>) => {
      if (!expects || pendingIds.size === 0) {
        writeErr(`sharpapi-mcp bridge error: ${message}`)
        return
      }
      const remaining = [...pendingIds]
      pendingIds.clear()
      if (isBatch) writeJson(remaining.map((id) => jsonRpcError(id, code, message, data)))
      else writeJson(jsonRpcError(remaining[0], code, message, data))
    }

    const { headers: mcpHeaders, method: reqMethod, metaVersion } = extractMcpHeaders(parsed)
    if (metaVersion) lastProtocolVersion = metaVersion

    let resp: Response
    let clearTimer: () => void
    try {
      const res = await postWithRetry(JSON.stringify(parsed), mcpHeaders, retryPolicyFor(parsed, attempts))
      resp = res.resp
      clearTimer = res.clearTimer
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : String(err))
      emitRpcError(-32000, `SharpAPI MCP request failed: ${msg}`)
      return
    }

    try {
      const nextSession = resp.headers.get('mcp-session-id')
      if (nextSession && SAFE_HEADER_TOKEN.test(nextSession)) sessionId = nextSession

      if (resp.status === 202 || resp.status === 204) {
        await resp.body?.cancel().catch(() => {})
        if (pendingIds.size > 0) {
          emitRpcError(-32000, `Upstream MCP returned HTTP ${resp.status} without a JSON-RPC reply`, {
            http_status: resp.status,
          })
        }
        return
      }

      if (!resp.ok) {
        let rawErr = ''
        try {
          rawErr = redact((await readBoundedText(resp, MAX_ERROR_BODY_BYTES)).text)
        } catch (err) {
          const msg = redact(err instanceof Error ? err.message : String(err))
          emitRpcError(-32000, `SharpAPI MCP returned HTTP ${resp.status} and failed while reading body: ${msg}`, {
            http_status: resp.status,
          })
          return
        }
        const retryAfter = resp.headers.get('retry-after') || undefined
        let errMsg = `SharpAPI MCP returned HTTP ${resp.status}`
        let errCode = -32000
        try {
          const obj = JSON.parse(rawErr) as { jsonrpc?: unknown; error?: { code?: number; message?: string } | string }
          if (obj && typeof obj === 'object' && obj.jsonrpc === '2.0' && obj.error) {
            if (expects && clearMatchedIds(obj) > 0) {
              writeJson(obj)
              if (pendingIds.size > 0) {
                emitRpcError(-32000, errMsg, {
                  http_status: resp.status,
                  ...(retryAfter ? { retry_after: retryAfter } : {}),
                })
              }
              return
            }
            if (typeof obj.error === 'object') {
              if (typeof obj.error.code === 'number') errCode = obj.error.code
              if (obj.error.message) errMsg = obj.error.message
            }
          } else if (typeof obj?.error === 'string' && obj.error) {
            errMsg = obj.error
          } else if (obj?.error && typeof obj.error === 'object' && obj.error.message) {
            errMsg = obj.error.message
          }
        } catch {
          if (rawErr.trim()) errMsg = `${errMsg}: ${rawErr.trim().slice(0, 240)}`
        }
        emitRpcError(errCode, errMsg, {
          http_status: resp.status,
          ...(retryAfter ? { retry_after: retryAfter } : {}),
        })
        return
      }

      const contentType = (resp.headers.get('content-type') || '').toLowerCase()
      if (contentType.includes('text/event-stream')) {
        // Headers arrived; clear the initial request timeout so interactive
        // server-to-client SSE exchanges are not aborted mid-conversation.
        clearTimer()
        try {
          const { truncated } = await streamSseResponse(resp, MAX_RESPONSE_BODY_BYTES, (payload) => {
            if (!payload.trim()) return
            try {
              const evt = JSON.parse(payload)
              captureNegotiatedVersion(evt, reqMethod)
              clearMatchedIds(evt)
              writeJson(evt)
            } catch {
              writeErr('sharpapi-mcp bridge ignored non-JSON SSE frame from upstream')
            }
          })
          if (truncated) {
            emitRpcError(-32000, `Upstream MCP SSE response exceeded ${MAX_RESPONSE_BODY_BYTES} bytes`)
          } else if (pendingIds.size > 0) {
            emitRpcError(-32000, 'Upstream MCP SSE stream ended before returning a JSON-RPC reply')
          }
        } catch (err) {
          const msg = redact(err instanceof Error ? err.message : String(err))
          emitRpcError(-32000, `SharpAPI MCP stream read failed: ${msg}`)
        }
        return
      }

      let bodyText = ''
      let truncated = false
      try {
        const res = await readBoundedText(resp, MAX_RESPONSE_BODY_BYTES)
        bodyText = res.text
        truncated = res.truncated
      } catch (err) {
        const msg = redact(err instanceof Error ? err.message : String(err))
        emitRpcError(-32000, `SharpAPI MCP response read failed: ${msg}`)
        return
      }
      if (truncated) {
        emitRpcError(-32000, `Upstream MCP response exceeded ${MAX_RESPONSE_BODY_BYTES} bytes`)
        return
      }
      if (!bodyText.trim()) {
        if (pendingIds.size > 0) {
          emitRpcError(-32000, 'Upstream MCP returned an empty response body')
        }
        return
      }

      try {
        const rpcResp = JSON.parse(bodyText)
        captureNegotiatedVersion(rpcResp, reqMethod)
        clearMatchedIds(rpcResp)
        writeJson(rpcResp)
        if (pendingIds.size > 0) {
          emitRpcError(-32000, 'Upstream MCP response omitted a JSON-RPC reply for this request')
        }
      } catch {
        emitRpcError(-32000, 'Upstream MCP returned malformed JSON')
      }
    } finally {
      clearTimer()
    }
  }

  const pump = () => {
    while (inflight < maxInflight && queue.length > 0) {
      const next = queue.shift()!
      inflight++
      handleMessage(next)
        .catch((err) => {
          writeErr(`sharpapi-mcp bridge unhandled error: ${err instanceof Error ? err.message : String(err)}`)
        })
        .finally(() => {
          inflight--
          pump()
          maybeFinish()
        })
    }
  }

  const rl = createInterface({ input, crlfDelay: Infinity })
  rl.on('line', (raw) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeJson(jsonRpcError(null, -32700, 'Parse error'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || (Array.isArray(parsed) && parsed.length === 0)) {
      writeJson(jsonRpcError(null, -32600, 'Invalid Request'))
      return
    }
    // Client JSON-RPC responses (e.g. replying to an interactive server request
    // inside an open SSE stream) must bypass the request concurrency limit so
    // saturated slots can never deadlock.
    if (isClientResponseMessage(parsed)) {
      bypassInflight++
      handleMessage(parsed)
        .catch((err) => {
          writeErr(`sharpapi-mcp bridge unhandled response error: ${err instanceof Error ? err.message : String(err)}`)
        })
        .finally(() => {
          bypassInflight--
          maybeFinish()
        })
      return
    }
    queue.push(parsed)
    pump()
  })
  rl.on('close', () => {
    closed = true
    maybeFinish()
  })

  return done
}
