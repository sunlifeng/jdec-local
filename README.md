# jdec-local

[![CI](https://github.com/sunlifeng/jdec-local/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/sunlifeng/jdec-local/actions/workflows/ci.yml?query=branch%3Amaster)
[![Release](https://img.shields.io/github/v/release/sunlifeng/jdec-local?include_prereleases)](https://github.com/sunlifeng/jdec-local/releases)
[![License](https://img.shields.io/badge/license-mixed-blue)](#license)
[![Platform](https://img.shields.io/badge/platform-windows%20%7C%20linux%20%7C%20macos-lightgrey)](#requirements)
[![Java](https://img.shields.io/badge/java-17%2B-orange)](#requirements)

A **local, self-hosted** Java decompiler MCP server — open JARs and `.class` files directly on your machine.

Open local JARs and `.class` files, browse classes, search strings, disassemble bytecode, and decompile to Java source — **all on your own machine, nothing uploaded, no quota.**

## Why

jdec-local keeps the whole workflow on-device:

- **Privacy** — closed-source / vendor JARs never leave your machine.
- **No limits** — no quota, no rate limit, no size cap (memory permitting).
- **Local caches** — read `~/.m2`, `~/.gradle/caches`, `target/` directly by path.

## Status — Phase 1 + 2 + 3 (MCP server + advanced analysis + Web UI)

A complete local Java decompiler: **MCP server** (15 tools) **+ Web UI** (drag-drop, tree browser, multi-engine decompiler, bytecode viewer, string search, security scan).

### Three ways to run, one codebase

All three use the same core engine (`@jdec-local/core`) and the same decompiler fallback chain (Vineflower → CFR → Procyon → Fernflower). Pick based on how you work:

| Mode | Command | Where the UI lives | Best for |
|---|---|---|---|
| **Desktop app** | download [the v0.1.0 installer](https://github.com/sunlifeng/jdec-local/releases/tag/v0.1.0) and run the exe | Native Electron window | End users who don't want Node / a terminal |
| **Web UI (Node)** | `npm install -g jdec-web` *(once published)* — or clone & `npm run web` | `http://localhost:8787` in any browser | Server / SSH-tunnel / headless machines; users who prefer a browser tab |
| **MCP server** | `npm install -g jdec-mcp` *(once published)* — see [`jdec-mcp-v0.1.0`](https://github.com/sunlifeng/jdec-local/releases/tag/jdec-mcp-v0.1.0) | No UI — AI coding assistant calls it over stdio | Claude Code / Cursor / Codex users driving decompilation from their AI tool |

If you only have the desktop installer and want the Web UI instead: no extra download needed — the Electron app runs the same web server in-process. Run the exe with `--web` (planned; not in v0.1.0) to start the server without opening a window. For now, run from source by following [Run the Web UI](#run-the-web-ui-phase-3).

| Tool / Endpoint | What it does | MCP | Web |
|---|---|---|---|
| `open_jar` / `POST /api/open` | Open local JAR/.class by path (reports Spring Boot / nested-dep scope) | ✅ | ✅ |
| `POST /api/upload` | Upload JAR bytes (raw POST, no multipart) | n/a | ✅ |
| `list_classes` / `GET .../classes` | List classes with filter + **scope** (app/all/loader) + pagination | ✅ | ✅ |
| `class_info` / `GET .../class-info` | Members, modifiers, super, interfaces, version | ✅ | ✅ |
| `search_strings` / `GET .../search-strings` | Cross-JAR string search, tagged | ✅ | ✅ |
| `get_bytecode` / `GET .../bytecode` | Disassemble JVM instructions | ✅ | ✅ |
| `decompile` / `GET .../decompile` | Vineflower/CFR/Procyon/Fernflower + fallback + method slice | ✅ | ✅ |
| `decompile_sources` / `GET .../decompile-zip`, `.../decompile-all` | **Batch decompile** with app/all/loader scope (Spring Boot deps auto-skipped) | ✅ | ✅ |
| `find_references` / `GET .../find-references` | Reverse-lookup ref sites (bytecode + attributes) | ✅ | ✅ |
| `external_refs` / `GET .../external-refs` | Dependency map (jdk vs thirdparty) | ✅ | ✅ |
| `list_static_initializers` / `GET .../static-initializers` | **Security scan** of `<clinit>` (Runtime.exec / loadLibrary) | ✅ | ✅ |
| `reachability` / `GET .../reachability` | Call-graph BFS + dead-code + cycle detection | ✅ | ✅ |
| `get_usage` / `GET /api/usage` | Engine status + open sessions | ✅ | ✅ |
| `close_jar` / `DELETE /api/sessions/:id` | Close session + free cache | ✅ | ✅ |

### Spring Boot fat-JAR scope filtering

Importing a Spring Boot fat JAR no longer decompiles hundreds of third-party dependencies from `BOOT-INF/lib/*.jar`. Every class is classified as **app** (your code), **lib** (bundled deps), or **loader** (Spring Boot launcher), and source-export operations default to **app-only**:

- `open_jar` returns `source_scope` showing the bucket counts + a hint
- `list_classes` and `decompile_sources` accept `scope=app|all|loader` (default `app`)
- `GET .../decompile-zip` and `GET .../decompile-all` accept `?scope=app|all|loader` (default `app`)
- The Web UI shows a second menu item ("Download ALL sources incl. deps") only when bundled deps are detected

For plain JARs with bundled nested archives (not Spring Boot), classes inside those nested archives are likewise skipped under `scope=app`. Single-dependency JARs are unaffected. Pass `scope=all` anywhere to get the old "everything" behavior.

### Decompiler engines

| Engine | Version | License | Source | Notes |
|---|---|---|---|---|
| **Vineflower** | 1.12.0 | Apache-2.0 | GitHub release | Default engine; best modern Java output |
| **CFR** | 0.152 | MIT | GitHub release | Good at tricky control flow; preserves variable names |
| **Procyon** | 0.6.0 | Apache-2.0 | GitHub release / JitPack | Good for Java 8 generics & enums |
| **Fernflower** | IntelliJ 243.28141.41 | Apache-2.0 | JetBrains IntelliJ repo | IntelliJ's baseline engine |

When you call `decompile` without specifying `engine`, it defaults to Vineflower. If Vineflower fails on a class, it automatically falls back to CFR → Procyon → Fernflower. The `attempts` field in the result shows which engines were tried.

## Requirements

- **Node.js 18+** (developed on Node 26)
- **Java 17+** on `PATH` (for Vineflower; JDK 21 recommended). Check with `java -version`.

## Install

```powershell
cd D:\demoapp\jdec
npm install
npm run download-engines      # downloads vineflower-1.12.0.jar (~1.6 MB)
```

If the PowerShell script is blocked, download manually:
```powershell
Invoke-WebRequest https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar `
  -OutFile engines\vineflower-1.12.0.jar
```

## Smoke test (no MCP needed)

Compiles `test/Hello.java`, packs a tiny JAR, then exercises every core module directly:

```powershell
cd D:\demoapp\jdec
# build the test jar first (PowerShell):
javac test\Hello.java -d test\out
cd test\out ; jar cf ..\hello.jar com ; cd ..\..
npm run smoke
```

Expected: lists the class, shows method bytecode, prints decompiled Java source from Vineflower.

## Phase 2 analysis test

A richer `app.jar` (Foo + Bar + Sneaky + Hello) exercises the four advanced analysis tools:

```powershell
cd D:\demoapp\jdec
javac test\Foo.java test\Bar.java test\Sneaky.java test\Hello.java -d test\out
cd test\out ; jar cf ..\app.jar com ; cd ..\..
npm run test:phase2      # direct module calls
npm run e2e:phase2       # full MCP protocol test
```

Expected:
- `find_references` on `Bar.process` → `Foo.main @11 (invokevirtual)`
- `list_static_initializers` → `Sneaky [subprocess-launch,native-load]` flagged
- `reachability` from `Foo.main` → 7 methods, includes `Foo.<clinit>` (runs before main), 1 unreachable sibling (`Foo.<init>`)

## Run the Web UI (Phase 3)

```powershell
cd D:\demoapp\jdec
npm run web            # dev: tsx, http://127.0.0.1:8787
# or
npm run build && node dist/web/main.js   # compiled
```

Set `JDEC_WEB_PORT` and `JDEC_WEB_HOST` env vars to override defaults (8787 / 127.0.0.1).

Then in a browser:
1. **Drag-drop** a `.jar` onto the window, **or** type a local path and click *Open by path*.
2. Browse the class tree (filter on the left).
3. Switch tabs: **Decompiled** (engine dropdown + method slice) · **Bytecode** · **Info** · **References**.
4. Side-bar global tools: **String Search** (click a hit's class name to jump), **External Refs** (dependency map), **Static Inits** ⚠ (security scan with `subprocess-launch` / `native-load` flags), **Reachability** (call-graph BFS from an entry method).
5. **Tools → Download app sources (.zip)**: exports every application class as a separate `.java` at its package path, ready for `javac`. For **Spring Boot fat JARs** this automatically skips `BOOT-INF/lib/*.jar` dependencies and the boot loader — only your own code (`BOOT-INF/classes/**`) is decompiled. A second menu item, **Download ALL sources incl. deps**, appears only when bundled dependencies are detected and gives you everything (pass `?scope=all` on `/api/sessions/:id/decompile-zip` for the API equivalent).

Everything runs locally — no upload leaves the machine, no quota.

## Connect to Claude Code / Cursor / Codex

Add this server via **stdio** (simplest, runs locally):

```bash
# Claude Code CLI:
claude mcp add jdec -- "node" "D:\demoapp\jdec\packages\mcp\dist\index.js"
```

Or in Cursor / Codex MCP config (`~/.cursor/mcp.json` or similar):

```json
{
  "mcpServers": {
    "jdec": {
      "command": "node",
      "args": ["D:\\demoapp\\jdec\\packages\\mcp\\dist\\index.js"]
    }
  }
}
```

Then in your agent:

> "Open `C:\Users\me\.m2\repository\...\acme-2.4.jar`, find the class that throws `IllegalStateException('invalid signature')`, and decompile the method that throws it."

The agent will call `open_jar` → `search_strings` → `decompile` — locally, for free.

## Run from source (no build)

```powershell
npx tsx src\index.ts    # stdio MCP server, TypeScript directly
```

## Build

```powershell
npm run build           # tsc -> dist/
node packages\mcp\dist\index.js      # the published entry point
```

## Docker

A self-contained image with Node.js + Java JRE + all 4 decompiler engines, built in a single command. No local Java or Node installation needed.

### Build the image

```powershell
cd D:\demoapp\jdec
docker build -t jdec-local .
```

The multi-stage Dockerfile:
1. **Builder stage** — `npm ci`, `tsc`, downloads all 4 engine JARs (`scripts/download-engines.sh`), prunes devDependencies
2. **Runtime stage** — `node:20-slim` + `default-jre-headless` (OpenJDK 17), copies only `dist/`, `public/`, `engines/`, production `node_modules/`

Final image is ~350 MB. The builder caches well — rebuilds after source changes take seconds.

### Run the Web UI

```powershell
# Interactive — visit http://localhost:8787
docker run -p 8787:8787 jdec-local

# Or with docker compose:
docker compose up --build
```

Environment variables (override with `-e`):

| Variable | Default | Purpose |
|---|---|---|
| `JDEC_WEB_HOST` | `0.0.0.0` | Bind address (set to `0.0.0.0` so it's reachable outside the container) |
| `JDEC_WEB_PORT` | `8787` | HTTP port |
| `JDEC_ENGINES_DIR` | `/app/engines` | Path to decompiler JARs (already set in the image) |

### Run the MCP server (for Claude Code / Cursor)

The MCP server uses stdio, not HTTP. Run it with an overridden command:

```powershell
# Interactive MCP over stdio:
docker run -i --rm jdec-local node packages/mcp/dist/index.js

# Register with Claude Code:
claude mcp add jdec -- "docker" "run" "-i" "--rm" "jdec-local" "node" "packages/mcp/dist/index.js"
```

### Verify

```powershell
# Check the health endpoint:
docker run -d -p 8787:8787 --name jdec-test jdec-local
curl http://localhost:8787/api/health
# → {"ok":true}

# Check installed engines:
curl http://localhost:8787/api/usage
# → vineflower, cfr, procyon, fernflower

docker rm -f jdec-test
```

### Engine download on Linux / macOS

The `scripts/download-engines.sh` script is the bash version of `download-engines.ps1`. It works standalone on any Unix system:

```bash
chmod +x scripts/download-engines.sh
./scripts/download-engines.sh
```

## Electron desktop app (optional)

The same codebase also ships as a **native desktop app** — no browser, no terminal.
The Electron main process runs the web server **in-process** (no child process)
and opens it in a native window with a real application menu, native file dialogs,
deep links (`jdec://open?file=…`), and an **optional bundled JRE** so end users
don't need Java installed.

### Run in dev

```powershell
cd D:\demoapp\jdec
npm install                 # pulls in electron + electron-builder
npm run electron            # builds dist/ + dist-electron/ then launches Electron
```

### Two packaging strategies ("both supported")

| Build | Command | Bundles JRE? | Size | User needs |
|---|---|---|---|---|
| **Portable** | `npm run dist` | ❌ | ~180 MB | system Java 17+ |
| **Full** | `npm run dist:full` | ✅ Temurin 17 | ~230 MB | nothing |

`dist:full` runs `scripts/prepare-jre.js`, which downloads a portable Eclipse
Temurin JRE into `jre/`. If the download fails (offline/network), it leaves an
empty `jre/` and the packaged app silently falls back to the system Java at
runtime — so a "full" build never hard-fails, it just degrades to portable.

### How the Java runtime is resolved at runtime

```
1. JDEC_JAVA_BIN env var        (explicit override — launchers / Docker)
2. <resources>/jre/bin/java     (bundled JRE — full builds only)
3. JAVA_HOME/bin/java           (standard install)
4. "java" on PATH               (system-wide)
```

Tools → **Check Java runtime…** probes and reports which one is in use.

### Native menu

- **File** → Open JAR… (native dialog), Close JAR
- **Tools** → Download app source package (.zip) [Spring Boot: deps auto-skipped], Switch decompiler engine…,
  Constant pool viewer, String editor, Check Java runtime…
- **View** → Reload / DevTools / Zoom / Fullscreen
- **Help** → About, Open project folder

The renderer is the unchanged web UI; native actions call back into the existing
global functions (`onOpened`, `downloadAllSources`, `closeSession`, …) via
`webContents.executeJavaScript`. When running inside Electron, an extra
**📂 Browse…** button appears next to the path-input row and uses the native
file dialog.

## Architecture

```
jdec/
├─ src/
│  ├─ jar.ts            open JAR/ZIP (fflate), expand nested archives, DoS budgets
│  ├─ classfile.ts      wrap java-class-tools: parse, members, bytecode, strings,
│  │                    + reference extraction (CP-indexed opcodes, attribute refs)
│  ├─ sessions.ts       in-memory JAR sessions, lazy class cache
│  ├─ decompile.ts      spawn Vineflower/CFR/Procyon/Fernflower, fallback chain,
│  │                    per-engine result cache, method slicing
│  ├─ analysis.ts       find_references, external_refs, list_static_initializers,
│  │                    reachability (call-graph BFS with <clinit> inflation)
│  ├─ class-edit.ts     byte-level .class editing (constant-pool string patch,
│  │                    Modified UTF-8, JAR repack + signature removal)
│  ├─ jar.ts            open JAR/WAR/EAR/.class, magic detection, nested archives,
│  │                    multi-release JAR, Java version detection
│  ├─ mcp/
│  │  └─ server.ts      MCP tool registration (14 tools, stdio transport)
│  └─ web/
│     ├─ server.ts      node:http REST API + static serving (+/decompile-zip,
│     │                 /constant-pool, /edit-string, /search-symbols, …)
│     ├─ main.ts        web entry point (default port 8787)
│     └─ public/
│        └─ index.html  single-page UI (no framework, no build step)
├─ electron/            Electron desktop shell (reuses the web server in-process)
│  ├─ main.ts           app lifecycle, in-process server, native menu, deep links
│  ├─ preload.ts        contextBridge: native file dialog + IPC
│  ├─ menu.ts           File/Tools/View/Help application menu
│  └─ java-resolver.ts  bundled-JRE / JAVA_HOME / PATH java detection
├─ engines/             vineflower-1.12.0.jar, cfr-0.152.jar, procyon-decompiler-0.6.0.jar,
│                       fernflower.jar (all gitignored)
├─ test/                Hello/Foo/Bar/Sneaky.java + built hello.jar/app.jar
├─ scripts/
│  ├─ smoke.ts              core-module smoke test
│  ├─ test-phase2.ts        phase-2 module test (find_references etc.)
│  ├─ test-method-slice.ts  per-engine + method-slice test
│  ├─ e2e-mcp.ts            basic MCP protocol end-to-end (8 tools)
│  ├─ e2e-4engines.ts       4-engine MCP protocol end-to-end
│  ├─ e2e-phase2.ts         phase-2 tools MCP protocol end-to-end (12 tools)
│  ├─ e2e-web.ts            web HTTP API end-to-end (30 checks)
│  ├─ download-engines.js   cross-platform engine downloader (Node fetch)
│  ├─ download-engines.ps1  PowerShell: fetch all 4 decompiler JARs
│  ├─ download-engines.sh   Bash: same, for Docker / Linux / macOS
│  ├─ prepare-jre.js        download portable Temurin JRE for "full" Electron builds
│  └─ release.js            package source-only / full source zips for distribution
├─ Dockerfile              multi-stage: builder (tsc + engine download) → runtime (Node + JRE)
├─ docker-compose.yml      one-command `docker compose up --build`
├─ electron-builder.yml        portable Electron packaging (no bundled JRE)
├─ electron-builder.full.yml   full Electron packaging (bundles Temurin JRE)
└─ .dockerignore
```

**Layering** mirrors the analysis in `../java-class-tools-analysis.md`:
- `java-class-tools` (MIT) — `.class` structure parse + instruction disassembly
- `fflate` — JAR/ZIP decompression
- `Vineflower` (Apache-2.0) — the actual decompilation (the default engine; CFR/Procyon/Fernflower provide the fallback chain in Phase 2)
- `@modelcontextprotocol/sdk` — MCP stdio server

## Roadmap

- **Phase 2** ✅ — multi-engine + fallback ( Vineflower / CFR / Procyon / Fernflower ); `find_references`, `external_refs`, `list_static_initializers`, `reachability`
- **Phase 3** ✅ — local Web UI: drag-drop open, tree browser, multi-engine decompiled view, bytecode viewer, string search, security scan, reachability tracer
- **Desktop** ✅ — Electron app: native menu/dialogs/deep-links, in-process server, optional bundled Temurin JRE (portable + full builds), source-package ZIP export
- **Phase 4** — REST API documentation (OpenAPI) parity with reference online decompiler services' public v1 API; the `src/web/server.ts` already implements the same shape informally

## License

This project's own source (under `src/`, `electron/`, `scripts/`, `test/`) is released under the **MIT License** — see `LICENSE` if present, or the commit history for authorship.

Bundled third-party components retain their own licenses:

| Component | License | Used for |
|---|---|---|
| [Vineflower](https://github.com/Vineflower/vineflower) 1.12.0 | Apache-2.0 | Default decompiler engine |
| [CFR](https://github.com/leibnitz27/cfr) 0.152 | MIT | Decompiler fallback |
| [Procyon](https://github.com/mstrobel/procyon) 0.6.0 | Apache-2.0 | Decompiler fallback |
| Fernflower (IntelliJ baseline) | Apache-2.0 | Decompiler fallback |
| [fflate](https://github.com/101arrowz/fflate) | MIT | JAR/ZIP decompression |
| [java-class-tools](https://github.com/cantido/java-class-tools) | MIT | `.class` parse + bytecode disasm |
| [zod](https://github.com/colinhacks/zod) | MIT | MCP schema validation |
| [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/modelcontextprotocol) | MIT | MCP stdio server |
| [Electron](https://www.electronjs.org/) | MIT (Chromium: BSD-3 etc.) | Desktop shell |
| [Eclipse Temurin](https://adoptium.net/) JRE (full build only) | GPL-2.0 w/ Classpath Exception | Bundled Java runtime |

Engine JARs and the bundled JRE are **not checked into this repository** — `download-engines` / `prepare-jre` fetch them at build time. This repo contains only first-party source + build configuration.

See `../jdec-local-analysis.md` for the full feasibility analysis and design.
