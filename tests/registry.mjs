// server.json is the entry the MCP Registry publishes. The registry accepts it
// only when its name equals package.json's mcpName and its package version is
// one that exists on npm, so the two files must not drift apart.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'))
const pkg = read('package.json')
const server = read('server.json')

assert.ok(pkg.mcpName, 'package.json has no mcpName')
assert.equal(server.name, pkg.mcpName, 'server.json name and package.json mcpName differ')
assert.equal(server.version, pkg.version, 'server.json version and package.json version differ')
assert.ok(server.description.length <= 100, 'the registry limits description to 100 characters')

assert.equal(server.packages.length, 1, 'server.json should list exactly one package')
const [npm] = server.packages
assert.equal(npm.registryType, 'npm')
assert.equal(npm.identifier, pkg.name, 'server.json package identifier and package.json name differ')
assert.equal(npm.version, pkg.version, 'server.json package version and package.json version differ')
assert.deepEqual(
  npm.environmentVariables.map((v) => v.name),
  ['SHARPAPI_KEY'],
  'the package reads its key from SHARPAPI_KEY and nothing else',
)

const ALLOWED_ICON_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml', 'image/webp'])
const ALLOWED_ICON_THEME = new Set(['light', 'dark'])
const RAW_REPO_PREFIX = 'https://raw.githubusercontent.com/Sharp-API/SharpAPI-MCP/main/'
assert.ok(Array.isArray(server.icons) && server.icons.length > 0, 'server.json must declare at least one icon')
for (const icon of server.icons) {
  assert.ok(typeof icon.src === 'string' && icon.src.startsWith('https://'), `icon src must be https: ${icon.src}`)
  assert.ok(ALLOWED_ICON_MIME.has(icon.mimeType), `unsupported icon mimeType: ${icon.mimeType}`)
  assert.ok(Array.isArray(icon.sizes) && icon.sizes.length > 0, `icon sizes missing for ${icon.src}`)
  for (const s of icon.sizes) {
    assert.match(s, /^(\d+x\d+|any)$/, `invalid icon size: ${s}`)
  }
  if (icon.theme !== undefined) {
    assert.ok(ALLOWED_ICON_THEME.has(icon.theme), `unsupported icon theme: ${icon.theme}`)
  }
  if (icon.src.startsWith(RAW_REPO_PREFIX)) {
    const rel = icon.src.slice(RAW_REPO_PREFIX.length)
    const fileUrl = new URL(`../${rel}`, import.meta.url)
    assert.ok(existsSync(fileUrl), `repo icon missing on disk: ${rel}`)
    const content = readFileSync(fileUrl, 'utf8')
    if (icon.mimeType === 'image/svg+xml') {
      assert.ok(content.includes('<svg'), `repo SVG icon malformed: ${rel}`)
    }
  }
}

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
const assetRefs = [...readme.matchAll(/\.\/(assets\/[a-zA-Z0-9._-]+)/g)].map((m) => m[1])
assert.ok(assetRefs.length >= 6, 'README.md should reference ./assets/ icon and badges')
for (const rel of assetRefs) {
  const fileUrl = new URL(`../${rel}`, import.meta.url)
  assert.ok(existsSync(fileUrl), `README asset missing on disk: ${rel}`)
}

console.log('PASS: server.json agrees with package.json on name, package, version and icons')
