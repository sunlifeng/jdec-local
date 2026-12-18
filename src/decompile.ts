import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile, mkdir, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { findClassEntry, getClassFile, type JarSession } from './sessions.js';
import { resolveEntryBytes, type JarEntry } from './jar.js';
import { utf8, findMethod } from './classfile.js';

export type Engine = 'vineflower' | 'cfr' | 'procyon' | 'fernflower';

/** All engines, in fallback-order (matches JDec's "Auto" behaviour). */
export const ALL_ENGINES: Engine[] = ['vineflower', 'cfr', 'procyon', 'fernflower'];

// Resolve engines/ relative to either the source or compiled location.
function resolveEnginesDir(): string {
  if (process.env.JDEC_ENGINES_DIR) return process.env.JDEC_ENGINES_DIR;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', 'engines'),
    join(here, '..', '..', 'engines'),
    join(process.cwd(), 'engines'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return join(here, '..', '..', 'engines');
}

export const ENGINES_DIR = resolveEnginesDir();

// Java binary used to spawn decompiler engines.
// Defaults to "java" (PATH lookup). Override via JDEC_JAVA_BIN to point at a
// bundled JRE, JAVA_HOME/bin/java, or an absolute path. This makes the engine
// layer portable (Electron apps, Docker, launcher scripts) without touching PATH.
const JAVA_BIN = process.env.JDEC_JAVA_BIN || 'java';

const ENGINE_JARS: Record<Engine, string> = {
  vineflower: join(ENGINES_DIR, 'vineflower-1.12.0.jar'),
  cfr: join(ENGINES_DIR, 'cfr-0.152.jar'),
  procyon: join(ENGINES_DIR, 'procyon-decompiler-0.6.0.jar'),
  fernflower: join(ENGINES_DIR, 'fernflower.jar'),
};

/** Human-readable version label for each engine, for display. */
const ENGINE_VERSIONS: Record<Engine, string> = {
  vineflower: 'Vineflower 1.12.0',
  cfr: 'CFR 0.152',
  procyon: 'Procyon 0.6.0',
  fernflower: 'Fernflower (IntelliJ 2024.3 build 243.28141.41)',
};

/** IntelliJ-distributed Fernflower has no Main-Class manifest, so it needs -cp + class name. */
const FERNFLOWER_MAIN = 'org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler';

// Cache: sha256(classBytes):engine -> full class source.
const fullClassCache = new Map<string, string>();

const TIMEOUT_MS = 30_000;
const MAX_HEAP = '512m';

export interface DecompileResult {
  source: string;
  engine: Engine;
  method_name?: string;
  cached: boolean;
  /** Source line ranges belonging to the method, when method_name was requested. */
  ranges?: string[];
  /** Records each engine tried (for fallback transparency, like JDec's "attempts"). */
  attempts: { engine: Engine; ok: boolean; cached?: boolean; error?: string }[];
}

export function hasEngine(engine: Engine): boolean {
  return existsSync(ENGINE_JARS[engine]);
}

export function availableEngines(): Engine[] {
  return ALL_ENGINES.filter(hasEngine);
}

export function engineVersion(engine: Engine): string {
  return ENGINE_VERSIONS[engine];
}

export async function decompile(
  session: JarSession,
  className: string,
  opts: { method_name?: string; engine?: Engine } = {},
): Promise<DecompileResult> {
  const requested: Engine = opts.engine ?? 'vineflower';
  const entry = findClassEntry(session, className);
  if (!entry) throw new Error(`Class not found in JAR: ${className}`);

  // ★ Inner class auto-bundling (matches jdec.app's q()/O() behavior):
  // Find all Foo$*.class siblings and include them in the decompiler invocation.
  // Without them, the decompiler produces broken inner-class references.
  // O(1) lookup via the open-time innerClassIndex (built once when the JAR opens).
  const basePath = entry.path.replace(/\.class$/i, ''); // "com/example/Foo"
  const innerEntries = session.innerClassIndex.get(basePath) ?? [];
  // Resolve lazy bytes (Spring Boot fat JAR lib classes) BEFORE handing to
  // engines — runEngine writes ent.bytes to disk and sha256 keys the cache on
  // ent.bytes, so a 0-byte lazy entry would silently break both.
  const materialize = (e: JarEntry): JarEntry =>
    e.lazy ? { path: e.path, bytes: resolveEntryBytes(session.jar, e) } : e;
  const allEntries = [materialize(entry), ...innerEntries.map(materialize)];
  const mainEntry = allEntries[0]; // for cache key

  // Build the fallback chain: requested engine first, then the rest in order.
  const chain: Engine[] = [requested, ...ALL_ENGINES.filter((e) => e !== requested)];
  const attempts: { engine: Engine; ok: boolean; cached?: boolean; error?: string }[] = [];

  // Try each engine until one succeeds. Cache is per-engine (keyed on main class hash).
  let fullSource: string | undefined;
  let usedEngine: Engine | undefined;
  let servedFromCache = false;

  for (const engine of chain) {
    if (!hasEngine(engine)) {
      attempts.push({ engine, ok: false, error: 'engine jar not installed' });
      continue;
    }
    const cacheKey = `${sha256(mainEntry.bytes)}:${engine}`;
    const cached = fullClassCache.get(cacheKey);
    if (cached !== undefined) {
      attempts.push({ engine, ok: true, cached: true });
      fullSource = cached;
      usedEngine = engine;
      servedFromCache = true;
      break; // cache hit — done
    }
    try {
      fullSource = await runEngine(engine, allEntries);
      fullClassCache.set(cacheKey, fullSource);
      attempts.push({ engine, ok: true, cached: false });
      usedEngine = engine;
      break;
    } catch (e) {
      attempts.push({ engine, ok: false, error: (e as Error).message.slice(0, 200) });
      // try next engine in the chain
    }
  }

  if (!fullSource || !usedEngine) {
    const tried = attempts.map((a) => `${a.engine}:${a.ok ? 'ok' : 'fail'}`).join(', ');
    throw new Error(`All decompiler engines failed (tried: ${tried})`);
  }

  // Method slicing: extract the method's lines from the full source.
  if (opts.method_name) {
    const sliced = sliceMethod(session, className, opts.method_name, fullSource);
    return {
      source: sliced.source,
      engine: usedEngine,
      method_name: opts.method_name,
      cached: servedFromCache,
      ranges: sliced.ranges,
      attempts,
    };
  }

  return {
    source: fullSource,
    engine: usedEngine,
    cached: servedFromCache,
    attempts,
  };
}

// ---------------------------------------------------------------------------
// Engine runners — each engine has a different CLI shape.
// ---------------------------------------------------------------------------

/**
 * Run a decompiler engine on a class file (with its inner-class siblings).
 * allEntries[0] is the main class; allEntries[1..] are Foo$*.class inner classes.
 * All are written to a classes/ dir so the decompiler can see them together,
 * producing a single coherent .java with proper inner-class declarations.
 * (Matches jdec.app's O() inner-class bundling behavior.)
 *
 * Key detail: Vineflower/Fernflower only merge inner classes when given a
 * *directory* as input (they walk it, recognize Foo$Bar patterns, and inline
 * them into Foo.java). When given a single .class file, they treat inner
 * classes as external types and emit import statements instead. CFR/Procyon
 * look for sibling files in the same directory, so the single-file path works
 * for them.
 */
async function runEngine(engine: Engine, allEntries: { path: string; bytes: Uint8Array }[]): Promise<string> {
  const workDir = join(tmpdir(), `jdec-${engine}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(workDir, { recursive: true });

  // Write ALL class files to classes/ subdirectory (main + inner classes as siblings)
  const classesDir = join(workDir, 'classes');
  let mainClassPath = '';
  let mainRelPath = ''; // e.g. "com/example/Outer.class"
  for (const ent of allEntries) {
    const classPath = join(classesDir, ent.path);
    await mkdir(dirname(classPath), { recursive: true });
    await writeFile(classPath, ent.bytes);
    if (!mainClassPath) {
      mainClassPath = classPath;
      mainRelPath = ent.path;
    }
  }

  const outDir = join(workDir, 'out');
  await mkdir(outDir, { recursive: true });

  try {
    switch (engine) {
      case 'vineflower':
        // Pass the classes/ DIRECTORY so Vineflower walks it and merges inner classes
        return await runVineflower(ENGINE_JARS.vineflower, classesDir, outDir, mainRelPath);
      case 'cfr':
        // CFR takes a single class file but looks for siblings in the same directory
        return await runCfr(ENGINE_JARS.cfr, mainClassPath, outDir, mainRelPath);
      case 'procyon':
        return await runProcyon(ENGINE_JARS.procyon, mainClassPath, outDir, mainRelPath);
      case 'fernflower':
        // Pass the classes/ DIRECTORY so Fernflower walks it and merges inner classes
        return await runFernflower(ENGINE_JARS.fernflower, classesDir, outDir, mainRelPath);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Vineflower: --silent, writes .java to outDir. Input is a directory. */
function runVineflower(jarPath: string, inputDir: string, outDir: string, mainRelPath: string): Promise<string> {
  const args = [`-Xmx${MAX_HEAP}`, '-jar', jarPath, '--silent', inputDir, outDir];
  return runProcess(JAVA_BIN, args, outDir, mainRelPath);
}

/** CFR: --outputdir, writes .java into outDir. Input is a single class file. */
function runCfr(jarPath: string, classPath: string, outDir: string, mainRelPath: string): Promise<string> {
  const args = [`-Xmx${MAX_HEAP}`, '-jar', jarPath, classPath, '--outputdir', outDir];
  return runProcess(JAVA_BIN, args, outDir, mainRelPath);
}

/** Procyon: -o <dir>, writes .java into outDir. Input is a single class file. */
function runProcyon(jarPath: string, classPath: string, outDir: string, mainRelPath: string): Promise<string> {
  const args = [`-Xmx${MAX_HEAP}`, '-jar', jarPath, '-o', outDir, classPath];
  return runProcess(JAVA_BIN, args, outDir, mainRelPath);
}

/** Fernflower: IntelliJ-distributed jar has no Main-Class, so use -cp + main class.
 *  Writes .java into outDir. Input is a directory. -log=error suppresses info/warn logs. */
function runFernflower(jarPath: string, inputDir: string, outDir: string, mainRelPath: string): Promise<string> {
  const args = [`-Xmx${MAX_HEAP}`, '-cp', jarPath, FERNFLOWER_MAIN, '-log=error', inputDir, outDir];
  return runProcess(JAVA_BIN, args, outDir, mainRelPath);
}

/** Spawn java, wait, then read the main class's .java output from outDir. */
function runProcess(cmd: string, args: string[], outDir: string, mainRelPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Decompilation timed out after ${TIMEOUT_MS / 1000}s`));
    }, TIMEOUT_MS);

    child.stdout.on('data', () => {}); // discard (logs)
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to start java: ${err.message}. Is Java 17+ on PATH?`));
    });
    child.on('close', async (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Process exited with code ${code}\n${stderr.slice(0, 2000)}`));
        return;
      }
      try {
        const source = await readGeneratedSource(outDir, mainRelPath);
        resolve(source);
      } catch (e) {
        reject(new Error(`Failed to read decompiled output: ${(e as Error).message}\n${stderr.slice(0, 1000)}`));
      }
    });
  });
}

/**
 * Read the decompiled .java source for the main class from outDir.
 * mainRelPath is the input class's relative path (e.g. "com/example/Outer.class"),
 * used to derive the expected output (e.g. "com/example/Outer.java").
 * Falls back to finding the first non-inner-class .java file if the expected
 * path doesn't exist (some engines flatten the output structure).
 */
async function readGeneratedSource(outDir: string, mainRelPath: string): Promise<string> {
  // Try the expected output path first: Foo.class → Foo.java
  const expectedJava = mainRelPath.replace(/\.class$/i, '.java');
  const expectedPath = join(outDir, expectedJava);
  try {
    return await readFile(expectedPath, 'utf-8');
  } catch {
    // Fallback: find first .java file that isn't an inner-class output (no '$')
    async function findJava(dir: string): Promise<string | null> {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          const found = await findJava(full);
          if (found) return found;
        } else if (extname(e.name) === '.java' && !e.name.includes('$')) {
          return full;
        }
      }
      return null;
    }
    const file = await findJava(outDir);
    if (!file) throw new Error('No .java file produced');
    return readFile(file, 'utf-8');
  }
}

// ---------------------------------------------------------------------------
// Method slicing (shared across all engines)
// ---------------------------------------------------------------------------

function sliceMethod(
  session: JarSession,
  className: string,
  methodName: string,
  fullSource: string,
): { source: string; ranges?: string[] } {
  const cf = getClassFile(session, className);
  if (!cf) return { source: fullSource };

  const method = findMethod(cf, methodName);
  if (!method) return { source: fullSource };

  const codeAttr = method.attributes?.find(
    (a: any) => utf8(cf, a.attribute_name_index) === 'Code',
  );
  const lnt = codeAttr?.attributes?.find(
    (a: any) => utf8(cf, a.attribute_name_index) === 'LineNumberTable',
  );

  if (!lnt?.line_number_table?.length) {
    return { source: fullSource };
  }

  const table: { start_pc: number; line_number: number }[] = lnt.line_number_table;
  const sourceLines = fullSource.split('\n');
  const idx = findMethodLine(sourceLines, methodName);
  if (idx < 0) return { source: fullSource };

  const extracted = extractBraceBlock(sourceLines, idx);
  const firstLine = table[0].line_number;
  const lastLine = extracted.endLine + 1;
  const ranges = [`${firstLine}-${lastLine}`];

  return { source: extracted.text, ranges };
}

function findMethodLine(lines: string[], methodName: string): number {
  const target = methodName === '<init>' ? undefined : methodName;
  if (!target) {
    return lines.findIndex((l) => /^\s*(public|private|protected)\s.*\(/.test(l) && !l.includes('class '));
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes('class ')) continue;
    const m = l.match(/(\w+)\s*\(/);
    if (!m || m[1] !== target) continue;
    const matchIndex = l.indexOf(m[1]);
    const charBefore = matchIndex > 0 ? l[matchIndex - 1] : '\n';
    if (charBefore === '.') continue;
    return i;
  }
  return -1;
}

function extractBraceBlock(
  lines: string[],
  idx: number,
): { text: string; endLine: number } {
  let depth = 0;
  let started = false;
  const out: string[] = [];
  for (let i = idx; i < lines.length; i++) {
    out.push(lines[i]);
    for (const ch of lines[i]) {
      if (ch === '{') {
        depth++;
        started = true;
      } else if (ch === '}') {
        depth--;
      }
    }
    if (started && depth === 0) {
      return { text: out.join('\n'), endLine: i };
    }
  }
  return { text: out.join('\n'), endLine: lines.length - 1 };
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
