# jdec.app Decompilation Mechanism — Deep Dive

Source: `reference/jdec-app/app.js` (38KB Parcel bundle), `app.css`, `utils.js`, `vars.js`
modules, and the [MCP documentation page](https://jdec.app/java-decompiler-mcp).

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│  Browser (#v1 SPA)                                              │
│                                                                 │
│  JSZip ──► unpack JAR client-side (browse/search/bytecode free) │
│     │                                                           │
│     └─► on file click ──► _(classes[]) ──► wire protocol ──┐   │
│                                                            │   │
│  Two transports:                                           │   │
│    < 65KB  → WebSocket (wss://api.jdec.app/v2/ws)          │   │
│    ≥ 65KB  → HTTP POST (https://api.jdec.app/v2/decompile) │   │
│                                                            │   │
│  Response: { code, error, took } ◄─────────────────────────┘   │
│     │                                                           │
│     └─► Prism.highlightElement() + line-numbers + cache         │
└─────────────────────────────────────────────────────────────────┘
```

The key insight: **JDec splits the work**. JAR unpacking, browsing, searching, and
bytecode inspection all happen **client-side** (JSZip). Only the actual Java source
decompilation round-trips to the server — and only the **selected class + its inner
classes**, never the whole JAR.

---

## 1. File Selection Flow

When you click a file in the tree, the click handler `fe(e)` calls `U(fullPath, zip)`:

```javascript
function U(fullPath, zip) {
  var cached = v.get(fullPath);  // source-level cache (Map)
  var fileName = explodePath(fullPath).fileName;

  R(fullPath);  // highlight active tree node

  if (cached == null) {
    // Not cached — dispatch by file extension
    var ext = getFilePathExtension(fullPath);
    switch (ext) {
      case "class":   q(fullPath, zip).catch(...);     // DECOMPILE
      case "png":     /* show <img> inline */
      case "jpeg":
      case "jpg":
      case "gif":     /* show <img> inline */
      case "jar":     /* "open in new tab" button */
      default:        /* read as text, map extension → Prism language */
    }
  } else {
    // Cached — display immediately
    j(cached.code, cached.lang, fullPath);
    F(fileName.replace(".class", ".java"), cached.code);
  }
}
```

### Single `.class` file mode

When you upload a bare `.class` (not a JAR), `V(arrayBuffer, file)`:

```javascript
function V(bytes, file) {
  var zip = new JSZip();
  zip.file(file.name, bytes);
  L = true;  // ★ "local mode" flag — DISABLES WebSocket
  z(zip, { name: "Root" });
  U(file.name, zip);
}
```

**`L = true` is critical**: it forces HTTP POST even for small classes, because
`I()` (WebSocket connect) has a `if (!L)` guard. Single `.class` uploads never
use WebSocket.

---

## 2. The Decompilation Function `q()` → `O()`

This is the async generator that orchestrates the full decompile:

```javascript
async function O(fullPath, zip) {
  // fullPath = "com/example/Foo.class"
  // zip = JSZip instance

  // ── Step 1: UI loading state ──
  loadingInfo.innerText = "Decompiling...";
  loadingInfo.classList.add("visible");
  codeEl.classList.add("loading");  // blur(2px) CSS filter

  // ── Step 2: Record "in progress" in cache ──
  var fileName = explodePath(fullPath).fileName;  // "Foo.class"
  v.set(fullPath, {});  // empty = "decompiling"

  // ── Step 3: ★ INNER CLASS AUTO-BUNDLING ──
  // Strip ".class" → "com/example/Foo"
  var base = fullPath.substring(0, fullPath.length - 6);
  // Find ALL entries starting with "com/example/Foo$"
  var innerClasses = zip.filter(function(name) {
    return name.startsWith(base + "$");
  });
  // Bundle: [main class] + [all inner classes]
  var allFiles = [zip.file(fullPath)].concat(innerClasses);

  // ── Step 4: Read bytes for all classes ──
  var bytePromises = allFiles.map(f => f.async("uint8array"));
  var startTime = Date.now();

  // (optional simulated latency for testing)
  if (SIMULATE_LATENCY) {
    await sleep(100 + 500 * Math.random());
  }

  var classBytes = await Promise.all(bytePromises);

  // ── Step 5: ★ SEND TO DECOMPILER (wire protocol) ──
  var response = await _(classBytes);
  var data = response.data;

  // ── Step 6: Handle response ──
  if (data.error) {
    j("Error: " + data.error);  // display error as code
    v.set(fullPath, { code: "Error: " + data.error, lang: "none" });
    return;
  }

  // ── Step 7: Timing header ──
  var totalTime = Date.now() - startTime;
  var header = "/* Decompiler " + data.took + "ms, total " + totalTime
             + "ms, lines " + countLines(data.code) + " */\n";

  // ── Step 8: Display + cache ──
  j(header + data.code, "java", fullPath);
  F(fileName.replace(".class", ".java"), data.code);  // download button

  if (DISABLE_DECOMPILED_CODE_CACHE) {
    v.delete(fullPath);
  } else {
    v.set(fullPath, { code: header + data.code, lang: "java" });
  }
}
```

### Inner class bundling — the critical detail

```javascript
// base = "com/example/Foo"  (path without .class)
var innerClasses = zip.filter(name => name.startsWith(base + "$"));
// Matches: Foo$Bar.class, Foo$Baz.class, Foo$1.class, Foo$1$2.class, etc.
```

**Why**: Fernflower (and all JVM decompilers) need the inner class siblings to
produce a single coherent `Foo.java` with proper inner class declarations.
Without them, you'd get broken references to types the decompiler can't see.

**Tree hiding**: The `$()` function filters these from the tree display:
```javascript
function $(zip) {
  var visible = [];
  zip.forEach(function(name, idx) {
    // Hide entries with "$" that end in ".class" (unless in local mode L)
    if (E && !L && name.indexOf("$") !== -1 && name.endsWith(".class")) {
      // skip — inner class, hidden from tree
    } else {
      visible.push(idx);
    }
  });
  return W(visible);  // build tree from visible entries only
}
```

---

## 3. The Wire Protocol `_()` — THE CORE

This function builds the binary payload and selects the transport.

### 3.1 Binary payload format

```
┌──────────┬───────────────────────────────────────────┐
│ 1 byte   │ class count N                             │
├──────────┼───────────────────────────────────────────┤
│ 4 bytes  │ class[0] length (big-endian uint32)       │
├──────────┼───────────────────────────────────────────┤
│ L[0]     │ class[0] bytes                            │
├──────────┼───────────────────────────────────────────┤
│ 4 bytes  │ class[1] length (big-endian uint32)       │
├──────────┼───────────────────────────────────────────┤
│ L[1]     │ class[1] bytes                            │
├──────────┼───────────────────────────────────────────┤
│ ...      │ ... (repeat for N classes)                │
└──────────┴───────────────────────────────────────────┘
```

Alis: `[1 byte count] + for each class: [4-byte BE length][class bytes]`

The `int32Bytes()` helper:
```javascript
function int32Bytes(t) {
  return [t >> 24 & 255, t >> 16 & 255, t >> 8 & 255, 255 & t];
}
```

### 3.2 Size limits (two-stage)

```javascript
// Limit 1: No single class > 512 KB
var tooBig = classes.find(c => c.length > 512000);  // 512e3
if (tooBig) {
  return Promise.resolve({
    data: { error: "Class file is too big (" + formatBytes(tooBig.length) + ")" }
  });
}

// Limit 2: Total payload (all classes + framing) > 2 MB
if (payload.length > 2097152) {  // 2 * 1024 * 1024
  return Promise.resolve({
    data: { error: "Class file is too big (" + formatBytes(payload.length)
                 + "), including inner classes." }
  });
}
```

| Limit | Threshold | Scope |
|---|---|---|
| Per-class | 512,000 bytes (~500 KB) | Each individual `.class` |
| Total payload | 2,097,152 bytes (2 MB) | All classes + framing combined |

### 3.3 Transport selection

```javascript
if (ws?.readyState === WebSocket.OPEN && payload.length < 65400 && !L) {
  // ═══ WEBSOCKET PATH (small classes, JAR mode) ═══
} else {
  // ═══ HTTP POST FALLBACK (large classes, or single .class mode) ═══
}
```

| Condition | Transport | Threshold |
|---|---|---|
| WS open + payload < 65,400 bytes + JAR mode | WebSocket | < 64 KB |
| WS closed, or payload ≥ 65,400, or single .class | HTTP POST | ≥ 64 KB |

The 65,400 byte WebSocket threshold is just under the typical 64 KB WebSocket
frame limit, leaving room for the engine-name prefix and callback ID.

### 3.4 WebSocket message format

```
┌──────────┬─────────────────┬──────────────────────────────────┐
│ 1 byte   │ engine name len │ 11 (length of "fernflower")      │
├──────────┼─────────────────┼──────────────────────────────────┤
│ 11 bytes │ engine name     │ "fernflower"                     │
├──────────┼─────────────────┼──────────────────────────────────┤
│ varies   │ binary payload  │ [1B count][4B len + class]*N     │
│          │                 │ + 10 bytes callback ID            │
└──────────┴─────────────────┴──────────────────────────────────┘
```

```javascript
// Generate 10-char callback ID
var cbid = randomString();  // [a-zA-Z0-9], 10 chars

// Append callback ID to payload
payload.set(stringToBytes(cbid), offset);

// Build WS message: [engine name len][engine name][payload + cbid]
var msg = new Uint8Array(1 + "fernflower".length + payload.length);
msg.set([11], 0);                        // engine name length
msg.set(stringToBytes("fernflower"), 1); // engine name
msg.set(payload, 1 + 11);                // class data + callback ID

ws.send(msg.buffer);
```

The `randomString()` function:
```javascript
function randomString() {
  var s = "";
  for (var i = 0; i < 10; i++) {
    var r = 3 * Math.random() | 0;  // 0, 1, or 2
    var c;
    if (r === 0) c = 97 + 25 * Math.random() | 0;  // a-z
    else if (r === 1) c = 65 + 25 * Math.random() | 0;  // A-Z
    else c = 48 + 9 * Math.random() | 0;  // 0-9
    s += String.fromCharCode(c);
  }
  return s;
}
```

### 3.5 WebSocket response

The server responds with a **JSON text frame** (not binary):

```json
{
  "cbid": "aB3xK9mN2p",
  "code": "package com.example;\n\npublic class Foo {\n    ...\n}",
  "error": null,
  "took": 123
}
```

The `onmessage` handler matches by `cbid`:
```javascript
ws.onmessage = function(e) {
  lastActivity = Date.now();
  var msg = JSON.parse(e.data);
  var pending = callbacks.get(msg.cbid);
  if (pending) {
    pending.resolveFunc({ data: msg });
    delete pending.promise;
    callbacks.delete(msg.cbid);
  }
};
```

### 3.6 HTTP POST fallback

```javascript
var jse = location.search.indexOf("jse") > -1 ? "?jse" : "";
fetch(API_BASE + "/v2/decompile" + jse, {
  headers: { Accept: "application/json" },
  method: "POST",
  body: payload.buffer,  // binary payload (NO engine prefix, NO callback ID)
  mode: "cors"
}).then(r => r.json().then(body => ({ headers: r.headers, data: body })));
```

**Key difference**: The HTTP POST sends **only** the class payload (no engine name
prefix, no callback ID). The engine is implied to be Fernflower server-side.

The `?jse` query parameter appears to be a "Java SE" mode flag, purpose unclear
(possibly affects server-side decompiler configuration).

---

## 4. WebSocket Connection Management `I()`

```javascript
function connectWebSocket() {
  if (!L) {  // not in single-.class mode
    var jse = location.search.indexOf("jse") > -1 ? "?jse" : "";
    var url = new URL(API_BASE);  // https://api.jdec.app

    ws = new WebSocket(
      (url.protocol === "https:" ? "wss" : "ws") + "://" +
      url.host + "/v2/ws" + jse
    );
    ws.binaryType = "arraybuffer";

    // ── Keepalive: ping every 20s, close after 2min idle ──
    var lastActivity = Date.now();
    var keepalive = setInterval(function() {
      if (ws.readyState === WebSocket.OPEN) {
        if (Date.now() > lastActivity + 120000) {  // 2 minutes
          ws.close();  // idle timeout
        } else {
          ws.send("ping");  // text frame
        }
      }
    }, 20000);  // every 20 seconds

    ws.onopen  = () => debugLog("WS connected");
    ws.onclose = () => { debugLog("WS closed"); clearInterval(keepalive); };
    ws.onmessage = handleMessage;  // resolves callbacks by cbid
  }
}
```

| Parameter | Value |
|---|---|
| URL | `wss://api.jdec.app/v2/ws` (or `?jse`) |
| Ping interval | 20 seconds |
| Idle timeout | 120 seconds (2 minutes) |
| Binary type | `arraybuffer` |
| Initiated | After JAR load (`z()`) and on reconnect |

---

## 5. Response Format

Both WebSocket and HTTP return the same JSON shape:

```typescript
interface DecompileResponse {
  code: string;    // decompiled Java source (without timing header)
  error: string | null;  // null on success, message on failure
  took: number;    // server-side decompilation time in milliseconds
}
```

The `took` field is server-measured; the client adds its own `total` time
(network + parsing + display) for the timing header:

```
/* Decompiler {took}ms, total {total}ms, lines {lineCount} */
```

---

## 6. Caching — Two-Level

### Level 1: Source cache `v` (Map<path, {code, lang}>)

```javascript
// Before decompiling:
v.set(path, {});  // empty = "in progress"

// After success:
v.set(path, { code: header + source, lang: "java" });

// On error:
v.set(path, { code: "Error: " + msg, lang: "none" });
```

Checked at the top of `U()`: if `v.get(path)` has `.code`, display instantly.

### Level 2: DOM cache `P` (Map<path, {element, className}>)

```javascript
// In j() (display function):
if (path && P.has(path) && !DISABLE_DECOMPILED_CODE_CACHE) {
  var cached = P.get(path);
  codeEl.className = cached.preContainerClassName;
  codeEl.appendChild(cached.element);  // cloned <code> DOM node
  return;  // skip Prism.highlightElement entirely!
}
// ...
// After highlighting:
P.set(path, {
  element: codeEl.cloneNode(true),      // deep clone the highlighted DOM
  preContainerClassName: codeEl.className
});
```

**This is smart**: the DOM cache stores the already-highlighted `<code>` element
(with all Prism spans). Re-selecting a class just clones the DOM node — no
re-highlighting needed. This is why re-clicking a class is instant.

### Cache invalidation

- `Z()` (new file upload): `v = new Map(); P = new Map();` — both wiped
- `DISABLE_DECOMPILED_CODE_CACHE = false` (from vars.js) — caching enabled
- `close_jar` equivalent: not in v1 (page refresh clears)

---

## 7. Code Display `j()` — Prism Integration

```javascript
function j(code, lang, path) {
  var pre = document.getElementById("code");
  pre.innerHTML = "";
  pre.className = "language-*";
  pre.scrollTop = 0;

  // DOM cache hit?
  if (path && P.has(path) && !DISABLE_DECOMPILED_CODE_CACHE) {
    var cached = P.get(path);
    pre.className = cached.preContainerClassName;
    pre.appendChild(cached.element.cloneNode(true));
    highlightPendingString();  // jump to string search hit if pending
    return;
  }

  // Fresh highlight
  var codeEl = document.createElement("code");
  codeEl.textContent = code;

  if (lang) {
    pre.classList.add("line-numbers");
    codeEl.className = "language-" + lang;

    Prism.highlightElement(codeEl, false, function() {
      // >999 lines: smaller line numbers
      if (countLines(code) > 999) pre.classList.add("line-numbers-lt-lg");

      pre.appendChild(codeEl);

      // Prism line-numbers plugin
      Prism.plugins.lineNumbers.init({ code, element: codeEl });

      // Cache the highlighted DOM
      if (path) P.set(path, {
        element: codeEl.cloneNode(true),
        preContainerClassName: pre.className
      });

      highlightPendingString();
    });
  } else {
    pre.appendChild(codeEl);
  }

  pre.classList.remove("loading");
  loadingInfo.classList.remove("visible");
}
```

---

## 8. String Search → Code Highlight `k()`

After decompiling, if a string search result was clicked, `k(query)` finds the
matching Prism string token and scrolls to it:

```javascript
function k(query) {
  // Find all Prism string tokens matching the query
  var tokens = document.querySelectorAll("span.token.string")
    .filter(t => t.innerText === '"' + query + '"');

  if (tokens.length > 0) {
    tokens[0].scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
    // Yellow fade animation on ALL matching tokens
    tokens.forEach(t => {
      t.classList.remove("str-highlight");
      t.classList.add("str-highlight");  // restart animation
    });
  }
}
```

CSS: `@keyframes highlight-fade { 0% { background: #ff0; } to { background: transparent; } }`
     `.str-highlight { animation: highlight-fade 2s; }`

---

## 9. URL-Based JAR Loading

`J(url)` — loads a JAR from a URL via a server-side proxy:

```javascript
function J(url) {
  var fileName = new URL(url).pathname.split("/").pop() || "Unnamed.jar";

  // Use server proxy to fetch the JAR (avoids CORS)
  fetch(API_BASE + "/pipe-url?u=" + url, {
    headers: { accept: "application/octect-stream" }
  }).then(response => {
    if (response.status !== 200) return Promise.reject(response.json());

    // Stream the response with progress bar
    var reader = response.body.getReader();
    var chunks = [];
    var total = response.headers.get("content-length") || 1;
    var received = 0;

    return reader.read().then(function pump(chunk) {
      if (chunk.done) {
        // Assemble final buffer
        return { buffer: concatChunks(chunks) };
      }
      received += chunk.value.length;
      chunks.push(chunk.value);

      // Update progress UI
      var pct = (100 * received / total).toFixed(1);
      uploadDesc.innerHTML = "Download file...<p>" + pct + "% ("
                            + formatBytes(received) + " of " + formatBytes(total) + ")</p>";

      return reader.read().then(pump);
    });
  }).then(result => K(result.buffer, { name: fileName }));
}
```

The `pipe-url` endpoint is a server-side proxy that fetches the JAR from an
arbitrary URL (to bypass CORS), with error codes:
- `ERR_INVALID_URL` / `ERR_INVALID_FILE` — not a valid JAR URL
- `ERR_NOT_FOUND` — 404

---

## 10. Configuration (`vars.js`)

```javascript
API_BASE = "https://api.jdec.app";
DISABLE_DECOMPILED_CODE_CACHE = false;  // caching enabled
SIMULATE_LATENCY = false;               // no artificial delay
```

Build hash: `window.__build__ = "cbed419"`

---

## 11. New Version (MCP / v2) Changes

From the [MCP documentation page](https://jdec.app/java-decompiler-mcp):

| Aspect | Old v1 (`/v1/`) | New v2 (MCP + web) |
|---|---|---|
| Default engine | **Fernflower** (hardcoded) | **Vineflower** (with CFR→Procyon fallback) |
| Engine selection | None (server decides) | `engine` param: vineflower/cfr/procyon/fernflower |
| Method slicing | Not supported | `method_name` param — decompile one method |
| Transport | WebSocket + HTTP POST binary | Streamable HTTP MCP (`mcp.jdec.app/mcp`) |
| Auth | None (anonymous) | Bearer token `jdec_live_...` |
| Quota | Unlimited (free service) | 100 decompilations/month free, 60 req/min |
| JAR size limit | 2 MB payload | 50 MB JAR |
| Session lifetime | Page refresh | 24 hours auto-expire |
| Caching | Client-side (DOM + source) | Server-side smart caching (method-level) |
| Failed decompile | Displayed as error | **Refunded** to quota |
| Security model | "never executed" | + prompt injection labeling, DoS budgets, output neutralization |

### MCP tool set (v2)

Tools that are **free** (don't count toward quota):
`request_upload`, `open_jar`, `list_classes`, `class_info`, `search_strings`,
`list_strings`, `search_symbols`, `find_references`, `external_refs`,
`list_static_initializers`, `reachability`, `get_bytecode`, `get_usage`, `close_jar`

Tools that **count** (1 per class):
`decompile`

---

## 12. Comparison with Our Local Clone

| Feature | jdec.app v1 | Our `jdec-local` |
|---|---|---|
| JAR unpacking | JSZip (browser) | fflate (Node server) |
| Decompiler | Fernflower only | Vineflower/CFR/Procyon/Fernflower + auto-fallback |
| Engine switching | None | Toolbar dropdown |
| Transport | WebSocket + HTTP POST binary | REST JSON (`/api/sessions/:id/decompile`) |
| Inner class bundling | ✅ automatic (O() walks `Foo$*`) | ✅ automatic (decompile walks `Foo$*` entries; Vineflower/Fernflower get the classes/ dir, CFR/Procyon auto-resolve siblings) |
| Method slicing | ❌ | ✅ `method` param |
| DOM cache | ✅ (cloned `<code>`) | ✅ (codeCache Map) |
| Source cache | ✅ (v Map) | ✅ (codeCache Map) |
| Timing header | ✅ `/* Decompiler Xms */` | ✅ |
| String highlight | ✅ (k function) | ✅ |
| Size limits | 512KB/class, 2MB total | 256MB/entry, 1GB/JAR (DoS budget) |
| URL loading | ✅ (pipe-url proxy) | ❌ (local paths only — privacy feature) |
| Single .class mode | ✅ (L flag, HTTP-only) | ✅ (open_jar handles .class) |
| WebSocket keepalive | 20s ping, 2min timeout | N/A (no WebSocket) |
| Prompt injection defense | ❌ | ❌ (Phase 4 goal) |

### What we should borrow

1. ~~**Inner class auto-bundling on decompile**~~ ✅ **DONE** — `decompile.ts` now finds
   `Foo$*.class` entries and writes them all to a `classes/` dir. Vineflower/Fernflower
   get the directory (they walk it and merge inner classes into `Foo.java`); CFR/Procyon
   get the single file but auto-resolve siblings from the same directory. Verified with
   an `Outer`/`Outer$Inner` test case across all four engines — the `Inner` class is
   properly inlined with its body, no broken `import` statement.

2. **DOM-level cache** (clone highlighted `<code>` DOM) — we cache the source
   string, but re-run Prism.highlightElement on every display. Cloning the DOM
   node would make re-selection truly instant.

3. **Binary framing for Phase 4** — if we want `api.jdec.app/v2` parity, we'd
   add a `POST /v2/decompile` route accepting the binary `[1B count][4B len +
   class]*N` format.

---

## 13. Wire Protocol Specification (for Phase 4 parity)

### Request

```
POST https://api.jdec.app/v2/decompile
Headers: Accept: application/json
Body: application/octet-stream

Binary format:
  [1 byte:  class count N (uint8)]
  [4 bytes: class[0] length (uint32 big-endian)]
  [N bytes: class[0] data]
  [4 bytes: class[1] length (uint32 big-endian)]
  [N bytes: class[1] data]
  ...
```

### Response

```json
{
  "code": "package com.example;\n\npublic class Foo {\n    ...",
  "error": null,
  "took": 123
}
```

### WebSocket variant

```
Connect: wss://api.jdec.app/v2/ws

Send (binary):
  [1 byte:  engine name length (uint8)]
  [N bytes: engine name UTF-8 ("fernflower")]
  [1 byte:  class count]
  [4 bytes: class[0] length (uint32 BE)]
  [N bytes: class[0] data]
  ...
  [10 bytes: callback ID (random [a-zA-Z0-9])]

Receive (text JSON):
  { "cbid": "aB3xK9mN2p", "code": "...", "error": null, "took": 123 }

Keepalive: send "ping" (text) every 20s; close after 2min idle.
```

### Validation rules

- Single class > 512,000 bytes → reject
- Total payload > 2,097,152 bytes → reject
- WebSocket payload ≥ 65,400 bytes → use HTTP POST instead
- Engine is always `"fernflower"` (v1); v2 supports vineflower/cfr/procyon/fernflower
