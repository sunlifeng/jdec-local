import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { openJarBuffer, pathToClassName, resolveEntryBytes, type OpenedJar, type JarEntry } from './jar.js';
import { parseClass, type AnyClassFile } from './classfile.js';

export interface JarSession {
  id: string;
  path: string;
  jar: OpenedJar;
  /** class name -> parsed ClassFile (lazy, per session). */
  classCache: Map<string, AnyClassFile>;
  /** dotted class name -> JarEntry (built once on open, O(1) lookup). */
  classEntryIndex: Map<string, JarEntry>;
  /** base path without .class ("com/example/Foo") -> inner-class entries. Keyed
   *  on the main-class path prefix so decompile can find Foo$*.class in O(1)
   *  instead of scanning all 58k entries on every decompile. */
  innerClassIndex: Map<string, JarEntry[]>;
  /** ★ JAR String Editor: pending edits. Maps entry path → modified .class bytes.
   *  Applied at download-jar time. Cleared on session close. */
  edits: Map<string, Uint8Array>;
  openedAt: number;
}

const sessions = new Map<string, JarSession>();

/** Build the O(1) lookup indexes for class entries and inner-class siblings. */
function buildClassIndexes(jar: OpenedJar): { entryIndex: Map<string, JarEntry>; innerIndex: Map<string, JarEntry[]> } {
  const entryIndex = new Map<string, JarEntry>();
  const innerIndex = new Map<string, JarEntry[]>();
  for (const e of jar.classEntries) {
    const dotted = pathToClassName(e.path);
    entryIndex.set(dotted, e);
    // If this is an inner class (path contains '$'), index it under its
    // parent's base path so decompile(parent) can find siblings in O(1).
    const dollarIdx = e.path.indexOf('$');
    if (dollarIdx > 0) {
      const basePath = e.path.slice(0, dollarIdx); // "com/example/Foo"
      let arr = innerIndex.get(basePath);
      if (!arr) { arr = []; innerIndex.set(basePath, arr); }
      arr.push(e);
    }
  }
  return { entryIndex, innerIndex };
}

function newSession(id: string, path: string, jar: OpenedJar): JarSession {
  const { entryIndex, innerIndex } = buildClassIndexes(jar);
  return { id, path, jar, classCache: new Map(), classEntryIndex: entryIndex, innerClassIndex: innerIndex, edits: new Map(), openedAt: Date.now() };
}

export async function openJar(path: string): Promise<JarSession> {
  const data = await readFile(path);
  const filename = path.split(/[\\/]/).pop() || path;
  const jar = openJarBuffer(new Uint8Array(data), filename);
  const id = randomUUID();
  const session = newSession(id, path, jar);
  sessions.set(id, session);
  return session;
}

/**
 * Open an in-memory buffer (uploaded bytes) directly, with the real filename.
 * This avoids writing a temp file just to read it back, and — critically for
 * bare .class uploads — passes the true filename (e.g. "Hello.class") through
 * to openJarBuffer so the entry path is correct.
 */
export async function openJarFromBuffer(data: Uint8Array, filename: string, sourcePath?: string): Promise<JarSession> {
  const jar = openJarBuffer(data, filename);
  const id = randomUUID();
  const session = newSession(id, sourcePath || `(upload) ${filename}`, jar);
  sessions.set(id, session);
  return session;
}

export function getSession(id: string): JarSession | undefined {
  return sessions.get(id);
}

export function listSessions(): JarSession[] {
  return [...sessions.values()];
}

export function closeJar(id: string): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.classCache.clear();
  s.edits.clear();
  return sessions.delete(id);
}

/** Normalise "com.example.Foo", "com/example/Foo", or "com/example/Foo.class" to "com.example.Foo". */
export function normaliseClassName(name: string): string {
  return name.replace(/\//g, '.').replace(/\.class$/i, '');
}

/** O(1) class-entry lookup by dotted or slashed name (uses the open-time index). */
export function findClassEntry(session: JarSession, className: string) {
  const wanted = normaliseClassName(className);
  return session.classEntryIndex.get(wanted) ?? null;
}

export function getClassFile(session: JarSession, className: string): AnyClassFile | null {
  const key = normaliseClassName(className);
  const cached = session.classCache.get(key);
  if (cached) return cached;
  const entry = findClassEntry(session, key);
  if (!entry) return null;
  let cf: AnyClassFile;
  try {
    // Lazy entries (Spring Boot fat JAR lib classes) have their bytes dropped
    // at open time to save memory — re-extract on demand here. The classCache
    // above means this only happens once per class per session.
    const bytes = entry.lazy ? resolveEntryBytes(session.jar, entry) : entry.bytes;
    cf = parseClass(bytes);
  } catch {
    return null;
  }
  session.classCache.set(key, cf);
  return cf;
}

export function listClassNames(session: JarSession): string[] {
  return session.jar.classEntries.map((e) => pathToClassName(e.path)).sort();
}
