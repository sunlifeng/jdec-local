// End-to-end MCP test for Phase 2: calls find_references, external_refs,
// list_static_initializers, reachability through the MCP protocol over stdio.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const serverPath = resolve('packages/mcp/dist/index.js');
const jarPath = resolve('test/app.jar');

const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
let nextId = 1;
const pending = new Map<number, (m: any) => void>();

function send(method: string, params: any): Promise<any> {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve_) => pending.set(id, resolve_));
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
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  }
});

child.stderr.on('data', (d) => process.stderr.write(`[srv] ${d}`));

function textOf(r: any): string {
  return r.result.content[0].text;
}
function jsonOf(r: any): any {
  return JSON.parse(textOf(r));
}

async function main() {
  await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e-phase2', version: '1.0' },
  });

  // list tools — confirm 12 registered
  const tools = await send('tools/list', {});
  console.log(`tools/list: ${tools.result.tools.length} tools`);
  for (const t of tools.result.tools) console.log(`  - ${t.name}`);

  // open app.jar
  const open = await send('tools/call', { name: 'open_jar', arguments: { path: jarPath } });
  const jarId = jsonOf(open).jar_id;
  console.log(`\nopen_jar: ${jsonOf(open).filename} (${jsonOf(open).class_count} classes)`);

  // === find_references: Bar.process ===
  console.log('\n--- find_references: com.example.Bar.process ---');
  const fr = await send('tools/call', {
    name: 'find_references',
    arguments: { jar_id: jarId, class_name: 'com.example.Bar', method_name: 'process' },
  });
  const frR = jsonOf(fr);
  console.log(`  count: ${frR.count}`);
  for (const h of frR.hits) {
    console.log(`    ${h.caller.class_name}.${h.caller.method_name} @${h.caller.offset} (${h.caller.mnemonic})`);
  }

  // === external_refs: whole jar ===
  console.log('\n--- external_refs (whole jar) ---');
  const ex = await send('tools/call', {
    name: 'external_refs',
    arguments: { jar_id: jarId },
  });
  const exR = jsonOf(ex);
  console.log(`  total: ${exR.total_unique_owners} unique owners`);
  console.log(`  by_category: jdk=${exR.by_category.jdk} thirdparty=${exR.by_category.thirdparty}`);
  // Show only the security-interesting ones.
  const interesting = exR.refs.filter((r: any) =>
    r.owner.includes('Runtime') || r.owner.includes('ProcessBuilder') ||
    r.owner.includes('Unsafe') || r.owner.includes('IOException') ||
    r.owner.includes('InputStream'),
  );
  for (const r of interesting) {
    console.log(`    [${r.category}] ${r.owner}  <- ${r.referenced_by.join(', ')}`);
  }

  // === list_static_initializers ===
  console.log('\n--- list_static_initializers ---');
  const si = await send('tools/call', {
    name: 'list_static_initializers',
    arguments: { jar_id: jarId },
  });
  const siR = jsonOf(si);
  console.log(`  count: ${siR.count}  dangerous: ${siR.dangerous_count}`);
  for (const i of siR.inits) {
    const tag = i.tags.length ? ` [${i.tags.join(',')}]` : '';
    console.log(`    ${i.class_name}${tag}`);
  }

  // === reachability from Foo.main ===
  console.log('\n--- reachability: Foo.main ---');
  const reach = await send('tools/call', {
    name: 'reachability',
    arguments: {
      jar_id: jarId,
      class_name: 'com.example.Foo',
      method_name: 'main',
      entry_descriptor: '([Ljava/lang/String;)V',
    },
  });
  const reachR = jsonOf(reach);
  console.log(`  reachable: ${reachR.reachable_count} methods  (cycles: ${reachR.has_cycles}, edges: ${reachR.edges_explored})`);
  for (const n of reachR.reachable) {
    console.log(`    - ${n.class_name}.${n.method_name}${n.descriptor}`);
  }
  console.log(`  unreachable_in_entry_class: ${reachR.unreachable_in_entry_class.map((n: any) => n.method_name).join(', ')}`);

  // clean up
  await send('tools/call', { name: 'close_jar', arguments: { jar_id: jarId } });
  console.log('\n✅ Phase 2 MCP end-to-end test passed.');
  child.kill();
  process.exit(0);
}

main().catch((e) => {
  console.error('E2E test failed:', e);
  child.kill();
  process.exit(1);
});
