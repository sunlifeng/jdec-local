#!/usr/bin/env node
/**
 * Downloads a portable Eclipse Temurin JRE (Java 17 LTS) into ./jre/, used only
 * by the "full" Electron build (`npm run dist:full`) to ship a self-contained
 * app that needs no system Java.
 *
 * Layout after success:
 *   jre/bin/java(.exe)          ← the binary the app spawns
 *   jre/lib/...                 ← runtime libraries
 *
 * Strategy:
 *   - Detect platform/arch, hit the Adoptium binary API for a JRE archive.
 *   - Extract with the system `tar` (Windows 10+ bsdtar handles .zip; mac/linux
 *     handle .tar.gz). Flatten the single top-level dir into ./jre/.
 *   - On any failure (network, 404, corrupt): create an empty ./jre/ with a
 *     README so `electron-builder`'s extraResource copy doesn't fail. The app
 *     then falls back to the user's system Java at runtime ("both supported").
 *
 * This is OPTIONAL — `npm run dist` (portable) never calls this script.
 */
import { writeFile, mkdir, rm, readdir, stat, rename, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const JRE_DIR = resolve(ROOT, 'jre');
const TMP = resolve(ROOT, '.jre-tmp');

function detectAsset() {
  const p = process.platform;
  const a = process.arch;
  let os, arch, ext;
  if (p === 'win32') { os = 'windows'; ext = 'zip'; }
  else if (p === 'darwin') { os = 'mac'; ext = 'tar.gz'; }
  else { os = 'linux'; ext = 'tar.gz'; }
  if (a === 'arm64') arch = 'aarch64';
  else if (a === 'x64') arch = 'x64';
  else throw new Error('Unsupported arch: ' + a);
  return { os, arch, ext };
}

async function download(url, outPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length < 5_000_000) throw new Error('download too small (' + buf.length + ' bytes)');
  await writeFile(outPath, buf);
  return buf.length;
}

/** Move the contents of the archive's single top-level dir up into destDir. */
async function flattenTopLevel(extractRoot, destDir) {
  const entries = await readdir(extractRoot, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory());
  const files = entries.filter((e) => !e.isDirectory());
  if (dirs.length === 1 && files.length === 0) {
    // Single top dir — flatten it
    const top = join(extractRoot, dirs[0].name);
    const inner = await readdir(top, { withFileTypes: true });
    await mkdir(destDir, { recursive: true });
    for (const e of inner) {
      await rename(join(top, e.name), join(destDir, e.name));
    }
  } else {
    // No single top dir — move everything as-is
    await mkdir(destDir, { recursive: true });
    for (const e of entries) {
      await rename(join(extractRoot, e.name), join(destDir, e.name));
    }
  }
}

async function main() {
  // Idempotent: if jre/bin/java already present, skip.
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  if (existsSync(join(JRE_DIR, 'bin', exe))) {
    console.log('JRE already present at jre/bin/' + exe + ', skipping download.');
    return;
  }

  const { os, arch, ext } = detectAsset();
  const url = `https://api.adoptium.net/v3/binary/latest/17/ga/${os}/${arch}/jre/hotspot/normal/eclipse`;
  console.log('Downloading Temurin JRE 17 (' + os + '/' + arch + ')...');
  console.log('  ' + url);

  await rm(JRE_DIR, { recursive: true, force: true });
  await rm(TMP, { recursive: true, force: true });
  await mkdir(TMP, { recursive: true });

  const archivePath = join(TMP, 'jre.' + ext);
  try {
    const size = await download(url, archivePath);
    console.log('  downloaded ' + (size / 1024 / 1024).toFixed(1) + ' MB');

    const extractDir = join(TMP, 'extracted');
    await mkdir(extractDir, { recursive: true });
    // tar -xf handles both .zip (Win bsdtar) and .tar.gz
    execSync(`tar -xf "${archivePath}" -C "${extractDir}"`, { stdio: 'pipe' });
    console.log('  extracted');

    await flattenTopLevel(extractDir, JRE_DIR);
    console.log('  flattened into jre/');

    // Verify
    if (existsSync(join(JRE_DIR, 'bin', exe))) {
      console.log('✓ JRE ready at jre/bin/' + exe);
      // Smoke-test it
      try {
        const v = execSync('"' + join(JRE_DIR, 'bin', exe) + '" -version', { stdio: ['ignore', 'pipe', 'pipe'] });
        console.log('  ' + (v.toString() || '').split('\n')[0]);
      } catch {
        const e = execSync('"' + join(JRE_DIR, 'bin', exe) + '" -version', { stdio: ['ignore', 'ignore', 'pipe'] });
        console.log('  ' + e.toString().split('\n')[0]);
      }
    } else {
      throw new Error('jre/bin/' + exe + ' not found after extraction');
    }
  } catch (e) {
    console.log('⚠ JRE download/extract FAILED: ' + e.message);
    console.log('  Creating empty jre/ so electron-builder still works.');
    console.log('  The app will fall back to system Java at runtime.');
    await rm(JRE_DIR, { recursive: true, force: true });
    await mkdir(join(JRE_DIR), { recursive: true });
    await writeFile(join(JRE_DIR, 'README.txt'),
      'No bundled JRE was downloaded. The app uses your system Java (PATH/JAVA_HOME).\n' +
      'To bundle a JRE, fix network access and re-run `npm run prepare-jre`.\n');
    // Don't fail the build — "both supported" strategy tolerates a missing JRE.
  } finally {
    await rm(TMP, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
