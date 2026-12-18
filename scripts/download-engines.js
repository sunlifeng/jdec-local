#!/usr/bin/env node
/**
 * Cross-platform engine downloader for jdec-local.
 * Works on Windows, Linux, and macOS — only requires Node.js 18+ (built-in fetch).
 *
 * Downloads all 4 decompiler JARs into engines/:
 *   Vineflower 1.12.0  — GitHub release
 *   CFR 0.152           — GitHub release
 *   Procyon 0.6.0       — GitHub release / JitPack fallback
 *   Fernflower           — JetBrains IntelliJ repository
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINES_DIR = resolve(__dirname, '..', 'engines');

const ENGINES = [
  {
    name: 'Vineflower 1.12.0',
    file: 'vineflower-1.12.0.jar',
    url: 'https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar',
    fallback: null,
  },
  {
    name: 'CFR 0.152',
    file: 'cfr-0.152.jar',
    url: 'https://github.com/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar',
    fallback: null,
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
    fallback: null,
  },
];

async function download(url, outPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length < 100000) throw new Error(`downloaded file too small (${buf.length} bytes)`);
  await writeFile(outPath, buf);
  return buf.length;
}

async function main() {
  await mkdir(ENGINES_DIR, { recursive: true });
  let allOk = true;

  for (const eng of ENGINES) {
    const outPath = resolve(ENGINES_DIR, eng.file);

    // Skip if already downloaded and valid
    if (existsSync(outPath)) {
      const size = statSync(outPath).size;
      if (size > 100000) {
        console.log(`  ${eng.name}: already downloaded (${(size / 1024).toFixed(0)} KB), skipping`);
        continue;
      }
    }

    console.log(`  Downloading ${eng.name}...`);
    try {
      const size = await download(eng.url, outPath);
      console.log(`    ✓ ${(size / 1024).toFixed(0)} KB`);
    } catch (e) {
      if (eng.fallback) {
        console.log(`    primary failed (${e.message}), trying fallback...`);
        try {
          const size = await download(eng.fallback, outPath);
          console.log(`    ✓ ${(size / 1024).toFixed(0)} KB (fallback)`);
        } catch (e2) {
          console.log(`    ✗ FAILED: ${e2.message}`);
          allOk = false;
        }
      } else {
        console.log(`    ✗ FAILED: ${e.message}`);
        allOk = false;
      }
    }
  }

  console.log(allOk ? '\n✓ All engines installed.' : '\n⚠ Some engines failed to download. See messages above.');
  if (!allOk) process.exit(1);
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
