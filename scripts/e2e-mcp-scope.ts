// MCP scope test: verify open_jar reports source_scope, list_classes honors
// scope=app/all, and decompile_sources defaults to app-only for Spring Boot
// fat JARs (skipping BOOT-INF/lib deps + boot loader).
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { copyFileSync, existsSync } from 'node:fs';

const serverPath = resolve('packages/mcp/dist/index.js');
// Use the synthetic Spring Boot fat JAR built earlier; fall back to app.jar
// (which has no nested deps — scope should be a no-op there).
const sbJarSrc = 'C:\\Users\\Administrator\\AppData\\Local\\Temp\\opencode\\springboot-app.jar';
const sbJar = resolve('test/springboot-app.jar');
if (existsSync(sbJarSrc)) copyFileSync(sbJarSrc, sbJar);
const plainJar = resolve('test/app.jar');

const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
let nextId = 1;
const pending = new Map();

function send(method, params) {
  const id = nextId++;
  const msg = { jsonrpc: '2.0', method, params, id };
  child.stdin.write(JSON.stringify(msg) + '\n');
  return new Promise((r) => pending.set(id, r));
}

child.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
child.stderr.on('data', (d) => process.stderr.write(`[srv] ${d}`));

function parse(resp) { return JSON.parse(resp.result.content[0].text); }
function textOf(resp) { return resp.result.content[0].text; }

let failures = 0;
function check(label, cond, detail) {
  console.log(`${cond ? '✓' : '✗'} ${label}${cond ? '' : ' — ' + (detail || '')}`);
  if (!cond) failures++;
}

async function main() {
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scope-test', version: '1.0' } });

  // ===== Spring Boot fat JAR =====
  console.log('\n--- Spring Boot fat JAR ---');
  const open = parse(await send('tools/call', { name: 'open_jar', arguments: { path: sbJar } }));
  const jarId = open.jar_id;
  console.log('open_jar.source_scope:', JSON.stringify(open.source_scope));
  check('open_jar reports is_spring_boot=true', open.source_scope.is_spring_boot === true);
  check('open_jar reports app_classes=1', open.source_scope.app_classes === 1);
  check('open_jar reports lib_classes=1', open.source_scope.lib_classes === 1);
  check('open_jar reports loader_classes=1', open.source_scope.loader_classes === 1);
  check('open_jar hint mentions Spring Boot', /Spring Boot/i.test(open.source_scope.hint));

  // list_classes default (scope=app) — only App
  const listApp = parse(await send('tools/call', { name: 'list_classes', arguments: { jar_id: jarId } }));
  console.log('list_classes(default=app):', listApp.items.map(i => i.name).join(', '));
  check('list_classes scope=app returns 1 class', listApp.items.length === 1);
  check('list_classes scope=app returns com.example.App', listApp.items[0].name === 'com.example.App' || listApp.items[0].name.startsWith('BOOT-INF.classes.com.example.App'));
  check('list_classes scope reports app_classes=1', listApp.scope.app_classes === 1);

  // list_classes scope=all — all 3
  const listAll = parse(await send('tools/call', { name: 'list_classes', arguments: { jar_id: jarId, scope: 'all', limit: 500 } }));
  console.log('list_classes(scope=all):', listAll.items.map(i => i.name).join(', '));
  check('list_classes scope=all returns 3 classes', listAll.items.length === 3);

  // decompile_sources default (scope=app) — only App, no Core/Launcher
  const dsApp = textOf(await send('tools/call', { name: 'decompile_sources', arguments: { jar_id: jarId } }));
  console.log('decompile_sources(default=app) header:', dsApp.split('\n').slice(0, 3).join(' | '));
  check('decompile_sources scope=app contains "class App"', /\bclass\s+App\b/.test(dsApp));
  check('decompile_sources scope=app does NOT contain "class Core"', !/\bclass\s+Core\b/.test(dsApp));
  check('decompile_sources scope=app does NOT contain "class Launcher"', !/\bclass\s+Launcher\b/.test(dsApp));
  check('decompile_sources scope=app header says "app code only"', /app code only/i.test(dsApp));
  check('decompile_sources scope=app header mentions skipped', /skipped/i.test(dsApp));

  // decompile_sources scope=all — all 3
  const dsAll = textOf(await send('tools/call', { name: 'decompile_sources', arguments: { jar_id: jarId, scope: 'all' } }));
  console.log('decompile_sources(scope=all) header:', dsAll.split('\n').slice(0, 3).join(' | '));
  check('decompile_sources scope=all contains "class App"', /\bclass\s+App\b/.test(dsAll));
  check('decompile_sources scope=all contains "class Core"', /\bclass\s+Core\b/.test(dsAll));
  check('decompile_sources scope=all contains "class Launcher"', /\bclass\s+Launcher\b/.test(dsAll));

  // decompile_sources with pattern filter — scope=app + pattern="spring" -> 0 (App doesn't match)
  const dsPat = parse(await send('tools/call', { name: 'decompile_sources', arguments: { jar_id: jarId, scope: 'app', pattern: 'springframework' } }));
  check('decompile_sources scope=app pattern=springframework returns 0', dsAll !== dsPat && dsPat.decompiled === 0, JSON.stringify(dsPat));

  await send('tools/call', { name: 'close_jar', arguments: { jar_id: jarId } });

  // ===== Plain JAR (no nested deps) =====
  console.log('\n--- Plain JAR (no nested deps) ---');
  const open2 = parse(await send('tools/call', { name: 'open_jar', arguments: { path: plainJar } }));
  const jarId2 = open2.jar_id;
  console.log('open_jar.source_scope:', JSON.stringify(open2.source_scope));
  check('plain jar: is_spring_boot=false', open2.source_scope.is_spring_boot === false);
  check('plain jar: has_nested=false', open2.source_scope.has_nested === false);
  check('plain jar: app_classes=4', open2.source_scope.app_classes === 4);
  check('plain jar: lib_classes=0', open2.source_scope.lib_classes === 0);
  check('plain jar hint says no bundled dependencies', /no bundled dependencies/i.test(open2.source_scope.hint));

  // list_classes default on plain jar — all 4 (scope=app is a no-op)
  const listPlain = parse(await send('tools/call', { name: 'list_classes', arguments: { jar_id: jarId2, limit: 500 } }));
  check('plain jar list_classes(scope=app) returns all 4', listPlain.items.length === 4);

  // decompile_sources default on plain jar — all 4
  const dsPlain = textOf(await send('tools/call', { name: 'decompile_sources', arguments: { jar_id: jarId2 } }));
  check('plain jar decompile_sources(scope=app) has all 4 classes',
    /\bclass\s+Foo\b/.test(dsPlain) && /\bclass\s+Bar\b/.test(dsPlain) &&
    /\bclass\s+Hello\b/.test(dsPlain) && /\bclass\s+Sneaky\b/.test(dsPlain));

  await send('tools/call', { name: 'close_jar', arguments: { jar_id: jarId2 } });

  // ===== Tool count check =====
  const tools = await send('tools/list', {});
  const toolNames = tools.result.tools.map(t => t.name);
  console.log('\n--- Tool registry ---');
  console.log('tools (' + toolNames.length + '):', toolNames.join(', '));
  check('tools/list contains decompile_sources', toolNames.includes('decompile_sources'));
  check('tools/list contains list_classes (with scope param)', toolNames.includes('list_classes'));

  console.log(`\n${failures === 0 ? '✅ All MCP scope tests passed.' : '✗ ' + failures + ' check(s) failed.'}`);
  child.kill();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Test failed:', e);
  child.kill();
  process.exit(1);
});
