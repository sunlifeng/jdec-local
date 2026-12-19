// Local Web UI server for jdec-local — a self-hosted jdec.app clone.
// Wraps the same core modules the MCP server uses behind a small REST API
// and serves a single-page UI. No external HTTP framework; built-in node:http.
import http from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openJar,
  openJarFromBuffer,
  getSession,
  closeJar,
  listSessions,
  listClassNames,
  getClassFile,
} from '@jdec-local/core';
import {
  listMembers,
  formatBytecode,
  iterStrings,
  className as classNameOf,
  modifierNames,
  utf8,
  dumpConstantPool,
} from '@jdec-local/core';
import {
  decompile,
  availableEngines,
  engineVersion,
  ALL_ENGINES,
  hasEngine,
  ENGINES_DIR,
  type Engine,
} from '@jdec-local/core';
import {
  findReferences,
  externalReferences,
  listStaticInitializers,
  reachability,
  searchSymbols,
  listStrings,
} from '@jdec-local/core';
import { pathToClassName, classifyClasses, filterByScope } from '@jdec-local/core';
import { editStringConstant, editUtf8Direct, scanConstantPool, repackJar, TAG_NAMES } from '@jdec-local/core';
import { zipSync } from 'fflate';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JarSession } from '@jdec-local/core';

type Req = IncomingMessage;
type Res = ServerResponse;

const DEFAULT_PORT = 8787;

// Resolve the public/ dir whether we're running from src (tsx) or dist (compiled).
function resolvePublicDir(): string {
  if (process.env.JDEC_PUBLIC_DIR) {
    const p = process.env.JDEC_PUBLIC_DIR;
    if (existsSync(join(p, 'index.html'))) return p;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'public'),                                    // src/web/public  (dev)
    join(here, '..', '..', 'src', 'web', 'public'),          // dist/web/main.js -> ../../src/web/public
    join(process.cwd(), 'src', 'web', 'public'),
    join(process.cwd(), 'public'),
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'index.html'))) return c;
  }
  return candidates[0];
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024; // 512MB hard cap on uploaded JARs

function send(req: Req, res: Res, status: number, body: unknown, headers: Record<string, string> = {}) {
  const isHead = req.method === 'HEAD';
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type',
    ...headers,
  });
  if (isHead) {
    res.end();
    return;
  }
  if (Buffer.isBuffer(body)) {
    res.end(body);
  } else {
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }
}

function sendJson(req: Req, res: Res, status: number, obj: unknown) {
  send(req, res, status, JSON.stringify(obj));
}

function sendError(req: Req, res: Res, status: number, message: string) {
  sendJson(req, res, status, { error: message });
}

async function readJsonBody(req: Req): Promise<Record<string, unknown>> {
  const buf = await readRawBody(req, 1 * 1024 * 1024);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf-8'));
  } catch {
    throw new Error('invalid JSON body');
  }
}

function readRawBody(req: Req, maxBytes: number = MAX_UPLOAD_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(new Error(`body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e: Error) => {
      if (!aborted) reject(e);
    });
  });
}

function notFound(req: Req, res: Res) {
  sendError(req, res, 404, 'not found');
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleApi(req: Req, res: Res, url: URL) {
  const path = url.pathname;
  const q = url.searchParams;
  const method = req.method;

  // ---- health / usage ----
  if (path === '/api/health' && method === 'GET') return sendJson(req, res, 200, { ok: true });
  if (path === '/api/usage' && method === 'GET') {
    return sendJson(req, res, 200, {
      mode: 'local',
      engines: ALL_ENGINES.map((e) => ({ engine: e, version: engineVersion(e), installed: hasEngine(e) })),
      fallback_order: ALL_ENGINES.filter(hasEngine).join(' → '),
      available: availableEngines(),
      engines_dir: ENGINES_DIR,
      open_sessions: listSessions().map((s) => ({
        jar_id: s.id,
        filename: s.jar.filename,
        class_count: s.jar.classEntries.length,
        opened_at: new Date(s.openedAt).toISOString(),
      })),
    });
  }

  // ---- open by path / upload ----
  if (path === '/api/open' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const jarPath = body.path as string;
      if (!jarPath) return sendError(req, res, 400, 'missing "path" in body');
      const session = await openJar(jarPath);
      return sendJson(req, res, 200, sessionSummary(session));
    } catch (e) {
      return sendError(req, res, 400, (e as Error).message);
    }
  }
  if (path === '/api/upload' && method === 'POST') {
    try {
      const buf = await readRawBody(req);
      if (buf.length === 0) return sendError(req, res, 400, 'empty body');
      const fn = req.headers['x-filename'];
      const filename = (Array.isArray(fn) ? fn[0] : fn) || 'upload.jar';
      // Open directly from the buffer with the real filename. This handles
      // .jar / .zip (unzipped with nested expansion) AND bare .class (detected
      // by magic 0xCAFEBABE and wrapped as a single-entry pseudo-archive).
      const session = await openJarFromBuffer(new Uint8Array(buf), filename);
      return sendJson(req, res, 200, sessionSummary(session));
    } catch (e) {
      return sendError(req, res, 400, (e as Error).message);
    }
  }

  // ---- sessions list / close ----
  if (path === '/api/sessions' && method === 'GET') {
    return sendJson(req, res, 200, {
      sessions: listSessions().map((s) => ({
        jar_id: s.id,
        filename: s.jar.filename,
        path: s.path,
        class_count: s.jar.classEntries.length,
        opened_at: new Date(s.openedAt).toISOString(),
      })),
    });
  }

  // /api/sessions/:id/...
  const m = path.match(/^\/api\/sessions\/([^/]+)(\/.*)?$/);
  if (!m) return notFound(req, res);
  const sessionId = decodeURIComponent(m[1]);
  const sub = m[2] || '';

  if (sub === '' && method === 'DELETE') {
    return sendJson(req, res, 200, { ok: closeJar(sessionId) });
  }

  const session = getSession(sessionId);
  if (!session) return sendError(req, res, 404, 'session not found');

  // ---- /classes ----
  if (sub === '/classes' && method === 'GET') {
    const pattern = q.get('pattern') || undefined;
    const offset = parseInt(q.get('offset') || '0', 10);
    const limit = parseInt(q.get('limit') || '200', 10);
    // ★ scope filter: app (default) / all / loader — for Spring Boot fat JARs
    //   this skips BOOT-INF/lib/*.jar dependency classes by default. The UI's
    //   class tree calls this endpoint; the MCP list_classes tool mirrors it.
    const scopeParam = (q.get('scope') as 'app' | 'all' | 'loader' | null) || 'app';
    const classification = classifyClasses(session.jar);
    const scopedEntries = filterByScope(session.jar.classEntries, classification, scopeParam);
    let names = scopedEntries.map((e) => pathToClassName(e.path));
    if (pattern) {
      const p = pattern.toLowerCase();
      names = names.filter((n) => n.toLowerCase().includes(p));
    }
    names.sort();
    const total = names.length;
    const slice = names.slice(offset, offset + Math.min(limit, 500));
    return sendJson(req, res, 200, {
      items: slice.map((name) => ({ name, kind: 'class' })),
      scope: {
        requested: scopeParam,
        is_spring_boot: classification.isSpringBoot,
        has_nested: classification.hasNested,
        total_in_scope: total,
        total_in_jar: session.jar.classEntries.length,
        app_classes: classification.counts.app,
        lib_classes: classification.counts.lib,
        loader_classes: classification.counts.loader,
      },
      page: { offset, limit, total },
    });
  }

  // ---- /entries (all archive entries: classes + resources, with full paths + sizes) ----
  if (sub === '/entries' && method === 'GET') {
    const offset = parseInt(q.get('offset') || '0', 10);
    const limit = parseInt(q.get('limit') || '5000', 10);
    const all = session.jar.entries
      // Skip directory entries: fflate surfaces folder paths as zero-byte entries.
      // Real files always have content; folder markers have 0 bytes and end with '/'.
      .filter((e) => e.bytes.byteLength > 0 || !e.path.endsWith('/'))
      .map((e) => ({
        path: e.path,
        // "com/example/Foo.class" -> kind "class"; "META-INF/MANIFEST.MF" -> kind "resource"
        kind: /\.class$/i.test(e.path) ? 'class' : 'resource',
        // dotted name for .class files (for the decompile API); null for resources
        class_name: /\.class$/i.test(e.path) ? e.path.replace(/\.class$/i, '').replace(/\//g, '.') : null,
        size: e.bytes.byteLength,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const total = all.length;
    const slice = all.slice(offset, offset + Math.min(limit, 50000));
    return sendJson(req, res, 200, {
      items: slice,
      page: { offset, limit, total },
    });
  }

  // ---- /resource (view a non-class file's contents, e.g. MANIFEST.MF) ----
  if (sub === '/resource' && method === 'GET') {
    const rpath = q.get('path') || '';
    if (!rpath) return sendError(req, res, 400, 'missing ?path=');
    const entry = session.jar.entries.find((e) => e.path === rpath);
    if (!entry) return sendError(req, res, 404, `resource not found: ${rpath}`);
    // Decode as UTF-8 text; for binary resources, return base64.
    const isText = /\.(MF|mf|properties|txt|xml|html|css|js|json|yaml|yml|toml|csv|md|java|kt|txt|cfg|conf|ini|sql)$/i.test(rpath)
      || entry.bytes.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127));
    if (isText) {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(entry.bytes);
      return sendJson(req, res, 200, { path: rpath, kind: 'text', size: entry.bytes.byteLength, content: text });
    } else {
      const b64 = Buffer.from(entry.bytes).toString('base64');
      return sendJson(req, res, 200, { path: rpath, kind: 'base64', size: entry.bytes.byteLength, content: b64 });
    }
  }

  // All remaining /api/sessions/:id/* endpoints take ?class= as a query param.
  const className = q.get('class') || '';

  if (sub === '/class-info' && method === 'GET') {
    if (!className) return sendError(req, res, 400, 'missing ?class=');
    const cf = getClassFile(session, className);
    if (!cf) return sendError(req, res, 404, `class not found: ${className}`);
    const { fields, methods } = listMembers(cf);
    let inner = [];
    for (const a of cf.attributes) {
      if (utf8(cf, a.attribute_name_index) === 'InnerClasses') {
        inner = (a.classes || []).map((c: any) => classNameOf(cf, c.inner_class_info_index)).filter(Boolean);
      }
    }
    return sendJson(req, res, 200, {
      name: classNameOf(cf, cf.this_class),
      modifiers: modifierNames(cf.access_flags),
      super_name: classNameOf(cf, cf.super_class),
      interfaces: cf.interfaces.map((i: number) => classNameOf(cf, i)),
      java: { major: cf.major_version, minor: cf.minor_version },
      inner_classes: inner,
      fields, methods,
    });
  }

  if (sub === '/bytecode' && method === 'GET') {
    if (!className) return sendError(req, res, 400, 'missing ?class=');
    const cf = getClassFile(session, className);
    if (!cf) return sendError(req, res, 404, `class not found: ${className}`);
    const methodName = q.get('method') || undefined;
    if (methodName) {
      const bc = formatBytecode(cf, methodName);
      if (!bc) return sendError(req, res, 404, `method not found or has no code: ${methodName}`);
      return sendJson(req, res, 200, {
        class_name: className,
        method_name: methodName,
        header: bc.header,
        stack: bc.stack,
        locals: bc.locals,
        lines: bc.lines.map((l) => ({
          offset: l.offset,
          instruction: `${String(l.offset).padStart(5)}: ${l.mnemonic}${l.operands.length ? ' ' + JSON.stringify(l.operands) : ''}`,
        })),
      });
    }
    // All methods summary.
    const out = [];
    for (const mm of cf.methods) {
      const nm = utf8(cf, mm.name_index);
      const bc = formatBytecode(cf, nm);
      if (bc) {
        out.push({
          method_name: nm,
          descriptor: utf8(cf, mm.descriptor_index),
          stack: bc.stack,
          locals: bc.locals,
          line_count: bc.lines.length,
        });
      }
    }
    return sendJson(req, res, 200, { class_name: className, methods: out });
  }

  if (sub === '/decompile' && method === 'GET') {
    if (!className) return sendError(req, res, 400, 'missing ?class=');
    const methodName = q.get('method') || undefined;
    const engine = (q.get('engine') as Engine | null) || undefined;
    // v2 parity: line-based pagination of the decompiled source.
    // max_lines caps how many lines to return; offset starts from a line number.
    // When max_lines is set, the response includes page metadata + next_offset.
    const maxLines = q.get('max_lines') ? parseInt(q.get('max_lines')!, 10) : undefined;
    const lineOffset = q.get('offset') ? parseInt(q.get('offset')!, 10) : 0;
    try {
      const res0 = await decompile(session, className, {
        method_name: methodName,
        engine: engine,
      });
      // If no pagination requested, return full source as-is.
      if (!maxLines) return sendJson(req, res, 200, res0);
      const allLines = res0.source.split('\n');
      const totalLines = allLines.length;
      const start = Math.max(0, lineOffset);
      const slice = allLines.slice(start, start + maxLines);
      const hasMore = start + maxLines < totalLines;
      return sendJson(req, res, 200, {
        ...res0,
        source: slice.join('\n'),
        page: {
          offset: start,
          limit: maxLines,
          total: totalLines,
          next_offset: hasMore ? start + maxLines : null,
        },
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  // Decompile top-level classes and return the concatenated Java source as a
  // single text/plain document. Inner classes (Foo$Bar.class) are skipped here
  // — the decompile() call for their parent already bundles and inlines them.
  //
  // ★ Scope handling: for Spring Boot fat JARs (and plain JARs with bundled
  //   nested archives), the default ?scope=app decompiles ONLY the user's own
  //   application code — skipping BOOT-INF/lib/*.jar deps, the Spring Boot
  //   loader, and any other classes inside nested archives. Pass ?scope=all to
  //   force-decompile everything (the old behavior).
  if (sub === '/decompile-all' && method === 'GET') {
    const engine = (q.get('engine') as Engine | null) || undefined;
    const scopeParam = (q.get('scope') as 'app' | 'all' | 'loader' | null) || 'app';
    const classification = classifyClasses(session.jar);
    const scopedEntries = filterByScope(session.jar.classEntries, classification, scopeParam)
      .filter((e) => !e.path.includes('$'));
    const topClasses = scopedEntries.map((e) => pathToClassName(e.path)).sort();
    const skipped = session.jar.classEntries.length - scopedEntries.length - session.jar.classEntries.filter(e => e.path.includes('$')).length;
    try {
      const parts: string[] = [];
      const scopeNote = scopeParam === 'all' ? '(all classes incl. dependencies)' :
        classification.isSpringBoot ? '(app code only — Spring Boot deps & loader skipped)' :
        classification.hasNested ? '(app code only — nested dependency JARs skipped)' : '';
      const header = `// Decompiled from ${session.jar.filename} using ${engine || 'vineflower (auto)'}\n// ${topClasses.length} top-level class(es) ${scopeNote}${skipped > 0 ? ` (${skipped} skipped)` : ''}\n// Generated by jdec-local\n\n`;
      parts.push(header);
      let okCount = 0;
      let errCount = 0;
      for (const cn of topClasses) {
        try {
          const r = await decompile(session, cn, { engine });
          parts.push(`/****** ${cn} ******/\n\n${r.source}\n\n`);
          okCount++;
        } catch {
          parts.push(`/****** ${cn} — DECOMPILATION FAILED ******/\n\n\n`);
          errCount++;
        }
      }
      const trailer = `\n// ---- end of output (${okCount} succeeded, ${errCount} failed) ----\n`;
      parts.push(trailer);
      const text = parts.join('');
      return send(req, res, 200, text, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="${(session.jar.filename || 'sources').replace(/\.jar$/i, '')}-sources.java"`,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  // Decompile top-level classes and package the sources as a ZIP. Each class
  // becomes a .java file at its package path (com/example/Foo.java). Inner
  // classes are auto-bundled into their parent's .java by the decompiler.
  // ★ Each class goes through the full fallback chain (vineflower→cfr→procyon→fernflower).
  // ★ Scope handling (same as /decompile-all): default ?scope=app decompiles
  //   ONLY the user's application code. For Spring Boot fat JARs this means
  //   BOOT-INF/classes/** only — BOOT-INF/lib/*.jar deps and the Spring Boot
  //   loader are skipped. For plain JARs with bundled nested archives, classes
  //   inside those nested archives are skipped. Pass ?scope=all to get
  //   everything (old behavior).
  if (sub === '/decompile-zip' && method === 'GET') {
    const engine = (q.get('engine') as Engine | null) || undefined;
    const scopeParam = (q.get('scope') as 'app' | 'all' | 'loader' | null) || 'app';
    const classification = classifyClasses(session.jar);
    const scopedEntries = filterByScope(session.jar.classEntries, classification, scopeParam)
      .filter((e) => !e.path.includes('$'));
    const topClasses = scopedEntries.map((e) => pathToClassName(e.path)).sort();
    const totalClasses = session.jar.classEntries.filter(e => !e.path.includes('$')).length;
    const skippedCount = totalClasses - topClasses.length;
    try {
      const files: Record<string, Uint8Array> = {};
      let okCount = 0;
      let errCount = 0;
      const engineUsage = new Map<string, number>(); // engine → classes decompiled by it
      const failList: string[] = [];
      for (const cn of topClasses) {
        // Compute the .java output path. For Spring Boot app classes the entry
        // path is "BOOT-INF/classes/com/example/App.class" — we strip the
        // "BOOT-INF/classes/" prefix so the output lands at the real package
        // path (com/example/App.java), making the ZIP directly usable for
        // compilation. For all other classes we use the path as-is minus .class.
        let javaPath: string;
        const entry = session.classEntryIndex.get(cn);
        if (entry && entry.path.startsWith('BOOT-INF/classes/')) {
          javaPath = entry.path.slice('BOOT-INF/classes/'.length).replace(/\.class$/i, '.java');
        } else {
          javaPath = cn.replace(/\./g, '/') + '.java';
        }
        try {
          // decompile() has built-in fallback: vineflower→cfr→procyon→fernflower.
          // If the requested engine fails, it automatically tries the next.
          const r = await decompile(session, cn, { engine });
          // Prepend a comment header showing which engine(s) were tried
          const attemptsInfo = r.attempts.map(a => `${a.engine}:${a.ok}${a.error ? '(' + a.error + ')' : ''}`).join(' → ');
          const header = `/* Decompiled by ${r.engine}${r.cached ? ' (cached)' : ''} — attempts: ${attemptsInfo} */\n`;
          files[javaPath] = new TextEncoder().encode(header + r.source);
          okCount++;
          engineUsage.set(r.engine, (engineUsage.get(r.engine) || 0) + 1);
        } catch {
          files[javaPath] = new TextEncoder().encode(`// DECOMPILATION FAILED for ${cn} — all engines exhausted\n`);
          errCount++;
          failList.push(cn);
        }
      }
      // Build a manifest with engine usage stats + scope info
      const engineStats = Array.from(engineUsage.entries()).map(([e, n]) => `#   ${e}: ${n} class(es)`).join('\n');
      const failSection = failList.length ? `\n# Failed (${failList.length}):\n${failList.map(f => `#   ${f}`).join('\n')}` : '';
      const scopeLine = scopeParam === 'all' ? 'all classes (including dependencies)' :
        classification.isSpringBoot ? `app code only (Spring Boot: BOOT-INF/classes/** — ${classification.counts.lib} lib + ${classification.counts.loader} loader classes skipped)` :
        classification.hasNested ? `app code only (${classification.counts.lib} classes in nested dependency archives skipped)` :
        'all classes (no nested archives detected)';
      const manifest = `# Decompiled from ${session.jar.filename}\n# Engine: ${engine || 'vineflower (auto)'}\n# Scope: ${scopeLine}\n# Classes: ${topClasses.length} (${okCount} succeeded, ${errCount} failed)${skippedCount > 0 ? `, ${skippedCount} skipped` : ''}\n# Engine fallback chain used:\n${engineStats}${failSection}\n# Generated by jdec-local\n`;
      files['_MANIFEST.txt'] = new TextEncoder().encode(manifest);

      const zipBytes = zipSync(files, { level: 6 });
      const fn = (session.jar.filename || 'app.jar').replace(/\.(jar|war|ear|zip|jmod)$/i, '') + '-sources.zip';
      return send(req, res, 200, Buffer.from(zipBytes), {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${fn}"`,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  if (sub === '/search-strings' && method === 'GET') {
    const needle = q.get('q') || '';
    if (!needle) return sendError(req, res, 400, 'missing ?q=');
    const offset = parseInt(q.get('offset') || '0', 10);
    const limit = Math.min(parseInt(q.get('limit') || '100', 10), 500);
    const needleLc = needle.toLowerCase();
    const items = [];
    const perClassCap = 30;
    outer: for (const entry of session.jar.classEntries) {
      const name = pathToClassName(entry.path);
      const cf = getClassFile(session, name);
      if (!cf) continue;
      let hitsThisClass = 0;
      for (const { index, value } of iterStrings(cf)) {
        if (value.length === 0 || value.length > 4096) continue;
        if (value.toLowerCase().includes(needleLc)) {
          items.push({
            class_name: name, index,
            preview: value.length > 160 ? value.slice(0, 160) + '\u2026' : value,
            value,
            tags: classify(value),
          });
          hitsThisClass++;
          if (items.length >= offset + limit) break outer;
          if (hitsThisClass >= perClassCap) break;
        }
      }
    }
    const total = items.length;
    const page = items.slice(offset, offset + limit);
    return sendJson(req, res, 200, {
      items: page,
      page: { offset, limit, total, next_offset: offset + limit < total ? offset + limit : null },
    });
  }

  // ---- /search-symbols (v2 /symbols parity: search classes/methods/fields) ----
  if (sub === '/search-symbols' && method === 'GET') {
    const query = q.get('q') || '';
    if (!query) return sendError(req, res, 400, 'missing ?q=');
    const kind = (q.get('kind') as 'class' | 'method' | 'field' | null) || undefined;
    const offset = parseInt(q.get('offset') || '0', 10);
    const limit = Math.min(parseInt(q.get('limit') || '100', 10), 500);
    try {
      const result = searchSymbols(session, query, { kind, offset, limit });
      return sendJson(req, res, 200, {
        items: result.items,
        page: {
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          next_offset: result.offset + result.limit < result.total ? result.offset + result.limit : null,
        },
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  // ---- /list-strings (v2 /strings parity: enumerate ALL string constants) ----
  if (sub === '/list-strings' && method === 'GET') {
    const offset = parseInt(q.get('offset') || '0', 10);
    const limit = Math.min(parseInt(q.get('limit') || '500', 10), 5000);
    const tag = q.get('tag') || undefined;
    try {
      const result = listStrings(session, { offset, limit, tag });
      return sendJson(req, res, 200, {
        items: result.items,
        page: {
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          next_offset: result.offset + result.limit < result.total ? result.offset + result.limit : null,
        },
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  if (sub === '/find-references' && method === 'GET') {
    const targetClass = q.get('class') || '';
    if (!targetClass) return sendError(req, res, 400, 'missing ?class=');
    const target = {
      class_name: targetClass,
      method_name: q.get('method') || undefined,
      method_descriptor: q.get('descriptor') || undefined,
      field_name: q.get('field') || undefined,
    };
    try {
      const hits = findReferences(session, target);
      return sendJson(req, res, 200, { target, count: hits.length, hits });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  if (sub === '/external-refs' && method === 'GET') {
    const scoping = q.get('class') || undefined;
    try {
      const refs = externalReferences(session, scoping);
      return sendJson(req, res, 200, {
        scope: scoping || '(whole JAR)',
        total_unique_owners: refs.length,
        by_category: {
          jdk: refs.filter((r) => r.category === 'jdk').length,
          thirdparty: refs.filter((r) => r.category === 'thirdparty').length,
        },
        refs,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  if (sub === '/static-initializers' && method === 'GET') {
    try {
      const inits = listStaticInitializers(session);
      return sendJson(req, res, 200, {
        count: inits.length,
        dangerous_count: inits.filter((i) => i.tags.length > 0).length,
        inits,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  if (sub === '/reachability' && method === 'GET') {
    const entryClass = q.get('class') || '';
    const entryMethod = q.get('method') || '';
    if (!entryClass || !entryMethod) return sendError(req, res, 400, 'missing ?class= and/or ?method=');
    try {
      const r = reachability(session, entryClass, entryMethod, {
        entry_descriptor: q.get('desc') || undefined,
      });
      return sendJson(req, res, 200, {
        entry: r.entry,
        reachable_count: r.reachable.length,
        reachable: r.reachable,
        unreachable_in_entry_class: r.unreachable_in_entry_class,
        has_cycles: r.has_cycles,
        edges_explored: r.edges_explored,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  // ---- /constant-pool (dump the raw constant pool for the CP viewer) ----
  if (sub === '/constant-pool' && method === 'GET') {
    if (!className) return sendError(req, res, 400, 'missing ?class=');
    try {
      const cf = getClassFile(session, className);
      if (!cf) return sendError(req, res, 404, `class not found: ${className}`);
      const entries = dumpConstantPool(cf);
      return sendJson(req, res, 200, {
        class_name: className,
        count: entries.length,
        entries,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  // ---- /edit-string (JAR String Editor: modify a CONSTANT_String) ----
  if (sub === '/edit-string' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const cpIndex = body.cp_index as number;
      const newValue = body.new_value as string;
      const classPath = body.path as string;

      if (!classPath) return sendError(req, res, 400, 'missing "path" in body');
      if (typeof cpIndex !== 'number') return sendError(req, res, 400, 'missing "cp_index" in body');
      if (newValue === undefined) return sendError(req, res, 400, 'missing "new_value" in body');

      // Find the entry — check pending edits first, then original
      let classBytes = session.edits.get(classPath);
      if (!classBytes) {
        const entry = session.jar.entries.find((e) => e.path === classPath);
        if (!entry) return sendError(req, res, 404, `entry not found: ${classPath}`);
        classBytes = entry.bytes;
      }

      // Determine if cp_index is a CONSTANT_String or CONSTANT_Utf8, and edit accordingly.
      // - String (tag=8): use copy-on-write (appends new Utf8, redirects String) — safe for shared Utf8
      // - Utf8 (tag=1): use direct replacement — modifies in-place (all refs see new value)
      const scan = scanConstantPool(classBytes);
      const cpEntry = scan.entries.get(cpIndex);
      if (!cpEntry) return sendError(req, res, 400, `CP entry #${cpIndex} not found`);

      let result;
      if (cpEntry.tag === 8) {
        // CONSTANT_String — copy-on-write edit
        result = editStringConstant(classBytes, cpIndex, newValue);
      } else if (cpEntry.tag === 1) {
        // CONSTANT_Utf8 — direct replacement
        result = editUtf8Direct(classBytes, cpIndex, newValue);
      } else {
        return sendError(req, res, 400, `CP entry #${cpIndex} is tag ${cpEntry.tag} (${TAG_NAMES[cpEntry.tag] ?? '?'}), not a String or Utf8`);
      }

      // Store the modified bytes in the session's edit map
      session.edits.set(classPath, result.bytes);

      return sendJson(req, res, 200, {
        ok: true,
        path: classPath,
        cp_index: cpIndex,
        encoded_length: result.bytes.length,
        pending_edits: session.edits.size,
      });
    } catch (e) {
      return sendError(req, res, 400, (e as Error).message);
    }
  }

  // ---- /list-edits (show pending string edits) ----
  if (sub === '/list-edits' && method === 'GET') {
    const edits = Array.from(session.edits.entries()).map(([path, bytes]) => ({
      path,
      modified_size: bytes.byteLength,
    }));
    return sendJson(req, res, 200, { count: edits.length, edits });
  }

  // ---- /clear-edits (discard all pending string edits) ----
  if (sub === '/clear-edits' && method === 'POST') {
    const count = session.edits.size;
    session.edits.clear();
    return sendJson(req, res, 200, { ok: true, cleared: count });
  }

  // ---- /download-jar (repack with edits + signature removal) ----
  if (sub === '/download-jar' && method === 'GET') {
    try {
      const jarBytes = repackJar(
        session.jar.entries.map((e) => ({ path: e.path, bytes: e.bytes })),
        { modifications: session.edits, removeSignatures: true },
      );
      const fn = (session.jar.filename || 'app.jar').replace(/\.(jar|war|ear|zip|jmod)$/i, '') + '-edited.jar';
      return send(req, res, 200, Buffer.from(jarBytes), {
        'content-type': 'application/java-archive',
        'content-disposition': `attachment; filename="${fn}"`,
      });
    } catch (e) {
      return sendError(req, res, 500, (e as Error).message);
    }
  }

  return notFound(req, res);
}

function sessionSummary(session: JarSession) {
  const names = listClassNames(session);
  const packages = new Set<string>();
  for (const n of names) packages.add(n.includes('.') ? n.slice(0, n.lastIndexOf('.')) : '');
  const majorToJava = (m: number) => (m > 0 ? `Java ${Math.max(1, m - 44)}` : null);
  // Classify classes into app/lib/loader buckets — used by /decompile-zip and
  // /decompile-all to default to "app code only" for source exports, and
  // surfaced to the UI so users see how many deps are bundled.
  const scopeClass = classifyClasses(session.jar);
  return {
    jar_id: session.id,
    filename: session.jar.filename,
    path: session.path,
    class_count: names.length,
    package_count: packages.size,
    nested_jars: session.jar.nestedJars.length,
    total_uncompressed_bytes: session.jar.totalBytes,
    // Scope classification — how source-export filters classes
    source_scope: {
      is_spring_boot: scopeClass.isSpringBoot,
      has_nested: scopeClass.hasNested,
      app_classes: scopeClass.counts.app,
      lib_classes: scopeClass.counts.lib,
      loader_classes: scopeClass.counts.loader,
      default_scope: 'app',
    },
    // v2 parity: coverage metadata
    coverage: {
      multi_release_skipped: session.jar.multiReleaseSkipped,
      unreadable_classes: session.jar.unreadableClasses,
      is_multi_release: session.jar.multiReleaseSkipped > 0,
    },
    // v2 parity: Java version range from class-file major_version
    java_version: {
      min_major: session.jar.minMajor || null,
      max_major: session.jar.maxMajor || null,
      min_java: majorToJava(session.jar.minMajor),
      max_java: majorToJava(session.jar.maxMajor),
    },
  };
}

function classify(s: string): string[] {
  const tags = [];
  if (/^https?:\/\//i.test(s)) tags.push('url');
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(s)) tags.push('ip');
  if (/^[A-Za-z0-9+/]{20,}={0,2}$/.test(s) && s.length % 4 === 0) tags.push('base64');
  if (/^[A-Za-z0-9_-]{32,}$/.test(s)) tags.push('token');
  if (/^(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/.test(s)) tags.push('path');
  return tags;
}

// ---------------------------------------------------------------------------
// Static file serving
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(req: Req, res: Res, url: URL, publicDir: string) {
  let rel = url.pathname;
  if (rel === '/' || rel === '') rel = '/index.html';
  // prevent path traversal
  const clean = rel.split('/').filter((p) => p && p !== '..' && p !== '.').join('/');
  const filePath = join(publicDir, clean);
  if (!filePath.startsWith(publicDir)) return sendError(req, res, 403, 'forbidden');
  try {
    const st = await stat(filePath);
    if (st.isDirectory()) return notFound(req, res);
    const body = await readFile(filePath);
    const ct = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
    return send(req, res, 200, body, { 'content-type': ct });
  } catch {
    return notFound(req, res);
  }
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

export function createWebServer(opts: { publicDir?: string; onReady?: () => void } = {}) {
  const pub = opts.publicDir || resolvePublicDir();
  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'content-type',
      });
      res.end();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendError(req, res, 400, 'invalid url');
    }
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await serveStatic(req, res, url, pub);
      }
    } catch (e) {
      if (!res.headersSent) sendError(req, res, 500, (e as Error).message);
    }
  });
  return server;
}

export function startWebServer(port = DEFAULT_PORT, host = '127.0.0.1') {
  const server = createWebServer();
  server.listen(port, host, () => {
    const pub = resolvePublicDir();
    const bound = server.address();
    const realPort = typeof bound === 'object' && bound ? bound.port : port;
    console.error(`[jdec-local] Web UI:  http://${host}:${realPort}`);
    console.error(`[jdec-local] serving public from: ${pub}`);
    console.error(`[jdec-local] engines dir: ${ENGINES_DIR}`);
    console.error(`[jdec-local] installed engines: ${availableEngines().join(', ') || '(none)'}`);
  });
  return server;
}
