/**
 * Locates a Java 17+ runtime for spawning decompiler engines.
 *
 * Resolution order (highest priority first):
 *   1. JDEC_JAVA_BIN env var        — explicit override (set by launcher/Electron)
 *   2. Bundled JRE in resourcesPath — jdec-electron ships an optional OpenJDK JRE
 *   3. JAVA_HOME env var            — standard JDK/JRE install location
 *   4. "java" on PATH                — system-wide install (requires user to have Java)
 *
 * The "both supported" strategy: production builds bundle a JRE (path 2 works
 * out of the box), but if the bundled JRE is missing the app still falls back
 * to the user's system Java (path 3/4). A "portable" build omits the JRE and
 * relies entirely on the user's Java.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface JavaInfo {
  /** Absolute path to the java binary, or "java" to mean PATH lookup. */
  bin: string;
  /** Where it came from, for display in the About/Settings panel. */
  source: 'env' | 'bundled' | 'java-home' | 'path';
  /** True if found via an explicit path (not PATH lookup). */
  resolved: boolean;
}

const EXE = process.platform === 'win32' ? 'java.exe' : 'java';

/**
 * Find a Java runtime. When running under Electron, `resourcesPath` points at
 * the app's resources directory (dev: the project root). Pass `resourcesPath`
 * explicitly so this module stays decoupled from the `electron` import.
 */
export function resolveJava(resourcesPath?: string): JavaInfo {
  // 1. Explicit env override
  if (process.env.JDEC_JAVA_BIN) {
    return { bin: process.env.JDEC_JAVA_BIN, source: 'env', resolved: true };
  }

  // 2. Bundled JRE: <resources>/jre/bin/java(.exe)
  if (resourcesPath) {
    const bundled = join(resourcesPath, 'jre', 'bin', EXE);
    if (existsSync(bundled)) {
      return { bin: bundled, source: 'bundled', resolved: true };
    }
  }

  // 3. JAVA_HOME
  if (process.env.JAVA_HOME) {
    const jh = join(process.env.JAVA_HOME, 'bin', EXE);
    if (existsSync(jh)) {
      return { bin: jh, source: 'java-home', resolved: true };
    }
  }

  // 4. PATH
  return { bin: 'java', source: 'path', resolved: false };
}

/**
 * Returns a human-readable label for the resolved Java, for the UI.
 */
export function javaLabel(info: JavaInfo): string {
  switch (info.source) {
    case 'env': return `Java (env override): ${info.bin}`;
    case 'bundled': return `Java (bundled JRE): ${info.bin}`;
    case 'java-home': return `Java (JAVA_HOME): ${info.bin}`;
    case 'path': return 'Java (system PATH)';
  }
}
