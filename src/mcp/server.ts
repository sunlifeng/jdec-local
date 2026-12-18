import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  openJar,
  getSession,
  closeJar,
  listClassNames,
  getClassFile,
  listSessions,
} from '../sessions.js';
import {
  className as classNameOf,
  listMembers,
  utf8,
  formatBytecode,
  iterStrings,
  modifierNames,
} from '../classfile.js';
import { decompile, ENGINES_DIR, type Engine, availableEngines, engineVersion, ALL_ENGINES, hasEngine } from '../decompile.js';
import {
  findReferences,
  externalReferences,
  listStaticInitializers,
  reachability,
  searchSymbols,
  listStrings,
} from '../analysis.js';
import { pathToClassName } from '../jar.js';
import { ConstantType } from 'java-class-tools';

type ToolResult = { content: Array<{ type: 'text'; text: string }> };

function json(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}
function text(s: string): ToolResult {
  return { content: [{ type: 'text', text: s }] };
}
function error(s: string): ToolResult {
  return { content: [{ type: 'text' as const, text: `Error: ${s}` }] };
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: 'jdec-local',
    version: '0.1.0',
  });

  // ---- open_jar -----------------------------------------------------------
  server.tool(
    'open_jar',
    'Open a local JAR/.class file by path. Returns a session id and a package/class summary. Nothing is uploaded; the file stays on this machine.',
    {
      path: z.string().describe('Absolute or relative path to a .jar (or .class) file on this machine.'),
    },
    async ({ path }) => {
      try {
        const session = await openJar(path);
        const names = listClassNames(session);
        const packages = new Set<string>();
        for (const n of names) {
          packages.add(n.includes('.') ? n.slice(0, n.lastIndexOf('.')) : '');
        }
        let minMajor = Infinity;
        let maxMajor = 0;
        let unreadable = 0;
        // Sample up to 400 classes for version range (cheap, avoids parsing huge jars fully).
        for (const entry of session.jar.classEntries.slice(0, 400)) {
          const cf = getClassFile(session, pathToClassName(entry.path));
          if (!cf) {
            unreadable++;
            continue;
          }
          minMajor = Math.min(minMajor, cf.major_version);
          maxMajor = Math.max(maxMajor, cf.major_version);
        }
        return json({
          jar_id: session.id,
          filename: session.jar.filename,
          path: session.path,
          class_count: names.length,
          package_count: packages.size,
          java: {
            min_major: minMajor === Infinity ? null : minMajor,
            max_major: maxMajor || null,
          },
          coverage: {
            nested_jars: session.jar.nestedJars.length,
            unreadable_classes: unreadable,
          },
          total_uncompressed_bytes: session.jar.totalBytes,
          expires_at: null,
        });
      } catch (e) {
        return error((e as Error).message);
      }
    },
  );

  // ---- list_classes -------------------------------------------------------
  server.tool(
    'list_classes',
    'List classes in an opened JAR, with optional substring pattern filter and pagination.',
    {
      jar_id: z.string(),
      pattern: z.string().optional().describe('Case-insensitive substring to filter class names.'),
      offset: z.number().int().nonnegative().optional().default(0),
      limit: z.number().int().positive().max(500).optional().default(100),
    },
    async ({ jar_id, pattern, offset, limit }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found; call open_jar first');
      let names = listClassNames(session);
      if (pattern) {
        const p = pattern.toLowerCase();
        names = names.filter((n) => n.toLowerCase().includes(p));
      }
      const total = names.length;
      const slice = names.slice(offset as number, (offset as number) + (limit as number));
      return json({
        items: slice.map((name) => ({ name, kind: 'class' })),
        page: {
          offset: offset as number,
          limit: limit as number,
          total,
          next_offset: (offset as number) + slice.length < total ? (offset as number) + (limit as number) : null,
        },
      });
    },
  );

  // ---- class_info ---------------------------------------------------------
  server.tool(
    'class_info',
    'Inspect a class: access flags, superclass, interfaces, Java version, inner classes, fields and methods with descriptors.',
    {
      jar_id: z.string(),
      class_name: z.string(),
    },
    async ({ jar_id, class_name }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      const cf = getClassFile(session, class_name);
      if (!cf) return error(`class not found: ${class_name}`);
      const { fields, methods } = listMembers(cf);

      let inner: string[] = [];
      for (const a of cf.attributes) {
        if (utf8(cf, a.attribute_name_index) === 'InnerClasses') {
          inner = (a.classes ?? [])
            .map((c: any) => classNameOf(cf, c.inner_class_info_index))
            .filter(Boolean);
        }
      }

      return json({
        name: classNameOf(cf, cf.this_class),
        modifiers: modifierNames(cf.access_flags),
        super_name: classNameOf(cf, cf.super_class),
        interfaces: cf.interfaces.map((i: number) => classNameOf(cf, i)),
        java: { major: cf.major_version, minor: cf.minor_version },
        field_count: fields.length,
        method_count: methods.length,
        inner_classes: inner,
        members: [...fields, ...methods],
      });
    },
  );

  // ---- search_strings -----------------------------------------------------
  server.tool(
    'search_strings',
    'Search string constants across all classes in the JAR. Runs locally (free). Results are tagged (url/ip/base64/token/path) with short previews.',
    {
      jar_id: z.string(),
      q: z.string(),
      limit: z.number().int().positive().max(500).optional().default(50),
    },
    async ({ jar_id, q, limit }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      const needle = q.toLowerCase();
      const items: Array<Record<string, unknown>> = [];
      const limitN = limit as number;
      const perClassCap = 20;

      outer: for (const entry of session.jar.classEntries) {
        const name = pathToClassName(entry.path);
        const cf = getClassFile(session, name);
        if (!cf) continue;
        let hitsThisClass = 0;
        for (const { index, value } of iterStrings(cf)) {
          if (value.length === 0 || value.length > 4096) continue;
          if (value.toLowerCase().includes(needle)) {
            items.push({
              class_name: name,
              index,
              preview: value.length > 120 ? value.slice(0, 120) + '\u2026' : value,
              truncated: value.length > 120,
              tags: classify(value),
            });
            hitsThisClass++;
            if (items.length >= limitN) break outer;
            if (hitsThisClass >= perClassCap) break;
          }
        }
      }
      return json({
        items,
        page: { limit: limitN, total: items.length, next_offset: null },
      });
    },
  );

  // ---- get_bytecode -------------------------------------------------------
  server.tool(
    'get_bytecode',
    "Disassemble a method's bytecode (JVM instructions) locally — free. Pass method_name for one method, omit it for all methods.",
    {
      jar_id: z.string(),
      class_name: z.string(),
      method_name: z.string().optional(),
    },
    async ({ jar_id, class_name, method_name }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      const cf = getClassFile(session, class_name);
      if (!cf) return error(`class not found: ${class_name}`);

      if (method_name) {
        const bc = formatBytecode(cf, method_name);
        if (!bc) return error(`method not found or has no code attribute: ${method_name}`);
        return json({
          class_name,
          method_name,
          header: bc.header,
          stack: bc.stack,
          locals: bc.locals,
          lines: bc.lines.map((l) => ({
            offset: l.offset,
            instruction: `${String(l.offset).padStart(5)}: ${l.mnemonic}${l.operands.length ? ' ' + JSON.stringify(l.operands) : ''}`,
          })),
        });
      }

      const out: unknown[] = [];
      for (const m of cf.methods) {
        const nm = utf8(cf, m.name_index);
        const bc = formatBytecode(cf, nm);
        if (bc) {
          out.push({
            method_name: nm,
            descriptor: utf8(cf, m.descriptor_index),
            stack: bc.stack,
            locals: bc.locals,
            line_count: bc.lines.length,
          });
        }
      }
      return json({ class_name, methods: out });
    },
  );

  // ---- decompile ----------------------------------------------------------
  server.tool(
    'decompile',
    'Decompile a class (or a single method) to Java source. Defaults to Vineflower with automatic fallback to CFR, Procyon, and Fernflower if the primary engine fails. Runs locally — no upload, no quota.',
    {
      jar_id: z.string(),
      class_name: z.string(),
      method_name: z.string().optional().describe('Slice to a single method (extracted from the decompiled class source).'),
      engine: z.enum(['vineflower', 'cfr', 'procyon', 'fernflower'] as const).optional().describe('Preferred decompiler engine. If it fails, fallback engines are tried automatically.'),
    },
    async ({ jar_id, class_name, method_name, engine }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      try {
        const res = await decompile(session, class_name, {
          method_name,
          engine: engine as Engine | undefined,
        });
        const attemptStr = res.attempts.map((a) => `${a.engine}:${a.ok ? 'ok' : 'fail'}`).join(', ');
        const prefix = `// engine: ${res.engine}${res.cached ? ' (cached)' : ''}${method_name ? ` · ${class_name}.${method_name}` : ` · ${class_name}`}\n// attempts: ${attemptStr}\n`;
        return text(prefix + res.source);
      } catch (e) {
        return error((e as Error).message);
      }
    },
  );

  // ---- find_references -----------------------------------------------------
  server.tool(
    'find_references',
    'Reverse-lookup: find every site in the JAR that references a given class, method, or field. Scans bytecode (INVOKE*, GET/PUTFIELD, NEW, CHECKCAST, etc.) and structural attributes (exception tables, InnerClasses). Pure-local, free. Pass just class_name for every mention of the class; add method_name or field_name for targeted call/read/write sites.',
    {
      jar_id: z.string(),
      class_name: z.string().describe('Target class (dotted or internal name).'),
      method_name: z.string().optional().describe('Restrict to call sites of this method.'),
      method_descriptor: z.string().optional().describe('Optional descriptor to disambiguate overloads, e.g. "(Ljava/lang/String;)V".'),
      field_name: z.string().optional().describe('Restrict to read/write sites of this field.'),
    },
    async ({ jar_id, class_name, method_name, method_descriptor, field_name }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      try {
        const hits = findReferences(session, { class_name, method_name, method_descriptor, field_name });
        return json({
          target: { class_name, method_name, method_descriptor, field_name },
          count: hits.length,
          hits,
        });
      } catch (e) {
        return error((e as Error).message);
      }
    },
  );

  // ---- external_refs -------------------------------------------------------
  server.tool(
    'external_refs',
    'List classes referenced from the JAR that are NOT defined inside the JAR — the dependency surface. Omit class_name to scan the whole archive; pass it to scope to one class. Each result is tagged jdk vs thirdparty and lists which in-JAR classes reference it. Use this to surface third-party deps, sun.misc.Unsafe usage, hidden JNI loads, etc.',
    {
      jar_id: z.string(),
      class_name: z.string().optional().describe('Scope to one class. Omit to scan the whole JAR.'),
    },
    async ({ jar_id, class_name }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      try {
        const refs = externalReferences(session, class_name);
        const byCategory = {
          jdk: refs.filter((r) => r.category === 'jdk').length,
          thirdparty: refs.filter((r) => r.category === 'thirdparty').length,
        };
        return json({
          scope: class_name ?? '(whole JAR)',
          total_unique_owners: refs.length,
          by_category: byCategory,
          refs,
        });
      } catch (e) {
        return error((e as Error).message);
      }
    },
  );

  // ---- list_static_initializers -------------------------------------------
  server.tool(
    'list_static_initializers',
    'SECURITY-RELEVANT: list every class with a <clinit> (static initializer). Static initializers run on class load — a malicious JAR executes code merely by being on the classpath, even if no method is explicitly called. Each result is flagged with subprocess-launch (Runtime.exec / ProcessBuilder.start) and native-load (System.loadLibrary / System.load) tags and shows the method calls made from the initializer.',
    {
      jar_id: z.string(),
    },
    async ({ jar_id }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      try {
        const inits = listStaticInitializers(session);
        const dangerous = inits.filter((i) => i.tags.length > 0);
        return json({
          count: inits.length,
          dangerous_count: dangerous.length,
          inits,
        });
      } catch (e) {
        return error((e as Error).message);
      }
    },
  );

  // ---- reachability --------------------------------------------------------
  server.tool(
    'reachability',
    'Build the within-JAR call graph and traverse (BFS) from an entry method. Returns every reachable class+method (including <clinit> inflation on first touch), unreachable same-class siblings (rough dead-code hint), and cycle detection. Edges = INVOKE{VIRTUAL,SPECIAL,STATIC,INTERFACE} + INVOKEDYNAMIC, restricted to owners defined inside the JAR.',
    {
      jar_id: z.string(),
      class_name: z.string().describe('Entry class (dotted or internal).'),
      method_name: z.string().describe('Entry method name (e.g. "main" or "<init>").'),
      entry_descriptor: z.string().optional().describe('Optional descriptor to disambiguate overloads.'),
    },
    async ({ jar_id, class_name, method_name, entry_descriptor }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      try {
        const r = reachability(session, class_name, method_name, { entry_descriptor });
        return json({
          entry: r.entry,
          reachable_count: r.reachable.length,
          reachable: r.reachable,
          unreachable_in_entry_class: r.unreachable_in_entry_class,
          has_cycles: r.has_cycles,
          edges_explored: r.edges_explored,
        });
      } catch (e) {
        return error((e as Error).message);
      }
    },
  );

  // ---- get_usage ----------------------------------------------------------
  server.tool(
    'get_usage',
    'Show local engine status (which decompiler jars are installed) and open sessions. There is no monthly quota — everything runs on this machine.',
    {},
    async () => {
      return json({
        mode: 'local',
        quota: { decompilations: 'unlimited (local)', rate_limit: 'none', jar_size_limit: 'none (memory permitting)' },
        engines: ALL_ENGINES.map((e) => ({
          engine: e,
          version: engineVersion(e),
          installed: hasEngine(e),
        })),
        fallback_order: ALL_ENGINES.join(' → '),
        open_sessions: listSessions().map((s) => ({
          jar_id: s.id,
          filename: s.jar.filename,
          class_count: s.jar.classEntries.length,
          opened_at: new Date(s.openedAt).toISOString(),
        })),
      });
    },
  );

  // ---- search_symbols ----------------------------------------------------
  server.tool(
    'search_symbols',
    'Search for classes, methods, and fields by name across the entire JAR. Optionally filter by kind (class/method/field). Returns paginated matches with descriptors and modifiers.',
    {
      jar_id: z.string(),
      query: z.string().describe('Name substring to search for (case-insensitive).'),
      kind: z.enum(['class', 'method', 'field']).optional().describe('Filter to only one kind of symbol.'),
      offset: z.number().int().nonnegative().optional().describe('Pagination offset (default 0).'),
      limit: z.number().int().positive().optional().describe('Page size, max 500 (default 100).'),
    },
    async ({ jar_id, query, kind, offset, limit }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      const result = searchSymbols(session, query, { kind, offset, limit });
      return json(result);
    },
  );

  // ---- list_strings ------------------------------------------------------
  server.tool(
    'list_strings',
    'Enumerate ALL string constants (CONSTANT_Utf8 entries) across every class in the JAR, with automatic classification tags (url, ip, base64, token, path). Unlike search_strings which filters by a needle, this lists everything. Paginated.',
    {
      jar_id: z.string(),
      offset: z.number().int().nonnegative().optional().describe('Pagination offset (default 0).'),
      limit: z.number().int().positive().optional().describe('Page size, max 5000 (default 500).'),
      tag: z.string().optional().describe('Only return strings with this tag (url, ip, base64, token, path).'),
    },
    async ({ jar_id, offset, limit, tag }) => {
      const session = getSession(jar_id);
      if (!session) return error('session not found');
      const result = listStrings(session, { offset, limit, tag });
      return json(result);
    },
  );

  // ---- close_jar ----------------------------------------------------------
  server.tool(
    'close_jar',
    'Close a JAR session and free its parsed-class cache.',
    {
      jar_id: z.string(),
    },
    async ({ jar_id }) => {
      const ok = closeJar(jar_id);
      return json({ ok });
    },
  );

  return server;
}

/** Lightweight classification of a string constant, mirroring JDec list_strings tags. */
function classify(s: string): string[] {
  const tags: string[] = [];
  if (/^https?:\/\//i.test(s)) tags.push('url');
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(s)) tags.push('ip');
  if (/^[A-Za-z0-9+/]{20,}={0,2}$/.test(s) && s.length % 4 === 0) tags.push('base64');
  if (/^[A-Za-z0-9_-]{32,}$/.test(s)) tags.push('token');
  if (/^(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/.test(s)) tags.push('path');
  return tags;
}
