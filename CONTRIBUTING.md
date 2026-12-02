# Contributing to SharpAPI MCP Server

Thanks for your interest in improving `@sharp-api/mcp-server`.

## Local development

Requires Node.js 20 or later:

```bash
npm ci
npm run typecheck
npm run build
npm test
```

All tests run locally against mock HTTP servers with dummy keys — no live SharpAPI key is required.

## Pull requests

- Keep changes focused and include tests for new tools, arguments, or guards.
- If you add, rename, or remove a tool, update `README.md`, `tests/tools.mjs`, `tests/handshake.mjs`, and `tests/hosted.mjs` together (CI checks that the README table matches `tools/list`).
- Never commit or paste real API keys into code, tests, commits, or issues.
- Report security issues privately per [SECURITY.md](SECURITY.md) rather than opening a public issue.
