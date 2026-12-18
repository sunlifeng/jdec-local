import { unzipSync } from 'fflate';

// A single entry inside a (possibly nested) JAR.
export interface JarEntry {
  /** Path inside the archive, e.g. "com/example/Foo.class" or "META-INF/MANIFEST.MF". */
  path: string;
  bytes: Uint8Array;
  /**
   * True when `bytes` was deliberately dropped to save memory (e.g. classes
   * inside a Spring Boot fat JAR's BOOT-INF/lib/*.jar). When true, callers
   * that need the actual bytes must call {@link resolveEntryBytes} — which
   * re-extracts the entry from the archive buffer kept in {@link OpenedJar.rootBuffer}.
   * Browse/list operations only need the path, so they ignore this.
   */
  lazy?: boolean;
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
  /**
   * The original (post-Spring-Boot-prefix-strip) archive buffer, retained ONLY
   * when some entries were marked `lazy` and `lazyEntries` is non-empty.
   * Used by {@link resolveEntryBytes} to re-extract a single entry on demand.
   * Released by {@link releaseRootBuffer} once no longer needed.
   */
  rootBuffer?: Uint8Array;
  /**
   * Map of dotted-or-path key -> the raw bytes of the parent nested archive
   * that contains this lazy entry, so {@link resolveEntryBytes} can re-extract
   * a single class from a specific nested jar without re-walking everything.
   * Keyed by full entry path prefix (e.g. "BOOT-INF/lib/spring-core-6.1.jar").
   */
  lazyParentArchives?: Map<string, { archivePath: string; buffer: Uint8Array }>;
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

// Sentinel zero-byte buffer used for lazy entries (Spring Boot fat JARs).
// Re-using one shared empty buffer avoids allocating 43k empty ArrayBuffers
// for an 87MB Spring Boot admin JAR's lib classes.
const EMPTY_BYTES = new Uint8Array(0);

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
  let isZip = data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
  const isClassMagic = data.length >= 4 && data[0] === 0xca && data[1] === 0xfe && data[2] === 0xba && data[3] === 0xbe;

  // ★ Spring Boot "fully executable" JAR handling.
  // spring-boot-maven-plugin with <executable>true</executable> (or
  // <layout>ZIP</layout>) prepends a bash startup script to the JAR so the
  // file can be run as ./app.jar. The real ZIP content starts later, at the
  // first PK\x03\x04 local-file header. `java -jar` skips the prefix; we must
  // too, otherwise unzipSync sees "#!/bin/bash" and bails out as "not a ZIP".
  // We scan at most the first 2 MB for the signature (scripts are typically a
  // few KB; 2 MB is a safe upper bound that won't miss on real fat JARs).
  if (!isZip && !isClassMagic && data.length > 4) {
    const SCAN_LIMIT = Math.min(data.length, 2 * 1024 * 1024);
    for (let i = 0; i + 4 <= SCAN_LIMIT; i++) {
      if (data[i] === 0x50 && data[i + 1] === 0x4b && data[i + 2] === 0x03 && data[i + 3] === 0x04) {
        // Found the real ZIP start. Slice from here — the central directory
        // at the tail is already at the right absolute offset for this slice.
        data = data.subarray(i);
        isZip = true;
        break;
      }
    }
  }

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

  // Preflight: detect Spring Boot fat-JAR layout so we can mark the bundled
  // BOOT-INF/lib/*.jar contents as lazy (drop their bytes from memory; ~300MB
  // for a typical fat JAR) and re-extract them on demand when actually needed.
  // Without this, opening an 87MB Spring Boot admin JAR OOMs at 4GB heap.
  let isSpringBootFat = false;
  try {
    const top = unzipSync(data, { filter: (f) => f.size <= 4 * 1024 && /BOOT-INF\/classes\//.test(f.name) });
    isSpringBootFat = Object.keys(top).some((n) => n.startsWith('BOOT-INF/classes/'));
  } catch {
    // If the preflight unzip fails, the main walk below will fail too; ignore here.
  }
  // For lazy re-extraction we keep the root archive buffer around. We only
  // retain it when there's something lazy to resolve later (otherwise we waste
  // ~90MB of RAM for nothing on plain JARs that have no nested deps).
  const lazyParentArchives = new Map<string, { archivePath: string; buffer: Uint8Array }>();
  let droppedLazyBytes = 0;

  const walk = (zipData: Uint8Array, prefix: string, depth: number, lazyParent: boolean) => {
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

      if (ARCHIVE_EXT.test(path)) {
        nested.push(full);
        if (depth < MAX_NESTING_DEPTH) {
          // Spring Boot memory-saving: for BOOT-INF/lib/*.jar we keep the
          // archive buffer (so we can later re-extract a single class on
          // demand) but ask the recursive walk to mark ALL its child entries
          // lazy — they won't retain their own bytes.
          const isLibArchive = (isSpringBootFat && full.startsWith('BOOT-INF/lib/')) || lazyParent;
          if (isLibArchive && !lazyParent) {
            // Only record the buffer at the lib-jar boundary (the first lazy
            // level); deeper nesting re-uses the parent's buffer via the map.
            lazyParentArchives.set(full, { archivePath: full, buffer: bytes });
          }
          try {
            walk(bytes, full, depth + 1, isLibArchive);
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
        // Spring Boot memory-saving: classes inside a BOOT-INF/lib/*.jar (and
        // ONLY those — app/loader class bytes are kept) become lazy. We still
        // read the major_version (cheap, 2 bytes) for the version-range stat
        // but drop the bytes themselves.
        if (lazyParent) {
          const entry: JarEntry = { path: full, bytes: EMPTY_BYTES, lazy: true };
          all.push(entry);
          classes.push(entry);
          droppedLazyBytes += bytes.byteLength;
          totalBytes += bytes.byteLength; // count toward budget but don't retain
          if (totalBytes > MAX_TOTAL_BYTES) {
            throw new Error('Archive exceeds 1GB uncompressed budget (possible zip bomb).');
          }
          const major = readMajorVersion(bytes);
          if (major === 0) {
            unreadableClasses++;
          } else {
            if (minMajor === 0 || major < minMajor) minMajor = major;
            if (major > maxMajor) maxMajor = major;
          }
        } else {
          const entry: JarEntry = { path: full, bytes };
          all.push(entry);
          classes.push(entry);
          totalBytes += bytes.byteLength;
          if (totalBytes > MAX_TOTAL_BYTES) {
            throw new Error('Archive exceeds 1GB uncompressed budget (possible zip bomb).');
          }
          // Track Java version range from the class file's major_version field.
          const major = readMajorVersion(bytes);
          if (major === 0) {
            unreadableClasses++;
          } else {
            if (minMajor === 0 || major < minMajor) minMajor = major;
            if (major > maxMajor) maxMajor = major;
          }
        }
      } else {
        // Resource (text/xml/properties/...). Keep bytes outright for app
        // resources; for resources inside BOOT-INF/lib jars we skip entirely
        // (they're transitive dep resources, e.g. META-INF of a dep jar).
        if (lazyParent) {
          // Skip: don't even add the resource to entries — saves memory and
          // also avoids polluting the tree with dep resources.
          totalBytes += bytes.byteLength;
          droppedLazyBytes += bytes.byteLength;
        } else {
          all.push({ path: full, bytes });
          totalBytes += bytes.byteLength;
          if (totalBytes > MAX_TOTAL_BYTES) {
            throw new Error('Archive exceeds 1GB uncompressed budget (possible zip bomb).');
          }
        }
      }
    }
  };

  walk(data, '', 0, false);

  // Only retain the per-lib-jar buffers when there really are lazy entries to
  // resolve later. Plain JARs (no Spring Boot, no nested deps) get an empty
  // map and we don't hold anything extra in memory.
  const hasLazy = lazyParentArchives.size > 0;
  return {
    entries: all,
    classEntries: classes,
    nestedJars: nested,
    filename,
    totalBytes,
    multiReleaseSkipped,
    minMajor,
    maxMajor,
    unreadableClasses,
    // Retained for on-demand re-extraction of lazy entries. Callers should
    // release these (releaseRootBuffer) when the session closes.
    lazyParentArchives: hasLazy ? lazyParentArchives : undefined,
  };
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
 * Resolve the actual bytes of a lazy entry on demand.
 *
 * Lazy entries (Spring Boot fat JAR lib classes) had their bytes dropped at
 * open time to save memory. This re-extracts the single entry from the cached
 * parent archive buffer (the BOOT-INF/lib/*.jar that contained it).
 *
 * Returns the freshly-decompressed bytes, or EMPTY_BYTES if the entry can't
 * be re-extracted (parent archive was released/corrupt/missing).
 *
 * Performance: each call unzips the parent lib jar again. To avoid repeated
 * work across many calls into the same lib jar, callers may want to cache
 * the extracted bytes themselves (e.g. classCache in sessions.ts).
 */
export function resolveEntryBytes(jar: OpenedJar, entry: JarEntry): Uint8Array {
  if (!entry.lazy) return entry.bytes;
  const parents = jar.lazyParentArchives;
  if (!parents || parents.size === 0) return EMPTY_BYTES;
  // Find the parent lib archive that contains this entry. The entry's path
  // is "<libJarPath>/<innerPath>"; the lib jar path is the longest prefix in
  // the parents map that's a prefix of entry.path + '/'.
  let bestKey: string | null = null;
  for (const key of parents.keys()) {
    if (entry.path.startsWith(key + '/')) {
      if (!bestKey || key.length > bestKey.length) bestKey = key;
    }
  }
  if (!bestKey) return EMPTY_BYTES;
  const parent = parents.get(bestKey)!;
  // Re-extract just this single entry from the parent archive.
  try {
    const inner = entry.path.slice(bestKey.length + 1); // strip "lib.jar/"
    const all = unzipSync(parent.buffer, { filter: (f) => f.name === inner });
    return all[inner] || EMPTY_BYTES;
  } catch {
    return EMPTY_BYTES;
  }
}

/**
 * Release the retained root/parent archive buffers held for lazy re-extraction.
 * Call this when the session is closed so the ~tens-of-MB of lib-jar buffers
 * don't leak across many opens.
 */
export function releaseRootBuffer(jar: OpenedJar): void {
  if (jar.lazyParentArchives) {
    jar.lazyParentArchives.clear();
    jar.lazyParentArchives = undefined;
  }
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
