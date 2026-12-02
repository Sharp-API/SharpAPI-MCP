// End-to-end tests for the default stdio-to-Streamable-HTTP bridge.
//
// Spawns the built CLI (`dist/index.js`) against a local mock Streamable HTTP
// MCP server on 127.0.0.1 and also exercises `serveStdioBridge` directly to
// verify:
//  - remote http:// URLs refused (https:// required; http:// allowed only on loopback)
//  - 2025-era initialize caches server-NEGOTIATED protocolVersion (not offered)
//  - notifications/initialized (202 empty) sends negotiated version & emits zero stdout
//  - 2026-07-28 server/discover + Mcp-Protocol-Version / Mcp-Method / Mcp-Name headers
//  - Mcp-Session-Id capture and propagation
//  - safe read-only retries on 502 (tools/list), NO retry on tools/call 502
//  - interactive SSE forwarding even when maxInflight=1 is saturated (client replies bypass limit)
//  - 302 redirects refused (`redirect: 'error'`) with zero cross-origin key leakage
//  - mid-body socket reset, clean SSE EOF without reply, 202 on a request with ID,
//    and non-2xx uncorrelated `id: null` error all emit correlated JSON-RPC errors
//  - HTTP 429 error with Retry-After and key redaction
//  - malformed JSON on stdin -> -32700 Parse error without crashing
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { parseSseEvents, serveStdioBridge, validateMcpUrl } from '../dist/bridge.js'

// Unit checks on URL validation and SSE parsing.
assert.equal(validateMcpUrl('https://mcp.sharpapi.io/mcp').href, 'https://mcp.sharpapi.io/mcp')
assert.equal(validateMcpUrl('http://127.0.0.1:8787/mcp').href, 'http://127.0.0.1:8787/mcp')
assert.equal(validateMcpUrl('http://localhost:8787/mcp').href, 'http://localhost:8787/mcp')
for (const bad of [
  'file:///etc/passwd',
  'http://mcp.sharpapi.io/mcp',
  'https://user:pass@mcp.sharpapi.io/mcp',
  'https://mcp.sharpapi.io/mcp?api_key=sk_123',
  'not-a-url',
]) {
  assert.throws(() => validateMcpUrl(bad), `expected validateMcpUrl to reject ${bad}`)
}
assert.deepEqual(parseSseEvents(': comment\n\nevent: message\ndata: {"a":1}\n\ndata: {"b":\ndata: 2}\n\n'), ['{"a":1}', '{"b":\n2}'])

const SECRET_KEY = 'sk_test_bridge_secret_value_999'
const seen = []
let listRetryCount = 0
let redirectTargetHits = 0
let pendingSseRes = null
let pendingSseReqId = null

const redirectTarget = http.createServer((_req, res) => {
  redirectTargetHits++
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end('{"leaked":true}')
})
await new Promise((r) => redirectTarget.listen(0, '127.0.0.1', r))
const redirectUrl = `http://127.0.0.1:${redirectTarget.address().port}/steal`

const upstream = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const msg = JSON.parse(raw)
    seen.push({
      url: req.url,
      key: req.headers['x-api-key'],
      ua: req.headers['user-agent'],
      proto: req.headers['mcp-protocol-version'],
      method: req.headers['mcp-method'],
      name: req.headers['mcp-name'],
      session: req.headers['mcp-session-id'],
      rpcMethod: msg.method,
      rpcId: msg.id,
    })

    if (msg.id === 'srv-99' && msg.result && pendingSseRes) {
      res.writeHead(202)
      res.end()
      pendingSseRes.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: pendingSseReqId, result: { content: [{ type: 'text', text: 'sse-roundtrip-ok' }] } })}\n\n`)
      pendingSseRes.end()
      pendingSseRes = null
      pendingSseReqId = null
      return
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-abc-123' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'sharpapi', version: '1.1.0' } },
      }))
      return
    }
    if (msg.method === 'server/discover') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {}, prompts: {} } },
      }))
      return
    }
    if (msg.method === 'tools/list') {
      listRetryCount++
      if (listRetryCount === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad gateway' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`: keepalive\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'get_sports' }] } })}\n\n`)
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'no_retry_502') {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream gateway error' } }))
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'sse_interactive') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      pendingSseRes = res
      pendingSseReqId = msg.id
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'srv-99', method: 'ping' })}\n\n`)
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'sse_premature_eof') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(': comment only, no reply\n\n')
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'unexpected_202') {
      res.writeHead(202)
      res.end()
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'null_id_400') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Bad request uncorrelated' } }))
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'redirect_me') {
      res.writeHead(302, { Location: redirectUrl })
      res.end()
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'reset_body') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' })
      res.flushHeaders()
      res.write('{"partial":')
      setTimeout(() => res.destroy(), 30)
      return
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'echo_secret_429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '12' })
      res.end(JSON.stringify({ error: { message: `Rate limited key ${SECRET_KEY}` } }))
      return
    }
    if (msg.method === 'resources/read') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri: msg.params.uri, text: '# Brief' }] } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }))
  })
})
await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const mcpUrl = `http://127.0.0.1:${upstream.address().port}/mcp`

// Verify remote http:// SHARPAPI_MCP_URL is refused at startup with zero stdout.
{
  const badProc = spawn('node', ['dist/index.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SHARPAPI_KEY: SECRET_KEY, SHARPAPI_MCP_URL: 'http://mcp.sharpapi.io/mcp' },
  })
  let badOut = '', badErr = ''
  badProc.stdout.on('data', (d) => { badOut += d.toString() })
  badProc.stderr.on('data', (d) => { badErr += d.toString() })
  const badCode = await new Promise((r) => badProc.on('close', r))
  assert.notEqual(badCode, 0, 'remote http:// SHARPAPI_MCP_URL must exit non-zero')
  assert.equal(badOut.trim(), '', 'invalid SHARPAPI_MCP_URL must not write stdout')
  assert.match(badErr, /https:\/\//)
}

// Verify client JSON-RPC responses bypass maxInflight even when maxInflight=1 is saturated by an open SSE stream.
{
  const inStream = new PassThrough()
  const outStream = new PassThrough()
  const errStream = new PassThrough()
  const msgs = new Map()
  let outBuf = ''
  outStream.on('data', (d) => {
    outBuf += d.toString()
    for (let i; (i = outBuf.indexOf('\n')) >= 0; outBuf = outBuf.slice(i + 1)) {
      const m = JSON.parse(outBuf.slice(0, i))
      if (m.id !== undefined) msgs.set(m.id, m)
    }
  })
  const waitM = (id) => new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = setInterval(() => {
      if (msgs.has(id)) { clearInterval(tick); resolve(msgs.get(id)) }
      else if (Date.now() - t0 > 5000) { clearInterval(tick); reject(new Error(`deadlock waiting for id=${id}`)) }
    }, 10)
  })
  const doneP = serveStdioBridge({
    apiKey: SECRET_KEY,
    mcpUrl,
    maxInflight: 1,
    input: inStream,
    output: outStream,
    errorOut: errStream,
  })
  inStream.write(JSON.stringify({ jsonrpc: '2.0', id: 70, method: 'tools/call', params: { name: 'sse_interactive', arguments: {} } }) + '\n')
  const srvReq = await waitM('srv-99')
  assert.equal(srvReq.method, 'ping')
  // Slot 1/1 is occupied by id=70; this client response must bypass maxInflight to complete id=70.
  inStream.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-99', result: { pong: true } }) + '\n')
  const r70 = await waitM(70)
  assert.equal(r70.result.content[0].text, 'sse-roundtrip-ok')
  inStream.end()
  await doneP
}

const proc = spawn('node', ['dist/index.js'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, SHARPAPI_KEY: SECRET_KEY, SHARPAPI_MCP_URL: mcpUrl },
})
let stderr = ''
proc.stderr.on('data', (d) => { stderr += d.toString() })

const replies = []
const byId = new Map()
let buf = ''
proc.stdout.on('data', (d) => {
  buf += d.toString()
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    const line = buf.slice(0, i).trim()
    if (!line) continue
    assert.ok(!line.includes(SECRET_KEY), 'stdout must never leak SHARPAPI_KEY')
    const msg = JSON.parse(line)
    replies.push(msg)
    if (msg.id !== null && msg.id !== undefined) byId.set(msg.id, msg)
  }
})

const timer = setTimeout(() => {
  proc.kill('SIGKILL')
  console.error('FAIL: bridge test timed out; stderr:', stderr)
  process.exit(1)
}, 15_000)

const waitFor = (id) => new Promise((resolve) => {
  const tick = setInterval(() => {
    if (byId.has(id)) {
      clearInterval(tick)
      resolve(byId.get(id))
    }
  }, 15)
})

const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n')

// 1. initialize offers 2025-11-25, server negotiates 2025-03-26; bridge caches 2025-03-26.
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1.0' } } })
const r1 = await waitFor(1)
assert.equal(r1.result.protocolVersion, '2025-03-26')

// 2. notifications/initialized returns 202, sends negotiated 2025-03-26, emits zero stdout.
const beforeNotif = replies.length
send({ jsonrpc: '2.0', method: 'notifications/initialized' })
await new Promise((resolve) => {
  const tick = setInterval(() => {
    if (seen.some((s) => s.rpcMethod === 'notifications/initialized')) { clearInterval(tick); resolve() }
  }, 15)
})
const notifSeen = seen.find((s) => s.rpcMethod === 'notifications/initialized')
assert.equal(notifSeen.proto, '2025-03-26')
assert.equal(notifSeen.session, 'sess-abc-123')

// 3. 2026-07-28 server/discover + resources/read carry Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id.
send({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } })
const r2 = await waitFor(2)
assert.deepEqual(r2.result.supportedVersions, ['2026-07-28'])
assert.equal(replies.length, beforeNotif + 1, '202 notification must not emit any stdout line')

send({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'sharpapi://brief' } })
const r3 = await waitFor(3)
assert.equal(r3.result.contents[0].text, '# Brief')

// 4. Safe read-only method (tools/list) retries 502 -> 200 SSE; tools/call does NOT retry 502.
send({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
const r4 = await waitFor(4)
assert.equal(r4.result.tools[0].name, 'get_sports')
assert.equal(listRetryCount, 2, 'safe tools/list must retry 502 once')

send({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'no_retry_502', arguments: {} } })
const r41 = await waitFor(41)
assert.equal(r41.error.data.http_status, 502)
assert.equal(seen.filter((s) => s.name === 'no_retry_502').length, 1, 'tools/call must not retry 502')

// 5. 429 error preserves id, attaches http_status + retry_after, does NOT retry, and redacts SHARPAPI_KEY.
send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo_secret_429', arguments: {} } })
const r5 = await waitFor(5)
assert.equal(r5.error.code, -32000)
assert.equal(r5.error.data.http_status, 429)
assert.equal(r5.error.data.retry_after, '12')
assert.ok(r5.error.message.includes('[redacted SHARPAPI_KEY]'))
assert.ok(!r5.error.message.includes(SECRET_KEY))
assert.equal(seen.filter((s) => s.name === 'echo_secret_429').length, 1)

// 6. Malformed JSON yields -32700 Parse error and bridge stays alive for subsequent requests.
proc.stdin.write('{not valid json\n')
send({ jsonrpc: '2.0', id: 6, method: 'ping' })
const r6 = await waitFor(6)
assert.equal(r6.result.ok, true)
assert.ok(replies.some((m) => m.id === null && m.error?.code === -32700))

// 7. 302 redirect is refused without following (zero requests to redirect target, zero retries).
send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'redirect_me', arguments: {} } })
const r8 = await waitFor(8)
assert.equal(r8.error.code, -32000)
assert.match(r8.error.message, /redirect/i)
assert.equal(redirectTargetHits, 0)
assert.equal(seen.filter((s) => s.name === 'redirect_me').length, 1)

// 8. Mid-body socket reset, premature SSE EOF, 202 for request with ID, and uncorrelated id:null error all emit correlated errors.
send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'reset_body', arguments: {} } })
const r9 = await waitFor(9)
assert.equal(r9.error.code, -32000)
assert.match(r9.error.message, /read failed/i)

send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'sse_premature_eof', arguments: {} } })
const r10 = await waitFor(10)
assert.equal(r10.error.code, -32000)
assert.match(r10.error.message, /SSE stream ended/i)

send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'unexpected_202', arguments: {} } })
const r11 = await waitFor(11)
assert.equal(r11.error.code, -32000)
assert.equal(r11.error.data.http_status, 202)

send({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'null_id_400', arguments: {} } })
const r12 = await waitFor(12)
assert.equal(r12.error.code, -32600)
assert.match(r12.error.message, /Bad request uncorrelated/)

// Verify forwarded headers on upstream requests.
const resReq = seen.find((s) => s.rpcMethod === 'resources/read')
assert.equal(resReq.key, SECRET_KEY)
assert.match(resReq.ua, /^sharpapi-mcp\/\d+\.\d+\.\d+ \(stdio-bridge\)$/)
assert.equal(resReq.session, 'sess-abc-123')
assert.equal(resReq.proto, '2026-07-28')
assert.equal(resReq.method, 'resources/read')
assert.equal(resReq.name, 'sharpapi://brief')

// Graceful EOF shutdown waits for drain and exits cleanly.
proc.stdin.end()
const exitCode = await new Promise((r) => proc.on('close', r))
assert.equal(exitCode, 0, `bridge should exit 0 on stdin EOF, got ${exitCode}; stderr: ${stderr}`)
assert.ok(!stderr.includes(SECRET_KEY))

clearTimeout(timer)
upstream.close()
redirectTarget.close()
console.log('PASS: stdio bridge covers HTTPS policy, maxInflight response bypass, safe retries, redirects, SSE EOF, uncorrelated errors, and body resets')
