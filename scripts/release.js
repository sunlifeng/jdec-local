#!/usr/bin/env node
/**
 * Creates a distributable source package of jdec-local.
 *
 * Produces two files:
 *   jdec-local-src.zip     — source only (no engines, recipient runs `npm run setup`)
 *   jdec-local-full.zip    — source + pre-downloaded engines (ready to build immediately)
 *
 * Usage:
 *   node scripts/release.js              # creates both zips in dist-release/
 *   node scripts/release.js --full       # only the full zip (with engines)
 *   node scripts/release.js --src        # only the source zip
 */
import { createWriteStream, mkdirSync, existsSync, statSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const OUT_DIR = resolve(ROOT, 'dist-release');

// Files/dirs to EXCLUDE from the source package entirely
const EXCLUDE_DIRS = new Set([
  'node_modules', 'dist', 'dist-release', '.git', 'reference', 'engines', 'test/out',
]);
const EXCLUDE_FILES = new Set([
  'BUILD.md',
  '.filelist.txt',
  'verify-err.txt', 'verify-out.txt',
]);

// Engine JARs to include ONLY in the "full" package
const ENGINE_JARS = [
  'engines/vineflower-1.12.0.jar',
  'engines/cfr-0.152.jar',
  'engines/procyon-decompiler-0.6.0.jar',
  'engines/fernflower.jar',
];

/** Recursively collect all files under a directory, relative to root. */
function collectFiles(dir, base = '') {
  const files = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    // Skip excluded directories
    if (entry.isDirectory() && EXCLUDE_DIRS.has(entry.name)) continue;
    // Skip excluded files
    if (!entry.isDirectory() && EXCLUDE_FILES.has(entry.name)) continue;
    // Skip junk logs
    if (!entry.isDirectory() && (entry.name.startsWith('hs_err_pid') || entry.name.startsWith('replay_pid'))) continue;
    if (entry.isDirectory()) {
      files.push(...collectFiles(join(dir, entry.name), rel));
    } else {
      files.push(rel);
    }
  }
  return files;
}

/** Create a zip file from a list of relative paths.
 *  Uses `tar` (available on Windows 10+, Linux, macOS) to create a zip archive.
 */
async function createZip(zipPath, fileList, includeEngines) {
  const fileListWithEngines = includeEngines
    ? [...fileList, ...ENGINE_JARS.filter(j => existsSync(resolve(ROOT, j)))]
    : fileList;

  // Write file list to a temp file for tar's -T option
  const listPath = resolve(OUT_DIR, '.filelist.txt');
  await writeFile(listPath, fileListWithEngines.join('\n'), 'utf-8');

  try {
    // tar -a: auto-detect format from .zip extension
    // -T: read file list from file
    // -C: change directory to root so paths are relative
    execSync(`tar -a -cf "${zipPath}" -C "${ROOT}" -T "${listPath}"`, { stdio: 'pipe' });
  } catch {
    // Fallback: PowerShell Compress-Archive (slower but always available on Windows)
    if (process.platform === 'win32') {
      // Compress-Archive has a 260-char path limit and is slow with many files,
      // but works as a fallback. Pass paths in batches to avoid command-line length limits.
      const items = fileListWithEngines.map(f => `"${resolve(ROOT, f)}"`).join(',');
      execSync(`powershell -NoProfile -Command "Compress-Archive -Path ${items} -DestinationPath '${zipPath}' -Force"`, { stdio: 'pipe' });
    } else {
      execSync(`cd "${ROOT}" && zip -q "${zipPath}" ${fileListWithEngines.map(f => `"${f}"`).join(' ')}`, { stdio: 'pipe' });
    }
  }

  const size = statSync(zipPath).size;
  return size;
}

async function main() {
  const args = process.argv.slice(2);
  const makeFull = !args.includes('--src');
  const makeSrc = !args.includes('--full');

  await mkdir(OUT_DIR, { recursive: true });

  // First, make sure the project compiles cleanly
  console.log('Verifying build...');
  try {
    execSync('npx tsc', { cwd: ROOT, stdio: 'pipe' });
    console.log('  ✓ Build OK');
  } catch {
    console.error('  ✗ Build failed! Fix errors before creating release.');
    process.exit(1);
  }

  // Collect source files
  const files = collectFiles(ROOT);
  console.log(`Found ${files.length} source files`);

  // Generate a BUILD.md quick-start guide to include in the package
  const buildGuide = generateBuildGuide();
  await writeFile(resolve(ROOT, 'BUILD.md'), buildGuide);
  files.push('BUILD.md');

  const version = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf-8')).version;
  const date = new Date().toISOString().slice(0, 10);

  if (makeSrc) {
    const zipName = `jdec-local-${version}-src-${date}.zip`;
    const zipPath = resolve(OUT_DIR, zipName);
    console.log(`\nCreating source-only package: ${zipName}`);
    const size = await createZip(zipPath, files, false);
    console.log(`  ✓ ${(size / 1024 / 1024).toFixed(1)} MB`);
    console.log(`  Recipient runs: npm ci && npm run download-engines && npm run build`);
  }

  if (makeFull) {
    // Check engines exist
    const missingEngines = ENGINE_JARS.filter(j => !existsSync(resolve(ROOT, j)));
    if (missingEngines.length > 0) {
      console.log('\nDownloading engines for full package...');
      execSync('npm run download-engines', { cwd: ROOT, stdio: 'inherit' });
    }

    const zipName = `jdec-local-${version}-full-${date}.zip`;
    const zipPath = resolve(OUT_DIR, zipName);
    console.log(`\nCreating full package (with engines): ${zipName}`);
    const size = await createZip(zipPath, files, true);
    console.log(`  ✓ ${(size / 1024 / 1024).toFixed(1)} MB`);
    console.log(`  Recipient runs: npm ci && npm run build  (engines pre-included)`);
  }

  // Clean up BUILD.md (don't leave it in the working dir)
  try { rmSync(resolve(ROOT, 'BUILD.md'), { force: true }); } catch {}
  try { rmSync(resolve(OUT_DIR, '.filelist.txt'), { force: true }); } catch {}

  console.log('\n✓ Release packages created in dist-release/');
}

function generateBuildGuide() {
  return `# jdec-local — Build Guide

## Quick Start

\`\`\`bash
# 1. Install dependencies + download decompiler engines + compile TypeScript
npm run setup

# 2. Run the Web UI (http://localhost:8787)
npm run web

# OR run the MCP server (for Claude Code / Cursor)
npm start
\`\`\`

## Prerequisites

- **Node.js 18+** — check with \`node -v\`
- **Java 17+** on PATH — needed to run the decompiler engines. Check with \`java -version\`

## Step-by-step

### 1. Install dependencies

\`\`\`bash
npm ci
\`\`\`

### 2. Download decompiler engines (skip if using the "full" package)

\`\`\`bash
npm run download-engines
\`\`\`

This downloads 4 JAR files (~7.6 MB total) into \`engines/\`:
- Vineflower 1.12.0 (default engine)
- CFR 0.152
- Procyon 0.6.0
- Fernflower (IntelliJ 2024.3)

### 3. Compile TypeScript

\`\`\`bash
npm run build
\`\`\`

Output goes to \`dist/src/\`. Entry points:
- MCP server: \`node packages/mcp/dist/index.js\`
- Web UI: \`node dist/src/web/main.js\`

### 4. Run

**Web UI** (browser-based decompiler):
\`\`\`bash
npm run web          # dev mode (tsx, hot)
# or
npm run web:build    # compiled mode
\`\`\`
Then open http://localhost:8787

**MCP server** (for AI coding assistants):
\`\`\`bash
npm start            # stdio transport
\`\`\`

Register with Claude Code:
\`\`\`bash
claude mcp add jdec -- "node" "/path/to/jdec-local/packages/mcp/dist/index.js"
\`\`\`

## Verify with tests

\`\`\`bash
npm run e2e:web      # Web API tests (30+ checks)
npm run e2e:mcp      # MCP protocol tests
npm run e2e:engines  # 4-engine fallback tests
\`\`\`

## Docker (alternative — no local Java/Node needed)

\`\`\`bash
docker build -t jdec-local .
docker run -p 8787:8787 jdec-local
\`\`\`

## Troubleshooting

- **\`java: not found\`** — install Java 17+ and ensure it's on PATH
- **\`engines not found\`** — run \`npm run download-engines\` first
- **Port 8787 in use** — set \`JDEC_WEB_PORT=9000\` env var
- **Large JAR slow** — first decompile is slow (cold Java start); subsequent ones are cached
`;
}

main().catch(e => {
  console.error('Release failed:', e.message);
  process.exit(1);
});
