# jdec.app Reference Assets & Analysis

These files were downloaded from `https://jdec.app/v1/` (the JDec SPA) to drive a
faithful local clone of the UI and to inform Phase 4 (REST API parity).

## Downloaded assets

| File | Size | Purpose |
|---|---|---|
| `app.js` | 38 KB | JDec application bundle (Parcel). The authoritative source of UI behavior. |
| `app.css` | 8.5 KB | Exact CSS — `#34495e` nav, inspire-tree, code pane, upload box, scrollbars. |
| `prism.css` | 2.8 KB | Prism theme (token colors: keyword `#07a`, string `#690`, fn `#dd4a68`, ...). |
| `prism.js` | 4 KB | Just the autoloader stub; core + Java grammar loaded dynamically from cdnjs. |
| `cloud.png` | 2 KB | The upload-screen cloud icon. |
| `favicon.svg`, `kofi.svg`, `card.png` | — | Brand / social assets. |

## Behavior learned from `app.js`

### 1. Upload is client-side (JSZip); decompile is server-side (single class)

- JARs are unpacked **in the browser** with `JSZip` (no upload to a server for the
  browse/search/bytecode flows). Only the **selected class** is sent for decompilation.
- Local JDec clone mirrors this: `fflate` server-side does the unpack, then
  `/api/sessions/:id/decompile?class=...` decompiles a single class on demand. JARs
  never leave the machine in either design.

### 2. Decompilation wire protocol (Phase 4 reference)

`POST https://api.jdec.app/v2/decompile` — **binary body**, not JSON:

```
[1 byte: class count N]
{ [uint32 BE: class length] [class bytes] } × N
```

Response: `{ code: string, error?: string, took: number(ms) }`

- For small payloads (< 65 KB) it uses a `WebSocket` to `wss://api.jdec.app/v2/ws`
  with the same binary framing; larger classes fall back to the HTTP POST.
- Engine is **hardcoded `fernflower` server-side** — jdec.app has no engine
  switcher UI. Our local clone exposing `vineflower`/`cfr`/`procyon`/`fernflower`
  is a feature jdec.app does not offer publicly.

### 3. Inner classes are bundled automatically

When the user selects `com/example/Foo.class`, the decompile request also includes
every `com/example/Foo$*.class` from the same archive — Fernflower needs the
inner-class siblings to produce a single coherent `Foo.java`.

We do the equivalent via `method_name` slicing plus per-class decompile caching.

### 4. UI structure (no tabs, no toolbar)

- Two screens: `#select_file` (cloud upload box) → `#browse_files` (tree + code).
- `#browse_files` layout: **32 px `#34495e` nav** at top, **25 % tree / 75 % code**
  split below. That's it. No toolbar in upstream — the slim toolbar in our local
  clone only exists to surface the engine switcher + advanced analysis tools.
- Nav contents: `JDec` brand-logo (left), download-icon button (right, only shown
  when a class is selected), Ko-fi button (right).

### 5. Class tree

- Manual `<ol><li>` rendered to mimic `inspire-tree`'s DOM.
- Folder icons (closed/open) and file icon are inline SVG `data:` URIs (copied into
  our `index.html` styles).
- Full keyboard navigation: `Tab`/`↓` next, `Shift+Tab`/`↑` prev, `Enter`/`←`/`→`
  open or expand/collapse, `Ctrl+click` expands all subfolders, `Shift+click`
  expands single-subfolder chains.
- Sort: `META-INF` first, then folders (`prio 101`), then files (`prio 1`), each
  group alphabetical.

### 6. Code pane

- `#code` is a single `<pre tabindex="0">`. Source is rendered via
  `Prism.highlightElement(new <code class="language-java">)` on each selection.
- A `Map` (their `P`, our `S.codeCache`) deduplicates compiled `<code>` elements
  by path so re-clicking a class is instant.
- Loading state: `#code.loading { filter: blur(2px) }` + centered
  `#code-loading-info` overlay ("Decompiling...") with opacity fade.
- `Ctrl+ArrowLeft` from the code pane returns focus to the active tree row with a
  `return-focus` keyframe animation.

### 7. Root / empty state

When no file is selected, `#code` shows a multi-line plain-text block:
`Select a file on the left side to decompile.` followed by `<kbd>` keyboard hints.
We mirror this verbatim in our `STRINGS.root_desc`.

### 8. Download button

On class decompile, a `Blob` of the source is created and assigned to the
nav-right `<a id="opened-file">` with `download = "ClassName.java"`. The blob URL
is revoked (`URL.revokeObjectURL`) on the next selection.

## Differences vs. our local clone

| Aspect | jdec.app | Local clone |
|---|---|---|
| JAR unpack | JSZip in browser | fflate on Node (privately) |
| Decompile wire | binary POST to api.jdec.app | `/api/sessions/:id/decompile` JSON |
| Engines | `fernflower` only (hardcoded) | 4 engines + auto-fallback |
| Engine switcher UI | none | slim toolbar dropdown |
| Method slicing | not a UI feature | toolbar input |
| Bytecode / find-usages | "inspect bytecode / find usages" per marketing copy | Tools menu: bytecode, find-usages, static-inits, reachability |
| Highlighter | Prism + Java grammar (cdnjs autoloader) | same |
| Offline | requires cdnjs for Prism | same (could be vendored later) |

## Phase 4 (REST parity) hooks

Our `src/web/server.ts` already implements the same *shape* informally. To make it
binary-compatible with api.jdec.app's `/v2/decompile` we would add a
`POST /api/decompile-bundle` (or `/v2/decompile`) route that:
1. Accepts the binary framing: `1 byte count + [u32 length + class bytes]*`.
2. Writes each class to a temp dir, invokes the fernflower-equivalent engine with
   `-cp` + `ConsoleDecompiler`, captures stdout.
3. Returns `{ code, error, took }`.

The local MCP `decompile.ts` runner already has the engine subprocess plumbing;
this is a thin HTTP adapter on top.
