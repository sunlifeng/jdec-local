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
