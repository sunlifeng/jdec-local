# jdec.app v2 vs jdec-local — Feature Gap Analysis

Sources: jdec.app root HTML (SPA shell), `/java-decompiler-api` (REST API docs +
OpenAPI), `/edit-jar-strings-online` + `/jar-string-editor` (string editor guide),
`/java-decompiler-mcp` (MCP tool list), FAQ JSON-LD, and the v1 `app.js` reverse
engineering.

Legend: ✅ done · ⚠️ partial · ❌ missing

---

## A. Decompiler engines

| Feature | v2 (api.jdec.app / web) | jdec-local | Status |
|---|---|---|---|
| Vineflower (default) | ✅ | ✅ | ✅ |
| CFR | ✅ | ✅ | ✅ |
| Procyon | ✅ | ✅ | ✅ |
| Fernflower | ✅ | ✅ | ✅ |
| Auto-fallback chain (vineflower→cfr→procyon) | ✅ | ✅ | ✅ |
| Per-class engine switch in editor toolbar | ✅ | ✅ | ✅ |
| `attempts[]` transparency (which engines tried) | ✅ | ✅ | ✅ |
| Per-class size limit 512 KB | ✅ | ❌ (no cap — local) | ⚠️ no DoS guard |
| Total payload limit 2 MB / ≤255 classes | ✅ | ❌ | ⚠️ no DoS guard |
| Inner-class auto-bundling on decompile | ✅ | ✅ | ✅ |

## B. MCP tools (Phase 1+2)

| v2 MCP tool | v2 free? | jdec-local MCP | Status |
|---|---|---|---|
| `open_jar` | ✅ free | ✅ | ✅ |
| `list_classes` | ✅ free | ✅ | ✅ |
| `class_info` | ✅ free | ✅ | ✅ |
| `search_strings` | ✅ free | ✅ | ✅ |
| **`list_strings`** | ✅ free | ❌ NOT registered | ❌ |
| **`search_symbols`** | ✅ free | ❌ NOT registered | ❌ |
| `find_references` | ✅ free | ✅ | ✅ |
| `external_refs` | ✅ free | ✅ | ✅ |
| `list_static_initializers` | ✅ free | ✅ | ✅ |
| `reachability` | ✅ free | ✅ | ✅ |
| `get_bytecode` | ✅ free | ✅ | ✅ |
| `decompile` (counts 1/class) | ✅ | ✅ (no quota) | ✅ |
| `get_usage` | ✅ | ✅ | ✅ |
| `close_jar` | ✅ | ✅ | ✅ |
| **`request_upload`** (signed PUT flow) | ✅ | N/A (local) | ❌ N/A |

**Gap:** `list_strings` (enumerate ALL string constants with tags, no search
needle) and `search_symbols` (search classes/methods/fields by name, with
`kind` filter) are **not yet registered as MCP tools**, though the underlying
parsing capability exists in `classfile.ts` and `analysis.ts`.

## C. REST API (api.jdec.app/public/v1)

| Endpoint | v2 | jdec-local web | Status |
|---|---|---|---|
| `POST /uploads` (create upload → signed PUT URL) | ✅ | ❌ | ❌ |
| `PUT {put_url}` (upload bytes to storage) | ✅ | ❌ | ❌ |
| `GET /jars/{id}` (jar metadata: class/package count, java min/max major, coverage) | ✅ | ⚠️ `/api/usage` has basic info | ⚠️ |
| `GET /jars/{id}/classes` (paginated, `?pattern=` filter) | ✅ | ⚠️ `/api/sessions/:id/classes` (no pagination, no pattern) | ⚠️ |
| `GET /jars/{id}/classes/{name}` (class info with members, paginated) | ✅ | ⚠️ `/api/class-info` (no pagination) | ⚠️ |
| `POST /decompile` (with `method_name`, `engine`, `max_lines`, paginated) | ✅ | ⚠️ GET `/api/decompile` (no `max_lines`, no pagination) | ⚠️ |
| `GET /jars/{id}/classes/{name}/bytecode` (paginated by line) | ✅ | ⚠️ `/api/bytecode` (no pagination) | ⚠️ |
| `GET /jars/{id}/strings/search` (paginated) | ✅ | ⚠️ `/api/search-strings` (limit only) | ⚠️ |
| **`GET /jars/{id}/symbols`** (search classes/methods/fields, `?kind=`) | ✅ | ❌ | ❌ |
| **`GET /jars/{id}/references`** (by symbol, paginated, grouped by class→methods) | ✅ | ⚠️ `/api/find-references` (flat hits, different shape) | ⚠️ |
| `GET /usage` (API limits + current usage) | ✅ | ⚠️ `/api/usage` (sessions list, not quota) | ⚠️ |
| JAR resources endpoint | ✅ | ✅ `/api/resource` | ✅ |
| OpenAPI 3.1 spec | ✅ | ❌ | ❌ |

**Key gaps:** (1) **Pagination** — v2 uses `offset`/`limit`/`next_offset` on
nearly every list endpoint; we return flat arrays. On a 58k-class JAR this
matters. (2) **`/symbols`** endpoint is entirely missing. (3) **`max_lines` +
paginated decompile** — v2 lets you page through long source; we return it all
at once. (4) **Signed-upload two-step flow** (`POST /uploads` → `PUT`) — not
relevant locally but needed for API parity. (5) **OpenAPI spec** not generated.

## D. Web UI (the SPA at jdec.app root)

| Feature | v2 web | jdec-local web | Status |
|---|---|---|---|
| Upload JAR/.class (drag+drop, click) | ✅ | ✅ | ✅ |
| Open any text file (.txt/.java/.xml/…) | ✅ | ✅ | ✅ |
| Nested JAR expansion (inline in tree) | ✅ | ✅ | ✅ |
| .war / .ear / .zip / .jmod archives | ✅ | ❌ (only .jar/.zip via fflate) | ❌ |
| Inner class auto-bundling on decompile | ✅ | ✅ | ✅ |
| Inner classes hidden from tree | ✅ | ✅ | ✅ |
| Engine switch toolbar (per class) | ✅ | ✅ | ✅ |
| Method-level slicing (`method_name`) | ✅ | ✅ | ✅ |
| Bytecode viewer (per method, with stack/locals) | ✅ | ✅ | ✅ |
| Constant pool viewer | ✅ | ❌ | ❌ |
| **Find usages** (cross-archive symbol references) | ✅ | ✅ (find_references tool) | ✅ |
| String search → code highlight jump | ✅ | ✅ | ✅ |
| Symbol search (classes/methods/fields by name) | ✅ | ❌ (no UI for it) | ❌ |
| Download single .java | ✅ | ✅ | ✅ |
| **Download all sources (decompile-all)** | ❌ (v2 doesn't have this!) | ✅ | ✅ (we're ahead) |
| Image resource inline viewer | ✅ | ✅ | ✅ |
| Text resource viewer (MANIFEST.MF, .properties, .xml, …) | ✅ | ✅ | ✅ |
| Prism syntax highlighting | ✅ | ✅ | ✅ |
| Line numbers | ✅ | ✅ | ✅ |
| Timing header (`/* decompiled by X in Yms */`) | ✅ (v1) | ✅ | ✅ |
| DOM-level cache (clone highlighted `<code>`) | ✅ (v1) | ❌ (re-highlights every time) | ❌ |
| Ctrl+↑/↓ fast nav, Ctrl+→ open+focus, Ctrl/Shift+click | ✅ (v1) | ✅ | ✅ |
| `using-mouse` a11y focus rings | ✅ (v1) | ✅ | ✅ |
| **Dark mode** (`prefers-color-scheme` + `localStorage('jdec-theme')`) | ✅ | ❌ | ❌ |
| **Multi-language** (en / pt-BR / ru, hreflang) | ✅ | ❌ | ❌ |
| Sample/example JAR built-in (try without uploading) | ✅ (`jdec-example`) | ❌ | ❌ |
| Landing page (hero, how-it-works, FAQ, guides) | ✅ | ❌ (goes straight to tool) | ⚠️ (intentional) |
| Boot fallback ("Page not loading? Open classic") | ✅ | N/A | N/A |
| `?file=` deep-link to a specific class | ✅ | ❌ | ❌ |
| URL-based JAR loading (pipe-url proxy) | ✅ (v1) | ❌ (intentional — privacy) | ⚠️ intentional |

## E. JAR String Editor (`/jar-string-editor`) — ENTIRELY MISSING

This is a **separate tool** at `/jar-string-editor`, not part of the decompiler:

| Feature | v2 | jdec-local | Status |
|---|---|---|---|
| Search strings across all classes in JAR | ✅ | ⚠️ (search-only, no edit) | ⚠️ |
| **Edit string constants in-place** (modify CONSTANT_String → CONSTANT_Utf8) | ✅ | ❌ | ❌ |
| **Find & replace** across archive | ✅ | ❌ | ❌ |
| **Copy-on-write for shared UTF-8 entries** (append new entry, redirect String) | ✅ | ❌ | ❌ |
| **Modified UTF-8 / CESU-8 encoding** support (U+0000 → 0xC080) | ✅ | ❌ | ❌ |
| **65,535-byte length limit** validation on replacement | ✅ | ❌ | ❌ |
| **Java 9+ `invokedynamic` StringConcatFactory** recipe editing | ✅ | ❌ | ❌ |
| **Download edited JAR** (repack with modified .class) | ✅ | ❌ | ❌ |
| **Remove signature files** (`META-INF/*.SF`, `*.RSA`, `*.DSA`, `*.EC`) on save | ✅ | ❌ | ❌ |
| **Save to original file** (Chrome/Edge File System Access API) | ✅ | ❌ | ❌ |
| **Reload-resilient edits** (cache pending edits in browser) | ✅ | ❌ | ❌ |
| Bytecode usage view of selected string | ✅ | ❌ | ❌ |

## F. Other v2 features

| Feature | v2 | jdec-local | Status |
|---|---|---|---|
| Account / API key system (`jdec_live_...`) | ✅ | N/A (local) | N/A |
| Decompile quota (100/month free) | ✅ | N/A (local, unlimited) | N/A |
| Rate limiting (30 req/min) | ✅ | N/A | N/A |
| Session auto-expire (24h) | ✅ | ❌ (sessions live until closed/restart) | ⚠️ |
| OpenAPI 3.1 spec publication | ✅ | ❌ | ❌ |
| Google Analytics + GDPR consent management | ✅ | N/A (local) | N/A |
| Cloudflare Insights | ✅ | N/A | N/A |
| SEO content (guides, FAQ, blog, comparison pages) | ✅ | ❌ | ❌ (out of scope) |
| `coverage` field on jar metadata (`nested_jars`, `multi_release_skipped`, `unreadable_classes`) | ✅ | ⚠️ (we report nested_jars count only) | ⚠️ |
| Java version detection (`min_major`/`max_major`) | ✅ | ❌ | ❌ |
| Multi-release JAR handling (`META-INF/versions/*/`) | ✅ (skipped + reported) | ❌ (expanded naively) | ❌ |

---

## Priority ranking (by impact × feasibility)

### High impact, feasible

1. **`search_symbols` MCP tool + `/api/search-symbols` endpoint** — search
   classes/methods/fields by name with `?kind=` filter. Underlying parsing
   already exists; just need to wire it up. v2 has this, we don't.

2. **`list_strings` MCP tool** — enumerate ALL string constants (not just
   search hits) with tags. `iterStrings` already exists in `classfile.ts`.

3. **Pagination on list endpoints** — `offset`/`limit`/`next_offset` on
   `/classes`, `/entries`, `/search-strings`, `/class-info` members. Critical
   for 58k-class JARs. Currently `/entries` returns up to 50000 flat.

4. **`max_lines` + paginated decompile** — v2 pages through long source with
   `page.offset/limit/next_offset`. We return everything at once (fine for
   most classes, but a 10000-line generated class could be heavy).

5. **DOM-level cache** — clone the Prism-highlighted `<code>` DOM node
   instead of re-running `Prism.highlightElement` on every re-selection.
   Makes re-clicking a class truly instant (v1 does this in `P` Map).

6. **`.war` / `.ear` / `.jmod` support** — these are all just ZIP variants;
   fflate already handles them. Only the `ARCHIVE_EXT` regex in `jar.ts`
   needs widening, plus the upload `accept` attribute.

7. **Multi-release JAR awareness** — detect `META-INF/versions/*/`, skip
   duplicate classes from non-base versions, report `multi_release_skipped`
   count. Prevents showing 3 copies of the same class on Java 9+ JARs.

8. **Java version detection** — scan class file `major_version` across all
   classes, report `min_major`/`max_major` in jar metadata. Cheap to compute.

9. **`?file=` deep-link** — URL param to auto-open a specific class. Small UI
   change.

### Medium impact, larger effort

10. **Dark mode** — `prefers-color-scheme` + toggle. Requires a full set of
    dark CSS variables. v2 uses `document.documentElement.classList.toggle('dark')`.

11. **Constant pool viewer** — dump the raw constant pool (UTF8, Class,
    NameAndType, Methodref, …) for a class. Parsing exists; need a UI table.

12. **JAR String Editor** — the entire `/jar-string-editor` tool. This is
    essentially a second application: parse, edit UTF-8 entries, repack JAR,
    handle signatures. High effort but high uniqueness.

13. **REST API parity (Phase 4)** — signed-upload two-step flow, OpenAPI spec,
    bearer-token auth, quota tracking. Only relevant if exposing the local
    server to other clients.

14. **References endpoint shape** — v2 groups by `class_name → methods[] →
    refs[]`; ours is flat `hits[]`. Restructure for API parity.

### Low priority / out of scope

15. Multi-language (en/pt-BR/ru) — only if publishing publicly.
16. Landing page / SEO guides — marketing, not tooling.
17. Account/API-key/quota — local server has no users.
18. Google Analytics / Cloudflare — local server has no analytics.
19. Sample JAR built-in — easy to add but not essential.

---

## Summary

**We're ahead of v2 on:** `decompile-all` (export entire JAR source), no quota
limits, 4 engines working with O(1) indexed lookups on huge JARs, accepting any
text file (not just .jar/.class).

**Most important missing features (by priority):**
1. `search_symbols` + `list_strings` MCP tools (free in v2, not wired up here)
2. Pagination on all list endpoints (critical for large JARs)
3. `.war`/`.ear`/`.jmod` + multi-release JAR handling
4. DOM-level Prism cache (instant re-selection)
5. Constant pool viewer
6. Dark mode
7. JAR String Editor (entire second tool)
8. REST API parity (Phase 4: OpenAPI, pagination, signed upload)
