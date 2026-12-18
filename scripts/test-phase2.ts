// Phase 2 test: exercise find_references, external_refs, list_static_initializers,
// and reachability against app.jar (Foo, Bar, Sneaky, Hello).
import { openJar } from '../src/sessions.js';
import {
  findReferences,
  externalReferences,
  listStaticInitializers,
  reachability,
} from '../src/analysis.js';

async function main() {
  const session = await openJar('test/app.jar');
  console.log(`app.jar: ${session.jar.classEntries.length} classes\n`);

  // 1. find_references: who calls Bar.process(String)?
  console.log('=== find_references: com.example.Bar.process ===');
  const fr1 = findReferences(session, { class_name: 'com.example.Bar', method_name: 'process' });
  console.log(`  ${fr1.length} hit(s)`);
  for (const h of fr1) {
    console.log(`  ${h.caller.class_name}.${h.caller.method_name} @ ${h.caller.offset} (${h.caller.mnemonic}) -> ${h.referenced.kind}${h.referenced.member_name ? ' ' + h.referenced.member_name : ''}`);
  }

  // 1b. find_references to a whole class (Bar), no member.
  console.log('\n=== find_references: class com.example.Bar (all sites) ===');
  const fr2 = findReferences(session, { class_name: 'com.example.Bar' });
  console.log(`  ${fr2.length} hit(s)`);
  // Group by caller method for readability.
  const byCaller = new Map<string, number>();
  for (const h of fr2) {
    const key = `${h.caller.class_name}.${h.caller.method_name}`;
    byCaller.set(key, (byCaller.get(key) ?? 0) + 1);
  }
  for (const [k, v] of byCaller) console.log(`  ${k}: ${v} reference(s)`);

  // 2. external_refs for Foo
  console.log('\n=== external_refs: com.example.Foo ===');
  const ex1 = externalReferences(session, 'com.example.Foo');
  for (const e of ex1) {
    console.log(`  [${e.category}] ${e.owner}  (kinds: ${e.kinds.join(',')})`);
  }

  // 3. list_static_initializers across the jar
  console.log('\n=== list_static_initializers ===');
  const sil = listStaticInitializers(session);
  console.log(`  ${sil.length} class(es) with <clinit>:`);
  for (const s of sil) {
    const tag = s.tags.length ? `  [${s.tags.join(',')}]` : '';
    console.log(`  ${s.class_name}${tag}  (${s.instruction_count} instrs, ${s.called_methods.length} method calls)`);
    for (const m of s.called_methods.slice(0, 6)) {
      console.log(`      calls: ${m.class_name}.${m.method_name}${m.descriptor}`);
    }
  }

  // 4. reachability from Foo.main
  console.log('\n=== reachability: com.example.Foo.main ===');
  const r = reachability(session, 'com.example.Foo', 'main', { entry_descriptor: '([Ljava/lang/String;)V' });
  console.log(`  reachable: ${r.reachable.length} methods  (cycles: ${r.has_cycles}, edges: ${r.edges_explored})`);
  for (const n of r.reachable) {
    console.log(`  - ${n.class_name}.${n.method_name}${n.descriptor}`);
  }
  console.log(`  unreachable_in_entry_class: ${r.unreachable_in_entry_class.map(m => m.method_name).join(', ') || '(none)'}`);

  // 5. external_refs across the whole jar — confirm Sneaky surfaces Runtime/ProcessBuilder
  console.log('\n=== external_refs (whole jar) — search for sneaky deps ===');
  const exAll = externalReferences(session);
  const sneaky = exAll.filter(e => e.owner.includes('Runtime') || e.owner.includes('ProcessBuilder') || e.owner.includes('InputStream') || e.owner.includes('IOException'));
  for (const e of sneaky) {
    console.log(`  ${e.owner}  referenced_by: ${e.referenced_by.join(', ')}`);
  }
  const javaCount = exAll.filter(e => e.category === 'jdk' && e.owner.startsWith('java.')).length;
  console.log(`  (total external refs: ${exAll.length}, java.* packages touched: ${javaCount})`);

  console.log('\nPhase 2 tests complete.');
}

main().catch((e) => {
  console.error('Phase 2 test failed:', e);
  process.exit(1);
});
