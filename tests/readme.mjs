// The README's header shows the icon, the badges and the install buttons from
// ./assets/ rather than from a third-party badge host, so a renamed or missing
// asset would render as a broken image on GitHub and npm. Every ./assets/ path
// the README names must exist in the repo, and the README must name exactly the
// six assets below: add a new one here in the same change that links it.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
const assetRefs = [...readme.matchAll(/\.\/(assets\/[a-zA-Z0-9._-]+)/g)].map((m) => m[1])
assert.deepEqual(
  [...new Set(assetRefs)].sort(),
  [
    'assets/badge-mcp-registry.svg',
    'assets/badge-mcpservers.svg',
    'assets/badge-npm.svg',
    'assets/icon.svg',
    'assets/install-cursor.svg',
    'assets/install-vscode.svg',
  ],
  'README.md must reference exactly the header icon, the three badges and the two install buttons',
)
for (const rel of assetRefs) {
  const fileUrl = new URL(`../${rel}`, import.meta.url)
  assert.ok(existsSync(fileUrl), `README asset missing on disk: ${rel}`)
}

console.log('PASS: every ./assets/ file README.md references exists')
