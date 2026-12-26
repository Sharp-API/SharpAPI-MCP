// Contract checks for README.md: valid JSON config examples, hosted OAuth
// shown before local stdio, valid one-click install badges pointing to the
// hosted endpoint, and documented HTTP env vars matching src/http.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const readme = read('README.md')
const pkg = JSON.parse(read('package.json'))
const httpSource = read('src/http.ts')

const HOSTED_URL = 'https://mcp.sharpapi.io/mcp'

// 1. Every fenced JSON block in README.md parses as strict JSON and configures SharpAPI.
const jsonBlocks = [...readme.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1])
assert.ok(jsonBlocks.length >= 3, `expected at least 3 JSON config blocks, found ${jsonBlocks.length}`)
for (const [i, raw] of jsonBlocks.entries()) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    assert.fail(`README JSON block #${i + 1} failed to parse: ${err.message}\n${raw}`)
  }
  const server = parsed.mcpServers?.SharpAPI ?? parsed.servers?.SharpAPI
  assert.ok(server, `README JSON block #${i + 1} must define mcpServers.SharpAPI or servers.SharpAPI`)
}

// 2. Hosted OAuth setup leads ## Configure ahead of local stdio SHARPAPI_KEY setup.
const configureMatch = readme.match(/^## Configure\n([\s\S]*?)(?=^## |\Z)/m)
assert.ok(configureMatch, 'README must have a ## Configure section')
const configure = configureMatch[1]
const hostedIdx = configure.indexOf(HOSTED_URL)
const stdioIdx = configure.indexOf('SHARPAPI_KEY')
assert.ok(hostedIdx !== -1, '## Configure must include hosted OAuth URL')
assert.ok(stdioIdx !== -1, '## Configure must include local stdio SHARPAPI_KEY fallback')
assert.ok(
  hostedIdx < stdioIdx,
  '## Configure must present hosted OAuth setup before local stdio SHARPAPI_KEY setup',
)

// 3. One-click install badges decode cleanly and point to the hosted MCP endpoint.
const cursorBadge = readme.match(
  /https:\/\/cursor\.com\/en\/install-mcp\?name=SharpAPI&config=([A-Za-z0-9%+/=_-]+)/,
)
assert.ok(cursorBadge, 'README must include the Cursor one-click install badge')
const cursorConfig = JSON.parse(
  Buffer.from(decodeURIComponent(cursorBadge[1]), 'base64').toString('utf8'),
)
assert.equal(cursorConfig.url, HOSTED_URL)

const vscodeBadge = readme.match(
  /https:\/\/vscode\.dev\/redirect\/mcp\/install\?name=SharpAPI&config=([^\s)]+)/,
)
assert.ok(vscodeBadge, 'README must include the VS Code one-click install badge')
const vscodeConfig = JSON.parse(decodeURIComponent(vscodeBadge[1]))
assert.equal(vscodeConfig.type, 'http')
assert.equal(vscodeConfig.url, HOSTED_URL)

// 4. Package name and CLI bin name match package.json.
assert.ok(readme.includes(`npx -y ${pkg.name}`), `README must reference npx -y ${pkg.name}`)
for (const binName of Object.keys(pkg.bin ?? {})) {
  assert.ok(readme.includes(binName), `README must reference bin "${binName}"`)
}

// 5. Documented HTTP relay env vars in README match src/http.ts.
const httpSectionMatch = readme.match(/^## Run as a remote \(HTTP\) server\n([\s\S]*?)(?=^## |\Z)/m)
assert.ok(httpSectionMatch, 'README must document running as a remote HTTP server')
const documentedVars = [...httpSectionMatch[1].matchAll(/`((?:SHARPAPI|MCP)_[A-Z_]+)`/g)].map(
  (m) => m[1],
)
assert.ok(documentedVars.length >= 5, 'expected documented HTTP env vars in README')
for (const envVar of new Set(documentedVars)) {
  assert.ok(
    httpSource.includes(envVar),
    `README documents env var ${envVar}, which is not referenced in src/http.ts`,
  )
}

console.log(
  `readme: ${jsonBlocks.length} JSON config blocks, 2 install badges, hosted-first order, and ${new Set(documentedVars).size} HTTP env vars verified`,
)
