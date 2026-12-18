import { unzipSync } from 'fflate';

// A single entry inside a (possibly nested) JAR.
export interface JarEntry {
  /** Path inside the archive, e.g. "com/example/Foo.class" or "META-INF/MANIFEST.MF". */
  path: string;
  bytes: Uint8Array;
}

export interface OpenedJar {
  /** Every entry, with nested JARs/ZIPs expanded inline. */
  entries: JarEntry[];
  /** Only the .class entries. */
  classEntries: JarEntry[];
  /** Paths of nested archives that were expanded. */
  nestedJars: string[];
  filename: string;
  /** Total uncompressed size we actually materialised (for DoS budgeting). */
  totalBytes: number;
  /** Multi-release JARs have META-INF/versions/<N>/ copies of classes tuned for
   *  Java N+. We skip these duplicates (the base version is always present) to
   *  avoid showing N copies of the same class. This counts how many were skipped. */
  multiReleaseSkipped: number;
  /** Smallest class-file major_version seen across all classes (e.g. 52 = Java 8).
   *  0 when there are no classes. */
  minMajor: number;
  /** Largest class-file major_version seen (e.g. 61 = Java 17). 0 when no classes. */
  maxMajor: number;
  /** Count of .class entries that failed to parse (bad magic / truncated). */
  unreadableClasses: number;
}

// Matches META-INF/versions/<N>/<base-path> — multi-release JAR versioned classes.
const MR_VERSION_RE = /^META-INF\/versions\/(\d+)\/(.+)$/;

/** Read the major_version field (bytes 6-7, big-endian uint16) from a .class
 *  file. Returns 0 if the data is too short or doesn't start with 0xCAFEBABE. */
function readMajorVersion(bytes: Uint8Array): number {
  if (bytes.length < 8) return 0;
  if (bytes[0] !== 0xca || bytes[1] !== 0xfe || bytes[2] !== 0xba || bytes[3] !== 0xbe) return 0;
  // major_version is at offset 6-7 (after 4-byte magic + 2-byte minor_version)
  return (bytes[6] << 8) | bytes[7];
}

const CLASS_EXT = /\.class$/i;
// Archives we recursively expand: JAR, WAR, EAR, ZIP, JMOD are all ZIP variants.
// (.jmod is Java's module format — a ZIP with a specially-named "classes/" root.)
const ARCHIVE_EXT = /\.(jar|war|ear|zip|jmod)$/i;

// 256MB cap on a single decompressed entry; 1GB cap on a whole archive expanded in memory.
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_NESTING_DEPTH = 8;

/**
 * Unzip a JAR/ZIP buffer, expanding nested archives recursively.
 * JAR is just a ZIP; we never execute anything, only decompress.
 *
 * If the input is NOT a valid ZIP but IS a Java class file (magic 0xCAFEBABE),
 * treat it as a single-class "pseudo-JAR" — this mirrors jdec.app's V() which
 * wraps a bare .class in a JSZip so the rest of the pipeline works unchanged.
 */
export function openJarBuffer(data: Uint8Array, filename = 'upload.jar'): OpenedJar {
  // Fast path: a bare .class file (not inside any archive).
  // Detect by the Java class magic 0xCAFEBABE and/or .class filename,
  // and confirm the data is not a ZIP (ZIP starts with 0x504B0304 "PK\x03\x04").
  const isZip = data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
  const isClassMagic = data.length >= 4 && data[0] === 0xca && data[1] === 0xfe && data[2] === 0xba && data[3] === 0xbe;

  if (isClassMagic && !isZip) {
    // Bare .class — use the filename (basename) as the entry path so the
    // class appears in the tree under its own name.
    const base = filename.split(/[\\/]/).pop() || 'Unknown.class';
    const entry: JarEntry = { path: base, bytes: data };
    const major = readMajorVersion(data);
    return { entries: [entry], classEntries: [entry], nestedJars: [], filename, totalBytes: data.byteLength, multiReleaseSkipped: 0, minMajor: major, maxMajor: major, unreadableClasses: major === 0 ? 1 : 0 };
  }

  // Not a ZIP and not a .class — treat it as a single text/resource file
  // (e.g. .txt, .java, .properties, .xml, .json, .md). This lets you drop any
  // file in and view it with syntax highlighting, just like a JAR's resource
  // entries. The single entry uses the file's basename as its path.
  if (!isZip) {
    const base = filename.split(/[\\/]/).pop() || 'Unknown';
    const entry: JarEntry = { path: base, bytes: data };
    return { entries: [entry], classEntries: [], nestedJars: [], filename, totalBytes: data.byteLength, multiReleaseSkipped: 0, minMajor: 0, maxMajor: 0, unreadableClasses: 0 };
  }

  const all: JarEntry[] = [];
  const classes: JarEntry[] = [];
  const nested: string[] = [];
  let totalBytes = 0;
  let multiReleaseSkipped = 0;
  let minMajor = 0;
  let maxMajor = 0;
  let unreadableClasses = 0;

  function walk(zipData: Uint8Array, prefix: string, depth: number) {
    let files: Record<string, Uint8Array>;
    try {
      files = unzipSync(zipData, {
        // Reject oversized entries before allocating.
        filter: (file) => file.size <= MAX_ENTRY_BYTES,
      });
    } catch (e) {
      throw new Error(
        `Failed to unzip ${prefix || '(root)'}: ${(e as Error).message}`,
      );
    }

    for (const [path, bytes] of Object.entries(files)) {
      const full = prefix ? `${prefix}/${path}` : path;
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new Error('Archive exceeds 1GB uncompressed budget (possible zip bomb).');
      }

      if (ARCHIVE_EXT.test(path)) {
        nested.push(full);
        if (depth < MAX_NESTING_DEPTH) {
          try {
            walk(bytes, full, depth + 1);
          } catch {
            // A corrupt nested archive should not kill the whole open.
          }
        }
      } else if (CLASS_EXT.test(path)) {
        // Multi-release JAR handling (JEP 238): META-INF/versions/<N>/<path>
        // contains a version-specific override of the class at <path>. The base
        // version is always present, so skip the override to avoid duplicates.
        // Only applies to root-level entries (prefix === '') per the JAR spec.
        const mr = prefix ? null : path.match(MR_VERSION_RE);
        if (mr) {
          multiReleaseSkipped++;
          continue; // don't add to entries or classes
        }
        const entry: JarEntry = { path: full, bytes };
        all.push(entry);
        classes.push(entry);
        // Track Java version range from the class file's major_version field.
        const major = readMajorVersion(bytes);
        if (major === 0) {
          unreadableClasses++;
        } else {
          if (minMajor === 0 || major < minMajor) minMajor = major;
          if (major > maxMajor) maxMajor = major;
        }
      } else {
        all.push({ path: full, bytes });
      }
    }
  }

  walk(data, '', 0);

  return { entries: all, classEntries: classes, nestedJars: nested, filename, totalBytes, multiReleaseSkipped, minMajor, maxMajor, unreadableClasses };
}

/** "com/example/Foo.class" -> "com.example.Foo" */
export function pathToClassName(path: string): string {
  return path.replace(/\.class$/i, '').replace(/\//g, '.');
}

/** "com.example.Foo" -> "com/example/Foo.class" */
export function classNameToPath(name: string): string {
  return `${name.replace(/\./g, '/')}.class`;
}

/**
 * Classify a JAR's classes into "app code" vs "third-party dependency" buckets,
 * for source-export operations where you only want the user's own code.
 *
 * Two layouts are recognized:
 *
 * 1. Spring Boot fat JAR (executable JAR produced by spring-boot-maven-plugin):
 *      - BOOT-INF/classes/...          -> APP (the user's code)
 *      - BOOT-INF/lib/{name}.jar/...   -> LIB (bundled dependencies)
 *      - org/springframework/boot/loader/... -> BOOT_LOADER (Spring's launcher)
 *    Detection: at least one entry under BOOT-INF/classes/.
 *
 * 2. Any other JAR with nested archives (e.g. a plain jar that bundles deps):
 *      - classes at the root or in non-archive dirs  -> APP
 *      - classes living INSIDE a nested .jar/.zip    -> LIB
 *    Detection: the entry path starts with one of jar.nestedJars + "/".
 *
 * For a JAR with no nested archives and no BOOT-INF (the common case — e.g. a
 * single library), everything is APP and nothing is filtered.
 */
export type ClassScope = 'app' | 'lib' | 'loader';

export interface ScopeClassification {
  /** true if a Spring Boot fat-JAR layout was detected. */
  isSpringBoot: boolean;
  /** true if there are any nested archives (deps bundled inside). */
  hasNested: boolean;
  /** Per-class scope, keyed by entry.path for O(1) lookup. */
  scopeByPath: Map<string, ClassScope>;
  /** Counts per scope, for display. */
  counts: { app: number; lib: number; loader: number };
}

export function classifyClasses(jar: OpenedJar): ScopeClassification {
  const nestedJars = jar.nestedJars;
  const hasNested = nestedJars.length > 0;
  // Spring Boot detection: BOOT-INF/classes present (and typically BOOT-INF/lib too)
  const isSpringBoot = jar.classEntries.some((e) => e.path.startsWith('BOOT-INF/classes/'));
  const scopeByPath = new Map<string, ClassScope>();
  const counts = { app: 0, lib: 0, loader: 0 };

  // Precompute nested-jar prefixes for fast "is this class inside a dep?" checks.
  // For Spring Boot, deps live under BOOT-INF/lib/*.jar/...; for plain jars,
  // deps live under whatever nested path. We match by prefix.
  const nestedPrefixes = nestedJars.map((nj) => nj + '/');

  for (const e of jar.classEntries) {
    let scope: ClassScope;
    if (isSpringBoot) {
      if (e.path.startsWith('BOOT-INF/classes/')) {
        scope = 'app';
      } else if (e.path.startsWith('BOOT-INF/lib/') ||
                 nestedPrefixes.some((p) => e.path.startsWith(p))) {
        // BOOT-INF/lib/*.jar/... classes — bundled Spring/3rd-party deps
        scope = 'lib';
      } else if (e.path.startsWith('org/springframework/boot/loader/')) {
        // The repackaged Main-Class launcher (jar launcher). Not user code.
        scope = 'loader';
      } else {
        // Fallback inside a Spring Boot jar: classes not under BOOT-INF and not
        // in the loader. Treat as app (rare; e.g. shaded classes).
        scope = 'app';
      }
    } else if (hasNested) {
      // Plain jar with bundled deps: a class is "lib" iff it lives inside a
      // nested archive. Everything else is app.
      scope = nestedPrefixes.some((p) => e.path.startsWith(p)) ? 'lib' : 'app';
    } else {
      scope = 'app';
    }
    scopeByPath.set(e.path, scope);
    counts[scope]++;
  }

  return { isSpringBoot, hasNested, scopeByPath, counts };
}

/**
 * Filter a list of class entries to the requested scope.
 * `scope` is one of:
 *   - 'app'    (default) — only the user's application code
 *   - 'all'    — everything (matches the old behavior; use for "I want it all")
 *   - 'loader' — only the Spring Boot launcher (rarely useful; for debugging)
 */
export function filterByScope(
  entries: JarEntry[],
  classification: ScopeClassification,
  scope: 'app' | 'all' | 'loader' = 'app',
): JarEntry[] {
  if (scope === 'all') return entries;
  if (scope === 'loader') {
    return entries.filter((e) => classification.scopeByPath.get(e.path) === 'loader');
  }
  // 'app' — exclude lib AND loader
  return entries.filter((e) => classification.scopeByPath.get(e.path) === 'app');
}
