#!/usr/bin/env node
/**
 * MCP server for SharpAPI, over stdio: the `sharpapi-mcp` bin a user installs
 * and runs locally.
 *
 * By default this bin runs a thin stdio-to-Streamable-HTTP bridge to the hosted
 * SharpAPI MCP endpoint (`https://mcp.sharpapi.io/mcp`), so local stdio clients
 * immediately receive every tool, resource, prompt, and protocol update without
 * waiting on package releases.
 *
 * Set `SHARPAPI_MCP_URL` to point the bridge at a custom MCP endpoint.
 * Set `SHARPAPI_MCP_MODE=local` (or set `SHARPAPI_BASE_URL` without
 * `SHARPAPI_MCP_URL`) to run the in-process REST tool factory instead.
 *
 * Auth is `SHARPAPI_KEY` from the environment.
 */
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { validateBaseUrl } from './api.js'
import { DEFAULT_MCP_URL, serveStdioBridge, validateMcpUrl } from './bridge.js'
import { createSharpApiServer } from './tools.js'

const apiKey = process.env.SHARPAPI_KEY

// Reject a key containing control characters before it is ever used as a header
// value. Node's own `Headers.append` throws on such a value, and its error
// message QUOTES the value back — which then travels into a tool result and so
// into the conversation transcript. A key pasted with a trailing newline and
// more text after it is enough to trigger this.
// (The hosted relay applies a stricter printable-ASCII check: src/hosted.ts.)
if (apiKey && /[\u0000-\u001f\u007f]/.test(apiKey)) {
  console.error(
    'SHARPAPI_KEY contains a control character (newline, tab or similar). Re-copy the key with no surrounding whitespace or trailing text.',
  )
  process.exit(1)
}

if (!apiKey) {
  // stderr, not stdout: stdout is the MCP transport and any stray byte there
  // corrupts the protocol stream.
  console.error(
    'SHARPAPI_KEY is not set. Get a free key at https://sharpapi.io (the free tier serves DraftKings and FanDuel at 12 requests/min).',
  )
  process.exit(1)
}

const mode = (process.env.SHARPAPI_MCP_MODE || '').trim().toLowerCase()
const baseUrl = process.env.SHARPAPI_BASE_URL || undefined
const useLocal = mode === 'local' || (mode !== 'bridge' && Boolean(baseUrl) && !process.env.SHARPAPI_MCP_URL)

if (useLocal) {
  if (baseUrl !== undefined) {
    try {
      validateBaseUrl(baseUrl)
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  }
  // Local REST-backed factory (used when SHARPAPI_MCP_MODE=local or SHARPAPI_BASE_URL is set).
  serveStdio(() =>
    createSharpApiServer({ apiKey, mode: 'stdio', baseUrl }),
  )
} else {
  const mcpUrl = process.env.SHARPAPI_MCP_URL || DEFAULT_MCP_URL
  try {
    validateMcpUrl(mcpUrl)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  void serveStdioBridge({ apiKey, mcpUrl })
}
