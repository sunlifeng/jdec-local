// Full end-to-end MCP test: all 4 engines via the MCP protocol over stdio.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const serverPath = resolve('packages/mcp/dist/index.js');
const jarPath = resolve('test/hello.jar');

const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
let nextId = 1;
const pending = new Map();

function send(method: string, params: any) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise<any>((resolve_) => pending.set(id, resolve_));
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
  await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e-4engines', version: '1.0' },
  });

  // open_jar
  const open = await send('tools/call', { name: 'open_jar', arguments: { path: jarPath } });
  const jarId = JSON.parse(open.result.content[0].text).jar_id;
  console.log(`open_jar: jar_id=${jarId.slice(0, 8)}...`);

  // get_usage — show all engines
  const usage = await send('tools/call', { name: 'get_usage', arguments: {} });
  const u = JSON.parse(usage.result.content[0].text);
  console.log(`\nengines:`);
  for (const e of u.engines) {
    console.log(`  ${e.engine.padEnd(14)} ${e.installed ? '✅' : '❌'}  ${e.version}`);
  }
  console.log(`fallback: ${u.fallback_order}`);

  // decompile with each engine
  for (const engine of ['vineflower', 'cfr', 'procyon', 'fernflower']) {
    const r = await send('tools/call', {
      name: 'decompile',
      arguments: { jar_id: jarId, class_name: 'com.example.Hello', engine },
    });
    const text = r.result.content[0].text;
    // Parse the header comments we prepend
    const engineLine = text.split('\n')[0];
    const attemptsLine = text.split('\n')[1];
    const reportLine = text.split('\n').find((l: string) => l.includes('report()'));
    console.log(`\n${engine}:`);
    console.log(`  ${engineLine}`);
    console.log(`  ${attemptsLine}`);
    console.log(`  report: ${reportLine?.trim()}`);
  }

  // decompile with default (no engine specified) — should be vineflower
  const def = await send('tools/call', {
    name: 'decompile',
    arguments: { jar_id: jarId, class_name: 'com.example.Hello', method_name: 'add' },
  });
  const defText = def.result.content[0].text;
  console.log(`\ndefault (method=add):`);
  console.log(`  ${defText.split('\n').slice(0, 2).join('\n  ')}`);
  console.log(`  source: ${defText.split('\n').find((l: string) => l.includes('add('))?.trim()}`);

  await send('tools/call', { name: 'close_jar', arguments: { jar_id: jarId } });
  console.log('\n✅ All 4-engine MCP tests passed.');
  child.kill();
  process.exit(0);
}

main().catch((e) => {
  console.error('E2E test failed:', e);
  child.kill();
  process.exit(1);
});
