/**
 * Engine JAR resolution + on-demand download.
 *
 * Used by both the MCP server (`packages/mcp`) and the Web UI
 * (`src/web/server.ts`) to locate the 4 decompiler engine JARs
 * (Vineflower / CFR / Procyon / Fernflower).
 *
 * Resolution order for the engines directory:
 *   1. JDEC_ENGINES_DIR env var  — explicit override (set by Electron / Docker / launchers)
 *   2. ~/.jdec/engines/           — user-scoped cache (created on first download)
 *   3. <repo>/engines/            — dev-time fallback (when running from a git checkout
 *                                   that already ran `npm run download-engines`)
 *
 * On first run with no engines present, `ensureEngines()` downloads the
 * missing JARs from their upstream release URLs. All log output goes to
 * stderr so it doesn't corrupt the MCP stdio channel (stdout is the protocol).
 */
import { existsSync, statSync } from 'node:fs';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

export interface EngineSpec {
  name: string;
  file: string;
  url: string;
  fallback?: string | null;
}

/** The 4 decompiler engines, same URLs as scripts/download-engines.js. */
export const ENGINE_SPECS: EngineSpec[] = [
  {
    name: 'Vineflower 1.12.0',
    file: 'vineflower-1.12.0.jar',
    url: 'https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar',
  },
  {
    name: 'CFR 0.152',
    file: 'cfr-0.152.jar',
    url: 'https://github.com/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar',
  },
  {
    name: 'Procyon 0.6.0',
    file: 'procyon-decompiler-0.6.0.jar',
    url: 'https://github.com/mstrobel/procyon/releases/download/v0.6.0/procyon-decompiler-0.6.0.jar',
    fallback: 'https://jitpack.io/com/github/mstrobel/procyon/procyon-decompiler/v0.6.0/procyon-decompiler-v0.6.0.jar',
  },
  {
    name: 'Fernflower (IntelliJ 243.28141.41)',
    file: 'fernflower.jar',
    url: 'https://jetbrains.com/intellij-repository/releases/com/jetbrains/intellij/java/java-decompiler-engine/243.28141.41/java-decompiler-engine-243.28141.41.jar',
  },
];

/**
 * Resolve the engines directory following the order documented above.
 * Returns an absolute path (which may not exist yet).
 */
export function resolveEnginesDir(): string {
  // 1. Explicit env override (Electron / Docker / launchers set this)
  if (process.env.JDEC_ENGINES_DIR) {
    return resolve(process.env.JDEC_ENGINES_DIR);
  }
  // 2. User-scoped cache: ~/.jdec/engines/ — survives npm upgrades, shared across projects
  const userCache = join(homedir(), '.jdec', 'engines');
  if (existsSync(userCache)) return userCache;
  // 3. Dev fallback: <this file's repo>/engines/ (only works in a git checkout where
  //    `npm run download-engines` was already run). When the core package is installed
  //    via npm (no git repo), this path won't exist and we fall through to userCache.
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/ -> ../../../../engines/  (packages/core/dist/engines.js -> repo root)
    const repoEngines = resolvePath(here, '..', '..', '..', '..', 'engines');
    if (existsSync(repoEngines)) return repoEngines;
  } catch {
    // import.meta.url may not be a file URL in some bundlers; ignore.
  }
  // Default to user cache (will be created on first download).
  return userCache;
}

/** True if the JAR at `path` looks valid (>100 KB; a real engine is always >300 KB). */
function isValidJar(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).size > 100_000;
  } catch {
    return false;
  }
}

export interface MissingEngine {
  spec: EngineSpec;
  outPath: string;
}

/** Returns the engines that are missing or invalid under `dir`. */
export function listMissingEngines(dir: string = resolveEnginesDir()): MissingEngine[] {
  return ENGINE_SPECS
    .map((spec) => ({ spec, outPath: join(dir, spec.file) }))
    .filter((e) => !isValidJar(e.outPath));
}

/** Download a single engine JAR. Throws on HTTP failure. */
async function downloadOne(spec: EngineSpec, outPath: string): Promise<number> {
  const tryUrl = async (url: string): Promise<number> => {
    const controller = new AbortController();
    // 30s per attempt — generous enough for slow connections, but bounded
    // so the server still becomes ready on a fully offline machine.
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length < 100_000) throw new Error(`downloaded file too small (${buf.length} bytes)`);
      await writeFile(outPath, buf);
      return buf.length;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    return await tryUrl(spec.url);
  } catch (e) {
    if (spec.fallback) return await tryUrl(spec.fallback);
    throw e;
  }
}

export interface EnsureOptions {
  /** If false, just return the status without downloading anything. */
  autoDownload?: boolean;
  /** Progress callback (default: console.error). Use null to silence. */
  onProgress?: ((msg: string) => void) | null;
}

export interface EnsureResult {
  dir: string;
  /** All 4 engine JAR paths that are now valid (post-download). */
  present: string[];
  /** Engines that still couldn't be obtained (download failed). */
  failed: EngineSpec[];
  /** True if a download was actually performed (vs everything already present). */
  downloaded: boolean;
}

/**
 * Ensure all 4 engine JARs are present under the resolved engines dir.
 * Downloads any that are missing. Safe to call at startup; idempotent.
 *
 * Default `onProgress` writes to stderr — important for MCP, where stdout
 * is the protocol channel and any stray bytes break the client.
 */
export async function ensureEngines(opts: EnsureOptions = {}): Promise<EnsureResult> {
  const { autoDownload = true, onProgress = ((m: string) => console.error(m)) as ((msg: string) => void) | null } = opts;
  const dir = resolveEnginesDir();
  const missing = listMissingEngines(dir);
  const present = ENGINE_SPECS
    .map((s) => join(dir, s.file))
    .filter((p) => isValidJar(p));

  if (missing.length === 0) {
    return { dir, present, failed: [], downloaded: false };
  }

  const result: EnsureResult = { dir, present, failed: [], downloaded: false };
  if (!autoDownload) {
    result.failed = missing.map((m) => m.spec);
    return result;
  }

  const log = (msg: string): void => { if (onProgress) onProgress(msg); };
  log(`[jdec] engines dir: ${dir}`);
  log(`[jdec] ${missing.length} engine(s) missing; downloading...`);
  await mkdir(dir, { recursive: true });

  for (const { spec, outPath } of missing) {
    log(`[jdec]   downloading ${spec.name}...`);
    try {
      const size = await downloadOne(spec, outPath);
      log(`[jdec]     ✓ ${(size / 1024).toFixed(0)} KB`);
      result.present.push(outPath);
      result.downloaded = true;
    } catch (e) {
      log(`[jdec]     ✗ FAILED: ${(e as Error).message}`);
      result.failed.push(spec);
    }
  }
  log(result.failed.length === 0
    ? '[jdec] all engines ready.'
    : `[jdec] ${result.failed.length} engine(s) still missing — decompilation may be limited.`);
  return result;
}
