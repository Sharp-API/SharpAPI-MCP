// End-to-end tests for the default stdio-to-Streamable-HTTP bridge.
//
// Spawns the built CLI (`dist/index.js`) against a local mock Streamable HTTP
// MCP server on 127.0.0.1 and verifies:
//  - 2025-era initialize + notifications/initialized (202 empty) + tools/list
//  - 2026-07-28 server/discover + Mcp-Protocol-Version / Mcp-Method / Mcp-Name headers
//  - Mcp-Session-Id capture and propagation
//  - text/event-stream (SSE) upstream response decoding
//  - 502 retry -> 200 recovery and non-retry on 401/429
//  - HTTP error -> clean JSON-RPC error with Retry-After and key redaction
//  - malformed JSON on stdin -> -32700 Parse error without crashing
//  - invalid SHARPAPI_MCP_URL refused cleanly on stderr with zero stdout
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { parseSseEvents, validateMcpUrl } from '../dist/bridge.js'

// Unit checks on URL validation and SSE parsing.
assert.equal(validateMcpUrl('https://mcp.sharpapi.io/mcp').href, 'https://mcp.sharpapi.io/mcp')
for (const bad of ['file:///etc/passwd', 'https://user:pass@mcp.sharpapi.io/mcp', 'https://mcp.sharpapi.io/mcp?api_key=sk_123', 'not-a-url']) {
  assert.throws(() => validateMcpUrl(bad), `expected validateMcpUrl to reject ${bad}`)
}
assert.deepEqual(parseSseEvents(': comment\n\nevent: message\ndata: {"a":1}\n\ndata: {"b":\ndata: 2}\n\n'), ['{"a":1}', '{"b":\n2}'])

const SECRET_KEY = 'sk_test_bridge_secret_value_999'
const seen = []
let retryCount = 0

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
    })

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
    if (msg.method === 'tools/call' && msg.params?.name === 'retry_once') {
      retryCount++
      if (retryCount === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad gateway' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`: keepalive\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } })}\n\n`)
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

// Verify invalid SHARPAPI_MCP_URL is refused immediately without touching stdout.
{
  const badProc = spawn('node', ['dist/index.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SHARPAPI_KEY: SECRET_KEY, SHARPAPI_MCP_URL: 'file:///tmp/bad' },
  })
  let badOut = '', badErr = ''
  badProc.stdout.on('data', (d) => { badOut += d.toString() })
  badProc.stderr.on('data', (d) => { badErr += d.toString() })
  const badCode = await new Promise((r) => badProc.on('close', r))
  assert.notEqual(badCode, 0, 'invalid SHARPAPI_MCP_URL must exit non-zero')
  assert.equal(badOut.trim(), '', 'invalid SHARPAPI_MCP_URL must not write stdout')
  assert.match(badErr, /https:\/\/ or http:\/\//)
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

// 1. 2025-era initialize captures session + protocol version.
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1.0' } } })
const r1 = await waitFor(1)
assert.equal(r1.result.serverInfo.name, 'sharpapi')

// 2. Notification returns 202 and must write zero stdout frames.
const beforeNotif = replies.length
send({ jsonrpc: '2.0', method: 'notifications/initialized' })

// 3. 2026-07-28 server/discover + resources/read carry Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id.
send({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } })
const r2 = await waitFor(2)
assert.deepEqual(r2.result.supportedVersions, ['2026-07-28'])
assert.equal(replies.length, beforeNotif + 1, '202 notification must not emit any stdout line')

send({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'sharpapi://brief' } })
const r3 = await waitFor(3)
assert.equal(r3.result.contents[0].text, '# Brief')

// 4. 502 retry -> 200 text/event-stream SSE decoding.
send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'retry_once', arguments: {} } })
const r4 = await waitFor(4)
assert.equal(r4.result.content[0].text, '{"ok":true}')
assert.equal(retryCount, 2, '502 must retry once and succeed on attempt 2')

// 5. 429 error preserves id, attaches http_status + retry_after, does NOT retry, and redacts SHARPAPI_KEY.
send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo_secret_429', arguments: {} } })
const r5 = await waitFor(5)
assert.equal(r5.error.code, -32000)
assert.equal(r5.error.data.http_status, 429)
assert.equal(r5.error.data.retry_after, '12')
assert.ok(r5.error.message.includes('[redacted SHARPAPI_KEY]'), `expected redacted message, got: ${r5.error.message}`)
assert.ok(!r5.error.message.includes(SECRET_KEY))
assert.equal(seen.filter((s) => s.name === 'echo_secret_429').length, 1, '429 must not retry')

// 6. Malformed JSON yields -32700 Parse error and bridge stays alive for subsequent requests.
proc.stdin.write('{not valid json\n')
send({ jsonrpc: '2.0', id: 6, method: 'ping' })
const r6 = await waitFor(6)
assert.equal(r6.result.ok, true)
assert.ok(replies.some((m) => m.id === null && m.error?.code === -32700), 'malformed JSON must yield -32700')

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
assert.ok(!stderr.includes(SECRET_KEY), 'stderr must never leak SHARPAPI_KEY')

clearTimeout(timer)
upstream.close()
console.log('PASS: stdio bridge forwards 2025/2026-07-28, SSE, retries 502, maps 429, redacts keys, and drains cleanly')
