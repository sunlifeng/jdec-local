// End-to-end test for the Phase 3 Web UI HTTP API.
// Starts the server in-process on a random port, then exercises every endpoint.
import { createWebServer } from '../src/web/server.js';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';

const jarPath = resolve('test/app.jar');
const helloPath = resolve('test/hello.jar');

const server = createWebServer();
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as any).port;
const base = `http://127.0.0.1:${port}`;
console.log(`server on ${base}`);

async function api(path, opts) {
  const r = await fetch(base + path, opts);
  const txt = await r.text();
  let body;
  try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
  return { status: r.status, body };
}

async function main() {
  // 1. health
  let r = await api('/api/health');
  console.log(`health: ${r.status} ${JSON.stringify(r.body)}`);

  // 2. usage (engines)
  r = await api('/api/usage');
  console.log(`usage: ${r.body.engines.length} engines, available: ${r.body.available.join(',')}`);

  // 3. open by path
  r = await api('/api/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: jarPath }),
  });
  console.log(`open: ${r.body.filename} (${r.body.class_count} classes)`);
  const sid = r.body.jar_id;

  // 4. list classes
  r = await api(`/api/sessions/${sid}/classes?limit=500`);
  console.log(`classes: ${r.body.items.map((i) => i.name).join(', ')}`);

  // 5. class-info for Foo
  r = await api(`/api/sessions/${sid}/class-info?class=com.example.Foo`);
  console.log(`class-info Foo: super=${r.body.super_name}, methods=${r.body.methods.length}, has clinit? ${r.body.methods.some(m => m.name === '<clinit>')}`);

  // 6. bytecode for Foo.main
  r = await api(`/api/sessions/${sid}/bytecode?class=com.example.Foo&method=main`);
  console.log(`bytecode Foo.main: ${r.body.lines.length} instructions, stack=${r.body.stack}`);

  // 7. decompile Foo with vineflower
  r = await api(`/api/sessions/${sid}/decompile?class=com.example.Foo&engine=vineflower`);
  const lines = String(r.body.source).split('\n');
  console.log(`decompile Foo (vineflower): engine=${r.body.engine} cached=${r.body.cached}, first line: ${lines[0].trim()}`);

  // 8. decompile Foo with cfr (different engine)
  r = await api(`/api/sessions/${sid}/decompile?class=com.example.Foo&engine=cfr`);
  console.log(`decompile Foo (cfr): engine=${r.body.engine}, attempts: ${r.body.attempts.map(a=>`${a.engine}:${a.ok?'ok':'fail'}`).join(',')}`);

  // 9. search-strings
  r = await api(`/api/sessions/${sid}/search-strings?q=Hello&limit=50`);
  console.log(`search-strings "Hello": ${r.body.items.length} hits`);

  // 10. find-references: Bar.process
  r = await api(`/api/sessions/${sid}/find-references?class=com.example.Bar&method=process`);
  console.log(`find-references Bar.process: ${r.body.count} hits, caller: ${r.body.hits[0]?.caller.class_name}.${r.body.hits[0]?.caller.method_name}`);

  // 11. external-refs
  r = await api(`/api/sessions/${sid}/external-refs`);
  console.log(`external-refs: ${r.body.total_unique_owners} owners, jdk=${r.body.by_category.jdk} thirdparty=${r.body.by_category.thirdparty}`);
  const runtimeRef = r.body.refs.find(x => x.owner === 'java.lang.Runtime');
  console.log(`  java.lang.Runtime referenced_by: ${runtimeRef?.referenced_by.join(',')}`);

  // 12. static-initializers
  r = await api(`/api/sessions/${sid}/static-initializers`);
  console.log(`static-initializers: ${r.body.count} total, ${r.body.dangerous_count} dangerous`);
  for (const i of r.body.inits) {
    console.log(`  ${i.class_name} ${i.tags.length ? '['+i.tags.join(',')+']' : ''}`);
  }

  // 13. reachability from Foo.main
  r = await api(`/api/sessions/${sid}/reachability?class=com.example.Foo&method=main`);
  console.log(`reachability Foo.main: ${r.body.reachable_count} reachable (cycles: ${r.body.has_cycles})`);
  console.log(`  methods: ${r.body.reachable.map(n => `${n.class_name.split('.').pop()}.${n.method_name}`).join(', ')}`);

  // 13b. decompile-all: every top-level class concatenated as plain text
  const dall = await fetch(base + `/api/sessions/${sid}/decompile-all?engine=vineflower`);
  const dallText = await dall.text();
  const classMarkers = (dallText.match(/\/\*+\s+com\.example\.\w+\s+\*+\//g) || []).length;
  const hasPackage = dallText.includes('package com.example;');
  console.log(`decompile-all: status=${dall.status}, ${dallText.length} bytes, ${classMarkers} class blocks, hasPackage=${hasPackage}`);
  if (dall.status !== 200 || classMarkers === 0 || !hasPackage) {
    throw new Error(`decompile-all failed: status=${dall.status} blocks=${classMarkers} hasPackage=${hasPackage}`);
  }

  // 13c. ★ NEW: search-symbols — search classes/methods/fields by name
  r = await api(`/api/sessions/${sid}/search-symbols?q=main&limit=50`);
  console.log(`search-symbols "main": ${r.body.items.length} hits (total ${r.body.page.total}), kinds: ${[...new Set(r.body.items.map(i=>i.kind))].join(',')}`);
  const hasMainMethod = r.body.items.some(i => i.kind === 'method' && i.name === 'main');
  if (!hasMainMethod) throw new Error('search-symbols did not find main method');
  // search-symbols with kind filter
  r = await api(`/api/sessions/${sid}/search-symbols?q=Foo&kind=class`);
  console.log(`search-symbols "Foo" kind=class: ${r.body.items.length} hits, all class? ${r.body.items.every(i=>i.kind==='class')}`);

  // 13d. ★ NEW: list-strings — enumerate ALL string constants
  r = await api(`/api/sessions/${sid}/list-strings?limit=100`);
  console.log(`list-strings: ${r.body.items.length} items (total ${r.body.page.total}), has next: ${r.body.page.next_offset !== null}`);
  if (r.body.items.length === 0) throw new Error('list-strings returned 0 items');
  const tagSet = new Set();
  r.body.items.forEach(i => i.tags.forEach(t => tagSet.add(t)));
  console.log(`  tags seen: ${[...tagSet].join(', ') || '(none)'}`);
  // list-strings with tag filter
  if (tagSet.size > 0) {
    const firstTag = [...tagSet][0];
    r = await api(`/api/sessions/${sid}/list-strings?tag=${firstTag}&limit=10`);
    console.log(`list-strings tag=${firstTag}: ${r.body.items.length} items, all have tag? ${r.body.items.every(i=>i.tags.includes(firstTag))}`);
  }

  // 13e. ★ NEW: decompile with max_lines pagination
  r = await api(`/api/sessions/${sid}/decompile?class=com.example.Foo&engine=vineflower&max_lines=10`);
  const pagedLines = String(r.body.source).split('\n');
  console.log(`decompile max_lines=10: got ${pagedLines.length} lines (page total ${r.body.page.total}), next_offset=${r.body.page.next_offset}`);
  if (!r.body.page || r.body.page.next_offset === null) throw new Error('decompile pagination missing next_offset');

  // 13f. ★ NEW: session metadata includes coverage + java_version
  const summary = await api('/api/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: jarPath }) });
  const sid2 = summary.body.jar_id;
  console.log(`session metadata: java_version=${JSON.stringify(summary.body.java_version)}, coverage=${JSON.stringify(summary.body.coverage)}`);
  if (!summary.body.java_version || !summary.body.java_version.max_major) throw new Error('java_version missing in session summary');
  if (summary.body.coverage === undefined) throw new Error('coverage missing in session summary');
  await api(`/api/sessions/${sid2}`, { method: 'DELETE' });

  // 13g. ★ NEW: resource endpoint (text file inside JAR)
  r = await api(`/api/sessions/${sid}/resource?path=META-INF/MANIFEST.MF`);
  console.log(`resource MANIFEST.MF: status=${r.status}, encoding=${r.body.encoding}, has Manifest-Version: ${String(r.body.content||'').includes('Manifest-Version')}`);
  if (r.status !== 200 || !String(r.body.content||'').includes('Manifest-Version')) throw new Error('resource endpoint failed');

  // 13h. ★ NEW: constant-pool viewer
  r = await api(`/api/sessions/${sid}/constant-pool?class=com.example.Foo`);
  console.log(`constant-pool Foo: ${r.body.count} entries, tags: ${[...new Set(r.body.entries.map(e=>e.tag_name))].join(',')}`);
  if (r.status !== 200 || r.body.count < 5) throw new Error('constant-pool failed');
  const stringEntries = r.body.entries.filter(e => e.tag === 8);
  if (stringEntries.length === 0) throw new Error('no CONSTANT_String entries in Foo');
  console.log(`  ${stringEntries.length} String entries, first: #${stringEntries[0].index} = "${stringEntries[0].value}"`);

  // 13i. ★ NEW: JAR String Editor — edit a string constant
  const targetStr = stringEntries[0];
  r = await api(`/api/sessions/${sid}/edit-string`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'com/example/Foo.class', cp_index: targetStr.index, new_value: 'EDITED-TEST-VALUE' }),
  });
  console.log(`edit-string #${targetStr.index}: ok=${r.body.ok}, pending_edits=${r.body.pending_edits}, encoded_length=${r.body.encoded_length}`);
  if (!r.body.ok) throw new Error('edit-string failed');
  if (r.body.pending_edits !== 1) throw new Error(`expected 1 pending edit, got ${r.body.pending_edits}`);

  // 13j. ★ NEW: list-edits
  r = await api(`/api/sessions/${sid}/list-edits`);
  console.log(`list-edits: ${r.body.count} pending, path: ${r.body.edits[0]?.path}`);
  if (r.body.count !== 1) throw new Error(`expected 1 edit, got ${r.body.count}`);

  // 13k. ★ NEW: download-jar (verify modified JAR downloads and is a valid ZIP)
  const dlResponse = await fetch(base + `/api/sessions/${sid}/download-jar`);
  const dlBytes = new Uint8Array(await dlResponse.arrayBuffer());
  console.log(`download-jar: status=${dlResponse.status}, ${dlBytes.length} bytes, is ZIP: ${dlBytes[0]===0x50 && dlBytes[1]===0x4b}`);
  if (dlResponse.status !== 200 || dlBytes[0] !== 0x50 || dlBytes[1] !== 0x4b) throw new Error('download-jar failed or not a valid ZIP');

  // 13l. ★ NEW: clear-edits
  r = await api(`/api/sessions/${sid}/clear-edits`, { method: 'POST' });
  console.log(`clear-edits: cleared=${r.body.cleared}`);
  if (r.body.cleared !== 1) throw new Error(`expected 1 cleared, got ${r.body.cleared}`);

  // 14. static file: index.html
  const idx = await fetch(base + '/');
  const html = await idx.text();
  console.log(`GET /: ${idx.status}, ${html.length} bytes html, has title: ${html.includes('<title>') && html.toLowerCase().includes('java decompiler')}`);

  // 15. upload (raw jar bytes)
  const fs = await import('node:fs/promises');
  const buf = await fs.readFile(helloPath);
  r = await api('/api/upload', { method: 'POST', headers: { 'x-filename': 'hello.jar' }, body: buf });
  console.log(`upload hello.jar: ${r.body.filename} (${r.body.class_count} classes)`);

  // 16. close session
  r = await api(`/api/sessions/${sid}`, { method: 'DELETE' });
  console.log(`close session: ok=${r.body.ok}`);

  console.log('\n✅ All Phase 3 web API tests passed.');
  server.close();
  process.exit(0);
}

main().catch((e) => {
  console.error('Web e2e test failed:', e);
  server.close();
  process.exit(1);
});
