// Unit and local-server tests for src/api.ts (`createApi` and `validateBaseUrl`):
//  - non-loopback `http://`, non-HTTP(S) schemes, embedded credentials, and
//    query-string API keys throw on `createApi` before any network request
//  - loopback `http://127.0.0.1:...`, `http://localhost:...`, `http://[::1]:...`
//    and `https://api.sharpapi.io/...` succeed
//  - `fetch` is invoked with `redirect: 'error'` and `X-API-Key`
//  - a real HTTP 302 redirect rejects without retrying and without following to
//    a second origin
//  - `dist/index.js` refuses a non-loopback `http://` SHARPAPI_BASE_URL at
//    startup with zero stdout
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { ApiError, createApi, validateBaseUrl } from '../dist/api.js'

const KEY = 'sk_test_api_redirect_sentinel_777'

// 1. Valid HTTPS and loopback HTTP base URLs succeed.
assert.equal(validateBaseUrl('https://api.sharpapi.io').href, 'https://api.sharpapi.io/')
assert.equal(validateBaseUrl('https://api.sharpapi.io/v1').href, 'https://api.sharpapi.io/v1')
assert.equal(validateBaseUrl('http://127.0.0.1:8787').href, 'http://127.0.0.1:8787/')
assert.equal(validateBaseUrl('http://localhost:8787').href, 'http://localhost:8787/')
assert.equal(validateBaseUrl('http://[::1]:8787').href, 'http://[::1]:8787/')

// 2. Non-loopback http://, non-HTTP(S), credentials, and URL keys throw on createApi
//    without echoing any secret accidentally pasted into baseUrl.
for (const bad of [
  'http://api.sharpapi.io',
  'http://remote.example:8080/api',
  'file:///etc/passwd',
  'ftp://api.sharpapi.io',
  `https://user:${KEY}@api.sharpapi.io`,
  `https://api.sharpapi.io?api_key=${KEY}`,
  `https://api.sharpapi.io?key=${KEY}`,
  `not-a-url-${KEY}`,
]) {
  assert.throws(
    () => createApi({ apiKey: KEY, baseUrl: bad, userAgent: 'test-ua' }),
    (err) => {
      assert.ok(err instanceof Error)
      assert.ok(!err.message.includes(KEY), `error echoed secret from baseUrl: ${err.message}`)
      return true
    },
    `expected createApi to reject baseUrl ${bad}`,
  )
}

// 3. https://api.sharpapi.io/... succeeds and invokes fetch with redirect: 'error'.
{
  const calls = []
  const get = createApi({
    apiKey: KEY,
    baseUrl: 'https://api.sharpapi.io/',
    userAgent: 'sharpapi-mcp/test',
    clientIp: '203.0.113.42',
    fetchFn: async (input, init) => {
      calls.push({ url: String(input), init })
      return new Response(JSON.stringify({ data: [{ id: 'basketball' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })

  const body = await get('/api/v1/sports', { live: true, tags: ['nba', 'ncaab'], unused: undefined })
  assert.deepEqual(body, { data: [{ id: 'basketball' }] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.sharpapi.io/api/v1/sports?live=true&tags=nba%2Cncaab')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.headers['X-API-Key'], KEY)
  assert.equal(calls[0].init.headers['X-Real-IP'], '203.0.113.42')

  // Protocol-relative or cross-origin paths cannot escape baseUrl's origin.
  await assert.rejects(() => get('//evil.example/api/v1/sports'), /outside SHARPAPI_BASE_URL origin/)
  await assert.rejects(() => get('https://evil.example/api/v1/sports'), /outside SHARPAPI_BASE_URL origin/)
  assert.equal(calls.length, 1, 'cross-origin path must be refused before fetch')
}

// 4. Real HTTP 302 redirect on loopback http://127.0.0.1:... rejects immediately
//    without following to a second origin and without retrying.
{
  let primaryHits = 0
  let secondOriginHits = 0
  const leakedHeaders = []

  const secondOrigin = http.createServer((req, res) => {
    secondOriginHits++
    leakedHeaders.push(req.headers)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"stolen":true}')
  })
  await new Promise((r) => secondOrigin.listen(0, '127.0.0.1', r))
  const secondUrl = `http://127.0.0.1:${secondOrigin.address().port}/capture`

  const primary = http.createServer((req, res) => {
    primaryHits++
    if (req.url?.startsWith('/api/v1/redirect')) {
      res.writeHead(302, { Location: secondUrl })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, keyPresent: req.headers['x-api-key'] === KEY }))
  })
  await new Promise((r) => primary.listen(0, '127.0.0.1', r))

  const get = createApi({
    apiKey: KEY,
    baseUrl: `http://127.0.0.1:${primary.address().port}`,
    userAgent: 'sharpapi-mcp/test',
    attempts: 3,
  })

  // Direct 200 on loopback succeeds.
  assert.deepEqual(await get('/api/v1/sports'), { ok: true, keyPresent: true })
  assert.equal(primaryHits, 1)

  // 302 redirect rejects without following to secondOrigin and without retrying.
  await assert.rejects(
    () => get('/api/v1/redirect'),
    (err) => {
      assert.ok(err instanceof ApiError)
      assert.equal(err.code, 'redirect_refused')
      assert.match(err.message, /redirect/i)
      return true
    },
  )
  assert.equal(primaryHits, 2, '302 redirect must not be retried')
  assert.equal(secondOriginHits, 0, 'fetch must never follow a 302 redirect to a second origin')
  assert.equal(leakedHeaders.length, 0)

  primary.close()
  secondOrigin.close()
}

// 5. CLI startup refuses a non-loopback http:// SHARPAPI_BASE_URL with zero stdout.
{
  const proc = spawn('node', ['dist/index.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SHARPAPI_KEY: KEY, SHARPAPI_BASE_URL: 'http://api.sharpapi.io' },
  })
  let out = ''
  let err = ''
  proc.stdout.on('data', (d) => { out += d.toString() })
  proc.stderr.on('data', (d) => { err += d.toString() })
  const code = await new Promise((r) => proc.on('close', r))
  assert.notEqual(code, 0, 'remote http:// SHARPAPI_BASE_URL must exit non-zero')
  assert.equal(out.trim(), '', 'invalid SHARPAPI_BASE_URL must not write stdout')
  assert.match(err, /https:\/\//)
  assert.ok(!err.includes(KEY))
}

console.log('PASS: createApi enforces HTTPS/loopback baseUrl and refuses HTTP redirects without cross-origin key leakage')
