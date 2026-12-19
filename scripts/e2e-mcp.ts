// End-to-end MCP protocol test: starts the server as a child process on stdio,
// sends initialize -> open_jar -> decompile, and prints results.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const serverPath = resolve('packages/mcp/dist/index.js');
const jarPath = resolve('test/hello.jar');

const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
let nextId = 1;
const pending = new Map();

function send(method, params, isNotification = false) {
  const id = isNotification ? undefined : nextId++;
  const msg = { jsonrpc: '2.0', method, params };
  if (id !== undefined) msg.id = id;
  child.stdin.write(JSON.stringify(msg) + '\n');
  if (id !== undefined) {
    return new Promise((resolve_) => pending.set(id, resolve_));
  }
}

child.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

child.stderr.on('data', (d) => process.stderr.write(`[srv] ${d}`));

async function main() {
  // 1. initialize
  const init = await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e-test', version: '1.0' },
  });
  console.log(`initialize: ${init.result.serverInfo.name} v${init.result.serverInfo.version}`);

  // 2. open_jar
  const open = await send('tools/call', { name: 'open_jar', arguments: { path: jarPath } });
  const openResult = JSON.parse(open.result.content[0].text);
  console.log(`open_jar: ${openResult.filename} | ${openResult.class_count} classes | java ${openResult.java.min_major}-${openResult.java.max_major}`);
  const jarId = openResult.jar_id;

  // 3. list_classes
  const list = await send('tools/call', { name: 'list_classes', arguments: { jar_id: jarId } });
  const listResult = JSON.parse(list.result.content[0].text);
  console.log(`list_classes: ${listResult.items.map((i) => i.name).join(', ')}`);

  // 4. search_strings
  const ss = await send('tools/call', { name: 'search_strings', arguments: { jar_id: jarId, q: 'Hello' } });
  const ssResult = JSON.parse(ss.result.content[0].text);
  console.log(`search_strings("Hello"): ${ssResult.items.length} hits`);
  ssResult.items.forEach((i) => console.log(`  [${i.tags.join(',')}] ${i.preview}`));

  // 5. decompile (full class)
  const dc = await send('tools/call', { name: 'decompile', arguments: { jar_id: jarId, class_name: 'com.example.Hello' } });
  console.log(`\ndecompile (full class):`);
  console.log(dc.result.content[0].text.split('\n').slice(0, 12).join('\n') + '\n  ...');

  // 6. decompile (method slice)
  const dcm = await send('tools/call', { name: 'decompile', arguments: { jar_id: jarId, class_name: 'com.example.Hello', method_name: 'report' } });
  console.log(`\ndecompile (method=report):`);
  console.log(dcm.result.content[0].text);

  // 7. get_usage
  const usage = await send('tools/call', { name: 'get_usage', arguments: {} });
  const usageResult = JSON.parse(usage.result.content[0].text);
  console.log(`get_usage: ${usageResult.open_sessions.length} session(s) open`);

  // 8. close_jar
  const close = await send('tools/call', { name: 'close_jar', arguments: { jar_id: jarId } });
  console.log(`close_jar: ${JSON.parse(close.result.content[0].text).ok}`);

  console.log('\n✅ All MCP end-to-end tests passed.');
  child.kill();
  process.exit(0);
}

main().catch((e) => {
  console.error('E2E test failed:', e);
  child.kill();
  process.exit(1);
});
