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
 * incrementally as each SSE event completes.
 *
 * Security invariants:
 *  - SHARPAPI_KEY is sent strictly in the X-API-Key header, never in URLs.
 *  - Redirects are refused (`redirect: 'error'`) so X-API-Key is never
 *    forwarded across origins.
 *  - Control characters in SHARPAPI_KEY and non-HTTP(S) or credential-bearing
 *    endpoint URLs are rejected before any network call.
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

const RETRY_STATUSES = new Set([502, 503, 504])
const MAX_ERROR_BODY_BYTES = 64 * 1024
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024
const SAFE_HEADER_TOKEN = /^[\x21-\x7e]{1,256}$/

export interface StdioBridgeOptions {
  apiKey: string
  mcpUrl?: string
  userAgent?: string
  timeoutMs?: number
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
    throw new Error('SHARPAPI_MCP_URL must use https:// or http://.')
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
  params?: Record<string, unknown>
}

function replyIds(msg: unknown): { isBatch: boolean; ids: Array<string | number | null> } {
  if (Array.isArray(msg)) {
    const ids = msg
      .filter((m): m is RpcObject => Boolean(m && typeof m === 'object' && 'id' in m && (m as RpcObject).id !== undefined))
      .map((m) => m.id ?? null)
    return { isBatch: true, ids }
  }
  if (msg && typeof msg === 'object' && 'id' in msg && (msg as RpcObject).id !== undefined) {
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
  const queue: string[] = []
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
    if (closed && inflight === 0 && queue.length === 0) resolveDone()
  }

  async function postWithRetry(
    body: string,
    extraHeaders: Record<string, string>,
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
        clearTimer()
        if (isRedirectError(err)) {
          throw new Error('Upstream MCP endpoint redirected; redirects are refused to protect SHARPAPI_KEY')
        }
        const isTimeout = timedOut || (err instanceof Error && err.name === 'TimeoutError')
        if (!isTimeout && attempt < attempts) {
          await backoff(attempt)
          continue
        }
        throw isTimeout ? new Error(`Upstream MCP request timed out after ${timeoutMs}ms`) : err
      }
      if (RETRY_STATUSES.has(resp.status) && attempt < attempts) {
        clearTimer()
        await resp.body?.cancel().catch(() => {})
        await backoff(attempt)
        continue
      }
      return { resp, clearTimer }
    }
  }

  async function handleLine(line: string): Promise<void> {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      writeJson(jsonRpcError(null, -32700, 'Parse error'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || (Array.isArray(parsed) && parsed.length === 0)) {
      writeJson(jsonRpcError(null, -32600, 'Invalid Request'))
      return
    }

    const { isBatch, ids } = replyIds(parsed)
    const expects = ids.length > 0
    const pendingIds = new Set<string | number | null>(ids)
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
      const res = await postWithRetry(JSON.stringify(parsed), mcpHeaders)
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
        try {
          const obj = JSON.parse(rawErr) as { jsonrpc?: unknown; error?: { message?: string } | string }
          if (obj && typeof obj === 'object' && obj.jsonrpc === '2.0' && obj.error) {
            if (expects) {
              pendingIds.clear()
              writeJson(obj)
            } else {
              writeErr(`sharpapi-mcp bridge HTTP ${resp.status}: ${rawErr}`)
            }
            return
          }
          if (typeof obj?.error === 'string' && obj.error) errMsg = obj.error
          else if (obj?.error && typeof obj.error === 'object' && obj.error.message) errMsg = obj.error.message
        } catch {
          if (rawErr.trim()) errMsg = `${errMsg}: ${rawErr.trim().slice(0, 240)}`
        }
        emitRpcError(-32000, errMsg, {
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
              if (evt && typeof evt === 'object' && !Array.isArray(evt) && 'id' in evt && !('method' in evt)) {
                pendingIds.delete((evt as RpcObject).id ?? null)
              }
              writeJson(evt)
            } catch {
              writeErr('sharpapi-mcp bridge ignored non-JSON SSE frame from upstream')
            }
          })
          if (truncated) {
            emitRpcError(-32000, `Upstream MCP SSE response exceeded ${MAX_RESPONSE_BODY_BYTES} bytes`)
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
      if (!bodyText.trim()) return

      try {
        const rpcResp = JSON.parse(bodyText)
        captureNegotiatedVersion(rpcResp, reqMethod)
        pendingIds.clear()
        writeJson(rpcResp)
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
      handleLine(next)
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
    queue.push(trimmed)
    pump()
  })
  rl.on('close', () => {
    closed = true
    maybeFinish()
  })

  return done
}
