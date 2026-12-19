# jdec-mcp

[![CI](https://github.com/sunlifeng/jdec-local/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/sunlifeng/jdec-local/actions/workflows/ci.yml?query=branch%3Amaster)
[![License](https://img.shields.io/badge/license-MIT-blue)](#license)
[![Node](https://img.shields.io/badge/node-%3E%3D18-green)](#requirements)

**A local Java decompiler MCP server.** Open JARs and `.class` files on your own machine and decompile them with Vineflower / CFR / Procyon / Fernflower — no cloud upload, no quota. Designed to plug into AI coding assistants that speak the Model Context Protocol (Claude Code, Cursor, Codex).

## Install

```bash
npm install -g jdec-mcp
```

Or use once without installing:

```bash
npx jdec-mcp
```

## First run

On first launch the server checks for the 4 decompiler engine JARs and auto-downloads any that are missing into `~/.jdec/engines/` (~7.6 MB total). To pre-place them yourself, set `JDEC_ENGINES_DIR` to a directory that already contains the JARs (see [Engine resolution](#engine-resolution)).

A system Java 17+ runtime is required to actually run the engines (`java` on PATH, or `JDEC_JAVA_BIN` to point at a specific binary).

## Connect to your AI assistant

### Claude Code

```bash
claude mcp add jdec -- jdec-mcp
```

### Cursor / Codex / other MCP clients

Add to your MCP config (e.g. `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "jdec": {
      "command": "jdec-mcp"
    }
  }
}
```

### Verify

Ask your assistant something like:

> Open `~/.m2/repository/com/example/acme/2.4/acme-2.4.jar`, find the class that throws `IllegalStateException('invalid signature')`, and decompile the method that throws it.

The assistant will call `open_jar` → `search_strings` → `decompile` — all locally, no upload.

## Tools (15)

| Tool | What it does |
|---|---|
| `open_jar` | Open a local JAR / WAR / EAR / ZIP / `.class` by path |
| `list_classes` | List classes with filter + Spring-Boot scope (app/all/loader) + pagination |
| `class_info` | Members, modifiers, super, interfaces, version |
| `search_strings` | Cross-JAR string search, tagged with location + base64 |
| `get_bytecode` | Disassemble JVM instructions for a method or whole class |
| `decompile` | Decompile a class or single method; auto fallback across 4 engines |
| `decompile_sources` | Batch decompile (app-only by default for Spring Boot fat JARs) |
| `find_references` | Reverse-lookup reference sites (bytecode + attribute scan) |
| `external_refs` | Dependency map (JDK vs thirdparty) |
| `list_static_initializers` | Security scan of `<clinit>` (Runtime.exec / loadLibrary flags) |
| `reachability` | Call-graph BFS + dead-code + cycle detection |
| `get_usage` | Engine status + open sessions |
| `search_symbols` | Symbol search (classes / methods / fields) |
| `list_strings` | Paginated string dump with type tags |
| `close_jar` | Close session + free cache |

## Engine resolution

```
1. JDEC_ENGINES_DIR env var     (explicit override)
2. ~/.jdec/engines/              (user cache — created on first download)
3. <repo>/engines/               (dev fallback when running from a git checkout)
```

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `JDEC_ENGINES_DIR` | (auto-resolved) | Where the 4 decompiler JARs live |
| `JDEC_JAVA_BIN` | `java` | Absolute path to the `java` binary used to spawn engines |
| `JDEC_WEB_PORT` | `8787` | (Web UI only — not used by the MCP server) |

## Requirements

- **Node.js 18+**
- **Java 17+** on PATH (or via `JDEC_JAVA_BIN`)

## License

MIT — see [LICENSE](https://github.com/sunlifeng/jdec-local/blob/master/LICENSE).

Engine JARs retain their own licenses (Vineflower/CFR/Procyon/Fernflower — all Apache-2.0 or MIT). They are downloaded at runtime, not bundled in this package.

## Source

Part of the [jdec-local](https://github.com/sunlifeng/jdec-local) monorepo (workspaces: `packages/core`, `packages/mcp`, plus `src/web` and `electron/` for the Web UI / desktop app). Bug reports and PRs welcome at the main repo.
