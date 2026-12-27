// Contract checks for the portable multi-agent plugin bundle (Codex CLI,
// Claude Code, and Cursor) in .agents/, .claude-plugin/, .cursor-plugin/, and plugin/.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const readText = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))

const pkg = readJson('package.json')
const HOSTED_URL = 'https://mcp.sharpapi.io/mcp'
const PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const NAME_RE = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/

// 1. Portable Agent Plugins v1.0.0 root manifest: plugin/plugin.json
const pluginManifest = readJson('plugin/plugin.json')
assert.equal(pluginManifest.$schema, PLUGIN_SCHEMA)
assert.match(pluginManifest.name, NAME_RE)
assert.equal(pluginManifest.name, 'sharpapi')
assert.equal(pluginManifest.version, pkg.version, 'plugin/plugin.json version must match package.json')

const allowedPluginKeys = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
])
for (const key of Object.keys(pluginManifest)) {
  assert.ok(allowedPluginKeys.has(key), `unexpected top-level key in plugin/plugin.json: ${key}`)
}
const allowedAuthorKeys = new Set(['name', 'email', 'url'])
for (const key of Object.keys(pluginManifest.author ?? {})) {
  assert.ok(allowedAuthorKeys.has(key), `unexpected author key in plugin/plugin.json: ${key}`)
}

const openaiExt = pluginManifest.extensions?.['com.openai']
assert.ok(openaiExt?.interface, 'plugin/plugin.json must define extensions["com.openai"].interface')
for (const assetField of ['composerIcon', 'logo']) {
  const relAsset = openaiExt.interface[assetField]
  assert.ok(typeof relAsset === 'string' && relAsset.startsWith('./'), `${assetField} must be ./-relative`)
  const resolvedAsset = resolve(ROOT, 'plugin', relAsset)
  assert.ok(resolvedAsset.startsWith(join(ROOT, 'plugin')), `${assetField} must stay inside plugin/`)
  assert.ok(existsSync(resolvedAsset), `missing plugin asset ${relAsset}`)
}

// 2. Portable Agent Plugins v1.0.0 MCP config: plugin/mcp.json
const pluginMcp = readJson('plugin/mcp.json')
assert.equal(pluginMcp.$schema, MCP_SCHEMA)
assert.deepEqual(Object.keys(pluginMcp).sort(), ['$schema', 'mcpServers'])
const portableServer = pluginMcp.mcpServers?.sharpapi
assert.ok(portableServer, 'plugin/mcp.json must define mcpServers.sharpapi')
assert.equal(portableServer.type, 'streamable-http')
assert.equal(portableServer.url, HOSTED_URL)
const allowedHttpKeys = new Set(['type', 'url', 'headers'])
for (const key of Object.keys(portableServer)) {
  assert.ok(allowedHttpKeys.has(key), `unexpected server key in plugin/mcp.json: ${key}`)
}

// 3. Codex CLI / ChatGPT desktop repo marketplace: .agents/plugins/marketplace.json
const codexMarketplace = readJson('.agents/plugins/marketplace.json')
assert.equal(codexMarketplace.name, 'sharpapi')
assert.ok(codexMarketplace.interface?.displayName, 'Codex marketplace must declare interface.displayName')
assert.ok(Array.isArray(codexMarketplace.plugins) && codexMarketplace.plugins.length === 1)
const codexEntry = codexMarketplace.plugins[0]
assert.equal(codexEntry.name, pluginManifest.name)
assert.equal(codexEntry.source?.source, 'local')
assert.equal(codexEntry.source?.path, './plugin')
assert.ok(existsSync(resolve(ROOT, codexEntry.source.path, 'plugin.json')))
assert.equal(codexEntry.policy?.installation, 'AVAILABLE')
assert.equal(codexEntry.policy?.authentication, 'ON_INSTALL')
assert.ok(typeof codexEntry.category === 'string' && codexEntry.category.length > 0)

// 4. Claude Code marketplace + plugin overlay
const claudeMarketplace = readJson('.claude-plugin/marketplace.json')
assert.equal(claudeMarketplace.name, 'sharpapi')
assert.ok(Array.isArray(claudeMarketplace.plugins) && claudeMarketplace.plugins.length === 1)
assert.equal(claudeMarketplace.plugins[0].name, 'sharpapi')
assert.equal(claudeMarketplace.plugins[0].source, './plugin')

const claudePlugin = readJson('plugin/.claude-plugin/plugin.json')
assert.equal(claudePlugin.name, 'sharpapi')
assert.equal(claudePlugin.version, pkg.version, 'plugin/.claude-plugin/plugin.json version must match package.json')
assert.ok(existsSync(resolve(ROOT, 'plugin', claudePlugin.icon)), 'Claude plugin icon missing')

const compatMcp = readJson('plugin/.mcp.json')
assert.equal(compatMcp.mcpServers?.sharpapi?.type, 'http')
assert.equal(compatMcp.mcpServers?.sharpapi?.url, HOSTED_URL)

// 5. Cursor plugin manifest
const cursorPlugin = readJson('.cursor-plugin/plugin.json')
assert.equal(cursorPlugin.name, 'sharpapi')
assert.equal(cursorPlugin.version, pkg.version, '.cursor-plugin/plugin.json version must match package.json')
assert.equal(cursorPlugin.mcpServers?.sharpapi?.url, HOSTED_URL)
assert.ok(existsSync(resolve(ROOT, cursorPlugin.logo)), 'Cursor plugin logo missing')
assert.ok(existsSync(resolve(ROOT, cursorPlugin.skills)), 'Cursor plugin skills dir missing')

// 6. Bundled skills: valid frontmatter, directory name match, existing references, no forbidden strings
const skillsRoot = join(ROOT, 'plugin', 'skills')
const skillDirs = readdirSync(skillsRoot, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort()
assert.deepEqual(skillDirs, [
  'ev-devigging-playbook',
  'line-shopping-rules',
  'sharpapi-sdk-integration',
])

const CREDENTIAL_RE = /\bsk_[a-z]+_[A-Za-z0-9]{8,}\b/

for (const dir of skillDirs) {
  const skillRel = join('plugin', 'skills', dir, 'SKILL.md')
  const body = readText(skillRel)
  const fm = body.match(/^---\n([\s\S]*?)\n---\n/)
  assert.ok(fm, `${skillRel} must start with YAML frontmatter`)
  const nameMatch = fm[1].match(/^name:\s*(.+)$/m)
  const descMatch = fm[1].match(/^description:\s*(.+)$/m)
  assert.equal(nameMatch?.[1]?.trim(), dir, `${skillRel} frontmatter name must match folder`)
  assert.ok((descMatch?.[1]?.trim().length ?? 0) >= 20, `${skillRel} frontmatter description too short`)
  assert.equal(CREDENTIAL_RE.test(body), false, `${skillRel} contains a key-like token`)

  for (const refMatch of body.matchAll(/`(references\/[a-zA-Z0-9._/-]+)`/g)) {
    const refPath = join(skillsRoot, dir, refMatch[1])
    assert.ok(existsSync(refPath), `${skillRel} references missing file ${refMatch[1]}`)
    const refBody = readFileSync(refPath, 'utf8')
    assert.equal(CREDENTIAL_RE.test(refBody), false, `${refMatch[1]} contains a key-like token`)
  }
}

// 7. Every plugin manifest stays free of embedded API keys
for (const rel of [
  '.agents/plugins/marketplace.json',
  '.claude-plugin/marketplace.json',
  '.cursor-plugin/plugin.json',
  'plugin/plugin.json',
  'plugin/mcp.json',
  'plugin/.claude-plugin/plugin.json',
  'plugin/.mcp.json',
]) {
  assert.equal(CREDENTIAL_RE.test(readText(rel)), false, `${rel} contains a key-like token`)
}

// 8. README documents Codex CLI & Claude Code plugin install commands
const readme = readText('README.md')
assert.ok(
  readme.includes('codex plugin marketplace add Sharp-API/SharpAPI-MCP'),
  'README must document codex plugin marketplace add Sharp-API/SharpAPI-MCP',
)
assert.ok(
  readme.includes('codex plugin add sharpapi@sharpapi'),
  'README must document codex plugin add sharpapi@sharpapi',
)
assert.ok(
  readme.includes('/plugin marketplace add Sharp-API/SharpAPI-MCP'),
  'README must document Claude Code plugin marketplace install',
)

console.log(
  `plugin: verified portable Agent Plugin, Codex/Claude/Cursor manifests, ${skillDirs.length} skills, and README install commands`,
)
