// Phase 2 advanced bytecode analysis:
//   - findReferences      reverse lookup: who references this class/method/field?
//   - externalReferences  dependency map: which non-JAR classes are referenced?
//   - listStaticInitializers  security-relevant: classes whose <clinit> runs on load
//   - reachability        call-graph BFS from an entry method
//
// All four operate purely on bytecode (free, local, no decompilation needed).

import {
  getClassFile,
  listClassNames,
  normaliseClassName,
  type JarSession,
} from './sessions.js';
import {
  iterRefSites,
  iterAttributeClassRefs,
  selfName,
  hasStaticInitializer,
  internalToDotted,
  dottedToInternal,
  className as resolveClassName,
  listMembers,
  iterStrings,
  utf8,
  type AnyClassFile,
  type RefSite,
  type RefKind,
} from './classfile.js';
import { pathToClassName, classNameToPath } from './jar.js';

// ---------------------------------------------------------------------------
// find_references
// ---------------------------------------------------------------------------

export interface ReferenceTarget {
  /** Dotted or internal name; dedup'd against bytecode owners (internal form). */
  class_name: string;
  method_name?: string;
  /** Optional disambiguator; when omitted, matches every overload. */
  method_descriptor?: string;
  field_name?: string;
}

export interface ReferenceHit {
  /** What was referenced (normalized). */
  referenced: {
    kind: RefKind;
    class_name: string;
    member_name?: string;
    member_descriptor?: string;
  };
  /** Where the reference appears. */
  caller: {
    class_name: string;
    method_name: string;
    method_descriptor: string;
    offset: number;
    mnemonic: string;
  };
}

function normaliseInternal(name: string): string {
  // Accept dotted, internal, or with ".class" suffix.
  return name.replace(/\.class$/i, '').replace(/\./g, '/');
}

/**
 * Scan every class in the JAR for bytecode + attribute references to the
 * target class/method/field, returning one hit per usage site.
 *
 * Semantics:
 * - Just `class_name`: every site that mentions that class (NEW, INVOKE*,
 *   GET/PUTFIELD, CHECKCAST, INSTANCEOF, exception catch, InnerClasses).
 * - `class_name + method_name`: every call site of that method (INVOKE*
 *   on that owner+name, optionally narrowed by descriptor).
 * - `class_name + field_name`: every read/write site of that field
 *   (GET/PUTSTATIC, GET/PUTFIELD).
 */
export function findReferences(
  session: JarSession,
  target: ReferenceTarget,
): ReferenceHit[] {
  const ownerInternal = normaliseInternal(target.class_name);
  const ownerDotted = internalToDotted(ownerInternal);
  const hits: ReferenceHit[] = [];

  for (const cf of iterClassFiles(session)) {
    const self = selfName(cf);
    const selfDotted = internalToDotted(self);

    // Bytecode references.
    for (const site of iterRefSites(cf, self)) {
      const r = site.ref;
      if (r.kind === 'string') continue;
      if (r.owner !== ownerInternal) continue;

      if (target.method_name && (r.kind === 'method' || r.kind === 'interface_method')) {
        if (r.name !== target.method_name) continue;
        if (target.method_descriptor && r.descriptor !== normaliseDescriptor(target.method_descriptor)) continue;
        hits.push({
          referenced: { kind: r.kind, class_name: ownerDotted, member_name: r.name, member_descriptor: r.descriptor },
          caller: {
            class_name: selfDotted,
            method_name: site.in_method,
            method_descriptor: site.in_descriptor,
            offset: site.offset,
            mnemonic: site.mnemonic,
          },
        });
      } else if (target.field_name && r.kind === 'field') {
        if (r.name !== target.field_name) continue;
        hits.push({
          referenced: { kind: 'field', class_name: ownerDotted, member_name: r.name, member_descriptor: r.descriptor },
          caller: {
            class_name: selfDotted,
            method_name: site.in_method,
            method_descriptor: site.in_descriptor,
            offset: site.offset,
            mnemonic: site.mnemonic,
          },
        });
      } else if (!target.method_name && !target.field_name) {
        // Class reference — record every site.
        hits.push({
          referenced: { kind: r.kind, class_name: ownerDotted, member_name: r.name, member_descriptor: r.descriptor },
          caller: {
            class_name: selfDotted,
            method_name: site.in_method,
            method_descriptor: site.in_descriptor,
            offset: site.offset,
            mnemonic: site.mnemonic,
          },
        });
      }
    }

    // Attribute-only references (caught when no member target given).
    if (!target.method_name && !target.field_name) {
      for (const at of iterAttributeClassRefs(cf, self)) {
        if (at.owner !== ownerInternal) continue;
        hits.push({
          referenced: { kind: 'class', class_name: ownerDotted },
          caller: {
            class_name: selfDotted,
            method_name: '',
            method_descriptor: '',
            offset: -1,
            mnemonic: at.source,
          },
        });
      }
    }
  }

  return hits;
}

/** Accept dotted descriptor (e.g. "(Ljava/lang/String;)V") or internal form — both are the same here. */
function normaliseDescriptor(d: string): string {
  return d; // descriptors are the same in dotted/internal form (only class names inside use '/')
}

// ---------------------------------------------------------------------------
// external_refs
// ---------------------------------------------------------------------------

export interface ExternalReference {
  /** Owner in dotted form. */
  owner: string;
  /** Packages containing the external class (for grouping). */
  package: string;
  /** Internal kinds of references observed (class/method/field/interface_method). */
  kinds: RefKind[];
  /** Internal classes in the JAR that reference this owner. */
  referenced_by: string[];
  /** Coarse classification: jdk (java/javax/jdk/sun/...) vs thirdparty. */
  category: 'jdk' | 'thirdparty';
}

/**
 * List all classes referenced FROM the (given or every) class that are NOT
 * defined inside the JAR. Useful for surfacing dependencies (e.g. "this JAR
 * pulls in com.google.common.collect.Multimap" or "this JAR calls sun.misc.Unsafe").
 */
export function externalReferences(
  session: JarSession,
  className?: string,
): ExternalReference[] {
  // Collect defined-in-JAR names (internal form) once.
  const defined = new Set<string>();
  for (const n of listClassNames(session)) {
    defined.add(dottedToInternal(n));
  }

  const targetClasses = className
    ? [normaliseInternal(className)]
    : Array.from(defined);

  // owner -> aggregated info.
  const byOwner = new Map<string, ExternalReference>();

  for (const cf of iterClassFiles(session)) {
    const self = selfName(cf);
    const selfDotted = internalToDotted(self);
    if (!targetClasses.includes(self)) continue;

    for (const site of iterRefSites(cf, self)) {
      if (!site.ref.owner || site.ref.owner === self) continue;
      addExternal(site.ref.owner, site.ref.kind, selfDotted);
    }
    for (const at of iterAttributeClassRefs(cf, self)) {
      if (at.owner === self) continue;
      addExternal(at.owner, 'class', selfDotted);
    }
    // Structural: superclass + implemented interfaces.
    if (cf.super_class) {
      const superName = resolveClassName(cf, cf.super_class);
      if (superName && superName !== self) addExternal(superName, 'class', selfDotted);
    }
    for (const ifcIdx of cf.interfaces ?? []) {
      const ifcName = resolveClassName(cf, ifcIdx);
      if (ifcName && ifcName !== self) addExternal(ifcName, 'class', selfDotted);
    }

    function addExternal(owner: string, kind: RefKind, by: string) {
      if (defined.has(owner)) return;
      let entry = byOwner.get(owner);
      if (!entry) {
        const dotted = internalToDotted(owner);
        const pkg = dotted.includes('.') ? dotted.slice(0, dotted.lastIndexOf('.')) : '';
        entry = {
          owner: dotted,
          package: pkg,
          kinds: [],
          referenced_by: [],
          category: classifyExternal(dotted),
        };
        byOwner.set(owner, entry);
      }
      if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
      if (!entry.referenced_by.includes(by)) entry.referenced_by.push(by);
    }
  }

  return Array.from(byOwner.values()).sort((a, b) => a.owner.localeCompare(b.owner));
}

function classifyExternal(dotted: string): 'jdk' | 'thirdparty' {
  if (
    dotted.startsWith('java.') ||
    dotted.startsWith('javax.') ||
    dotted.startsWith('jdk.') ||
    dotted.startsWith('sun.') ||
    dotted.startsWith('com.sun.') ||
    dotted.startsWith('org.w3c.') ||
    dotted.startsWith('org.xml.') ||
    dotted.startsWith('org.ietf.')
  ) {
    return 'jdk';
  }
  return 'thirdparty';
}

// ---------------------------------------------------------------------------
// list_static_initializers
// ---------------------------------------------------------------------------

export interface StaticInitInfo {
  /** Dotted class name. */
  class_name: string;
  /** Number of bytecode instructions in <clinit>. */
  instruction_count: number;
  /** True if a method/builder pattern that launches a subprocess was detected. */
  dangerous_exec: boolean;
  /** True if System.loadLibrary / System.load is called. */
  loads_native: boolean;
  /** methods/fields touched inside <clinit> (intermediate summary). */
  called_methods: Array<{ class_name: string; method_name: string; descriptor: string }>;
  /** Danger tags (computed). */
  tags: string[];
}

const DANGEROUS_EXEC_OWNERS = new Set([
  'java/lang/Runtime',
  'java/lang/ProcessBuilder',
]);
const DANGEROUS_EXEC_NAMES = new Set(['exec', 'start']);
const DANGEROUS_NATIVE_OWNERS = new Set(['java/lang/System']);
const DANGEROUS_NATIVE_NAMES = new Set(['load', 'loadLibrary']);

/**
 * List every class with a <clinit> (static initializer), and for each, summarize
 * what its initializer does — with explicit flagging of subprocess-launch and
 * native-library-load patterns. This is the security-relevant scan JDec exposes:
 * static initializers run on class load, so a malicious JAR can execute code
 * merely by being on the classpath even if no method is called.
 */
export function listStaticInitializers(session: JarSession): StaticInitInfo[] {
  const out: StaticInitInfo[] = [];
  for (const cf of iterClassFiles(session)) {
    if (!hasStaticInitializer(cf)) continue;
    const self = selfName(cf);
    const selfDotted = internalToDotted(self);
    const clinit = cf.methods.find((m: any) => m.name_index && safeUtf8(cf, m.name_index) === '<clinit>');
    if (!clinit) continue;

    let instructionCount = 0;
    let exec = false;
    let native = false;
    const called: Array<{ class_name: string; method_name: string; descriptor: string }> = [];

    for (const site of iterRefSites(cf, self)) {
      if (site.in_method !== '<clinit>') continue;
      instructionCount++;
      const r = site.ref;
      if ((r.kind === 'method' || r.kind === 'interface_method') && r.owner && r.name) {
        if (DANGEROUS_EXEC_OWNERS.has(r.owner) && DANGEROUS_EXEC_NAMES.has(r.name)) exec = true;
        if (DANGEROUS_NATIVE_OWNERS.has(r.owner) && DANGEROUS_NATIVE_NAMES.has(r.name)) native = true;
        called.push({ class_name: internalToDotted(r.owner), method_name: r.name, descriptor: r.descriptor ?? '' });
      }
    }

    const tags: string[] = [];
    if (exec) tags.push('subprocess-launch');
    if (native) tags.push('native-load');

    out.push({
      class_name: selfDotted,
      instruction_count: instructionCount,
      dangerous_exec: exec,
      loads_native: native,
      called_methods: dedupeBy(called, (c) => `${c.class_name}.${c.method_name}${c.descriptor}`),
      tags,
    });
  }
  return out.sort((a, b) => a.class_name.localeCompare(b.class_name));
}

function dedupeBy<T>(arr: T[], keyFn: (x: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of arr) {
    const k = keyFn(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

// ---------------------------------------------------------------------------
// reachability
// ---------------------------------------------------------------------------

export interface ReachabilityNode {
  class_name: string;
  method_name: string;
  descriptor: string;
}

export interface ReachabilityResult {
  entry: ReachabilityNode;
  reachable: ReachabilityNode[];
  /** Same-class methods of the entry that were never reached (rough dead-code hint). */
  unreachable_in_entry_class: ReachabilityNode[];
  /** Whether any cycle was detected during traversal. */
  has_cycles: boolean;
  /** Total edges explored (for tuning the budget). */
  edges_explored: number;
}

/**
 * Build the within-JAR call graph and BFS from `entry`.
 * Edges = INVOKE{VIRTUAL,SPECIAL,STATIC,INTERFACE} + INVOKEDYNAMIC, but only
 * when the callee's owner class is also defined inside the JAR.
 *
 * Note: static initializers are conservatively included once the class is first
 * reached (i.e. they're treated as implicit edges from any caller that NEWs
 * or invokes on that class), to match the runtime semantics that loading a
 * class triggers its <clinit>.
 */
export function reachability(
  session: JarSession,
  entryClass: string,
  entryMethod: string,
  opts: { entry_descriptor?: string } = {},
): ReachabilityResult {
  const defined = new Set<string>();
  for (const n of listClassNames(session)) defined.add(dottedToInternal(n));

  // Build call graph: caller key -> set of callee nodes within the JAR.
  const edges = new Map<string, ReachabilityNode[]>();
  // Also remember which call sites "touch" a class (for clinit inflation).
  const touchesClass = new Map<string, Set<string>>(); // classInternal -> set of caller keys

  for (const cf of iterClassFiles(session)) {
    const self = selfName(cf);
    for (const site of iterRefSites(cf, self)) {
      const callerKey = nodeKey(self, site.in_method, site.in_descriptor);
      if (touchesClass.has(self) === false) touchesClass.set(self, new Set());
      // Record any touch on `self`'s own structural references — covered by
      // invoking methods on a class. Track the callee's owner for clinit
      // inflation.
      if (site.ref.owner && site.ref.owner !== self) {
        if (!touchesClass.has(site.ref.owner)) touchesClass.set(site.ref.owner, new Set());
        touchesClass.get(site.ref.owner)!.add(callerKey);
      }
      if ((site.ref.kind === 'method' || site.ref.kind === 'interface_method') && site.ref.owner && defined.has(site.ref.owner)) {
        const callee: ReachabilityNode = {
          class_name: internalToDotted(site.ref.owner),
          method_name: site.ref.name ?? '',
          descriptor: site.ref.descriptor ?? '',
        };
        if (!edges.has(callerKey)) edges.set(callerKey, []);
        edges.get(callerKey)!.push(callee);
      }
    }
  }

  // BFS from entry.
  const entryInternal = normaliseInternal(entryClass);
  const visited = new Set<string>();
  const queue: ReachabilityNode[] = [];

  // Resolve the entry method's real descriptor if the caller omitted it —
  // call-graph edges are keyed by (class, method, descriptor), so an empty
  // descriptor would not match any edges and BFS would stall. Find the method
  // by name in the entry class; if there are multiple overloads, pick the first.
  let entryDescriptor = opts.entry_descriptor ?? '';
  if (!entryDescriptor) {
    const entryCf = getClassFile(session, internalToDotted(entryInternal));
    const m = entryCf?.methods?.find(
      (mm: any) => safeUtf8(entryCf, mm.name_index) === entryMethod,
    );
    if (m) entryDescriptor = safeUtf8(entryCf, m.descriptor_index);
  }

  const entryNode: ReachabilityNode = {
    class_name: internalToDotted(entryInternal),
    method_name: entryMethod,
    descriptor: entryDescriptor,
  };
  queue.push(entryNode);
  visited.add(nodeKey(entryInternal, entryNode.method_name, entryNode.descriptor));

  let hasCycles = false;
  let edgesExplored = 0;
  // Start empty: the entry's own class is "first touched" when main is invoked,
  // which means its <clinit> HAS already run (it must, before any method of the
  // class can execute). Inflating it on first pop models that correctly.
  const classesTouched = new Set<string>();

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curKey = nodeKey(dottedToInternal(cur.class_name), cur.method_name, cur.descriptor);
    // Inflation: if this is the first time we reach this class, its <clinit> runs.
    if (!classesTouched.has(dottedToInternal(cur.class_name))) {
      classesTouched.add(dottedToInternal(cur.class_name));
      const clinitKey = nodeKey(dottedToInternal(cur.class_name), '<clinit>', '()V');
      if (!visited.has(clinitKey) && classHasClinit(session, dottedToInternal(cur.class_name))) {
        visited.add(clinitKey);
        queue.push({ class_name: cur.class_name, method_name: '<clinit>', descriptor: '()V' });
      }
    }

    const callees = edges.get(curKey) ?? [];
    for (const callee of callees) {
      edgesExplored++;
      const calleeKey = nodeKey(dottedToInternal(callee.class_name), callee.method_name, callee.descriptor);
      if (visited.has(calleeKey)) {
        hasCycles = true;
        continue;
      }
      visited.add(calleeKey);
      queue.push(callee);
    }
  }

  // Enumerate all methods of the entry's class to identify unreachable same-class siblings.
  const entryClassInternal = entryInternal;
  const entryCf = getClassFile(session, internalToDotted(entryClassInternal));
  const allEntryClassMethods: ReachabilityNode[] = [];
  if (entryCf) {
    for (const m of entryCf.methods) {
      const nm = safeUtf8(entryCf, m.name_index);
      const desc = safeUtf8(entryCf, m.descriptor_index);
      allEntryClassMethods.push({
        class_name: internalToDotted(entryClassInternal),
        method_name: nm,
        descriptor: desc,
      });
    }
  }
  const unreachable = allEntryClassMethods.filter(
    (m) => !visited.has(nodeKey(dottedToInternal(m.class_name), m.method_name, m.descriptor)),
  );

  const reachable: ReachabilityNode[] = Array.from(visited).map((k) => {
    const [c, n, d] = k.split('\u0001');
    return { class_name: internalToDotted(c), method_name: n, descriptor: d };
  });

  return {
    entry: entryNode,
    reachable,
    unreachable_in_entry_class: unreachable,
    has_cycles: hasCycles,
    edges_explored: edgesExplored,
  };
}

function nodeKey(internalClass: string, method: string, desc: string): string {
  return `${internalClass}\u0001${method}\u0001${desc}`;
}

/** True if the named class (internal form) is defined in the JAR AND has a <clinit>. */
function classHasClinit(session: JarSession, internalName: string): boolean {
  const cf = getClassFile(session, internalToDotted(internalName));
  return !!cf && hasStaticInitializer(cf);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function* iterClassFiles(session: JarSession): Generator<AnyClassFile> {
  for (const entry of session.jar.classEntries) {
    const name = pathToClassName(entry.path);
    const cf = getClassFile(session, name);
    if (cf) yield cf;
  }
}

/** Safe utf8 read that handles missing fields gracefully. */
function safeUtf8(cf: AnyClassFile, index: number): string {
  try {
    const entry = cf.constant_pool[index];
    if (!entry || entry.tag !== 1) return '';
    const decoder = new TextDecoder('utf-8');
    return decoder.decode(new Uint8Array(entry.bytes as number[]));
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// search_symbols — search classes/methods/fields by name (JDec /symbols parity)
// ---------------------------------------------------------------------------

export type SymbolKind = 'class' | 'method' | 'field';

export interface SymbolHit {
  kind: SymbolKind;
  class_name: string;
  name: string;
  /** Descriptor for methods/fields (e.g. "(Ljava/lang/String;)V"); empty for classes. */
  descriptor: string;
  modifiers: string[];
}

export interface SymbolSearchResult {
  items: SymbolHit[];
  total: number;
  offset: number;
  limit: number;
}

/**
 * Search all symbols (classes, methods, fields) by name substring.
 * Optionally filter by kind. Results are paginated with offset/limit.
 */
export function searchSymbols(
  session: JarSession,
  query: string,
  opts: { kind?: SymbolKind; offset?: number; limit?: number } = {},
): SymbolSearchResult {
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(500, Math.max(1, opts.limit ?? 100));
  const needle = query.toLowerCase();
  const kindFilter = opts.kind;
  const hits: SymbolHit[] = [];

  for (const cf of iterClassFiles(session)) {
    const selfInternal = selfName(cf);
    const selfDotted = internalToDotted(selfInternal);

    // Class name match
    if (!kindFilter || kindFilter === 'class') {
      if (selfDotted.toLowerCase().includes(needle)) {
        hits.push({
          kind: 'class',
          class_name: selfDotted,
          name: selfDotted.split('.').pop() || selfDotted,
          descriptor: '',
          modifiers: [],
        });
      }
    }

    if (kindFilter === 'class') continue; // skip member scan when only classes wanted

    const { fields, methods } = listMembers(cf);

    if (!kindFilter || kindFilter === 'method') {
      for (const m of methods) {
        if (m.name.toLowerCase().includes(needle)) {
          hits.push({ kind: 'method', class_name: selfDotted, name: m.name, descriptor: m.descriptor, modifiers: m.modifiers });
        }
      }
    }
    if (!kindFilter || kindFilter === 'field') {
      for (const f of fields) {
        if (f.name.toLowerCase().includes(needle)) {
          hits.push({ kind: 'field', class_name: selfDotted, name: f.name, descriptor: f.descriptor, modifiers: f.modifiers });
        }
      }
    }
  }

  // Stable sort: by class_name then kind then name
  const kindOrder: Record<SymbolKind, number> = { class: 0, method: 1, field: 2 };
  hits.sort((a, b) =>
    a.class_name.localeCompare(b.class_name) ||
    kindOrder[a.kind] - kindOrder[b.kind] ||
    a.name.localeCompare(b.name),
  );

  const total = hits.length;
  const page = hits.slice(offset, offset + limit);
  return { items: page, total, offset, limit };
}

// ---------------------------------------------------------------------------
// list_strings — enumerate ALL string constants across the JAR (JDec /strings)
// ---------------------------------------------------------------------------

export interface StringEntry {
  class_name: string;
  /** Constant pool index of the CONSTANT_Utf8 entry. */
  index: number;
  value: string;
  tags: string[];
}

export interface ListStringsResult {
  items: StringEntry[];
  total: number;
  offset: number;
  limit: number;
}

/** Lightweight classification mirroring JDec's string tags. */
function classifyString(s: string): string[] {
  const tags: string[] = [];
  if (/^https?:\/\//i.test(s)) tags.push('url');
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(s)) tags.push('ip');
  if (/^[A-Za-z0-9+/]{20,}={0,2}$/.test(s) && s.length % 4 === 0) tags.push('base64');
  if (/^[A-Za-z0-9_-]{32,}$/.test(s)) tags.push('token');
  if (/^(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/.test(s)) tags.push('path');
  return tags;
}

/**
 * Enumerate every CONSTANT_Utf8 string in every class, with classification tags.
 * Unlike search_strings (which filters by a needle), this lists ALL strings.
 * Paginated with offset/limit.
 */
export function listStrings(
  session: JarSession,
  opts: { offset?: number; limit?: number; tag?: string } = {},
): ListStringsResult {
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(5000, Math.max(1, opts.limit ?? 500));
  const tagFilter = opts.tag;
  const all: StringEntry[] = [];

  for (const cf of iterClassFiles(session)) {
    const selfDotted = internalToDotted(selfName(cf));
    for (const { index, value } of iterStrings(cf)) {
      const tags = classifyString(value);
      if (tagFilter && !tags.includes(tagFilter)) continue;
      all.push({ class_name: selfDotted, index, value, tags });
    }
  }

  // Sort by class then index for stable pagination.
  all.sort((a, b) => a.class_name.localeCompare(b.class_name) || a.index - b.index);

  const total = all.length;
  const page = all.slice(offset, offset + limit);
  return { items: page, total, offset, limit };
}

// Re-export for callers that need it.
export { dottedToInternal };
