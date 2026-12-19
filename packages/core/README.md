# @jdec-local/core

**Internal workspace package** — not published to npm. Shared core for the
[jdec-local](https://github.com/sunlifeng/jdec-local) monorepo:
JAR/`.class` parsing, multi-engine decompilation, Spring-Boot scope
classification, bytecode analysis, and on-demand engine download.

Consumed by:
- `packages/mcp` — the MCP server (`jdec-mcp`)
- `src/web` — the Web UI HTTP server
- `electron/` — the desktop shell (via the web server)

## Exports (barrel)

```ts
import {
  openJar, listClassNames, getClassFile,    // sessions
  listMembers, formatBytecode, iterStrings,  // classfile
  decompile, availableEngines, hasEngine,    // decompile
  findReferences, externalReferences,         // analysis
  pathToClassName, classifyClasses,           // jar
  editStringConstant, repackJar,              // class-edit
  ensureEngines, resolveEnginesDir,           // engines
} from '@jdec-local/core';
```

Each module is also available as a subpath export:
`@jdec-local/core/jar`, `/classfile`, `/decompile`, `/sessions`,
`/analysis`, `/class-edit`, `/engines`.

## License

MIT (this package's source). Bundled third-party dependencies retain their
own licenses — see the root [README](https://github.com/sunlifeng/jdec-local#license).
