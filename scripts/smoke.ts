// End-to-end smoke test that does NOT go through MCP: it calls the core modules
// directly against a tiny test JAR. Run with: npm run smoke
import { openJar, listClassNames, getClassFile } from '../src/sessions.js';
import { listMembers, formatBytecode, className, utf8 } from '../src/classfile.js';
import { decompile } from '../src/decompile.js';
import { pathToClassName } from '../src/jar.js';

async function main() {
  const jarPath = process.argv[2] ?? 'test/hello.jar';
  console.log(`Opening ${jarPath} ...`);
  const session = await openJar(jarPath);
  console.log(`  classes: ${session.jar.classEntries.length}`);
  console.log(`  nested jars: ${session.jar.nestedJars.length}`);

  const names = listClassNames(session);
  console.log('  class names:', names);

  if (names.length === 0) {
    console.error('No classes found in jar.');
    process.exit(1);
  }

  // Pick the first non-inner top-level class.
  const target = names.find((n) => !n.includes('$')) ?? names[0];
  console.log(`\n--- class_info: ${target} ---`);
  const cf = getClassFile(session, target);
  if (!cf) throw new Error('could not parse class');
  const { fields, methods } = listMembers(cf);
  console.log('  super:', className(cf, cf.super_class));
  console.log('  major version:', cf.major_version);
  console.log('  fields:', fields.map((f) => `${f.name}:${f.descriptor}`));
  console.log('  methods:', methods.map((m) => `${m.name}${m.descriptor}`));

  const firstRealMethod = methods.find((m) => !m.name.startsWith('<')) ?? methods[0];
  if (firstRealMethod) {
    console.log(`\n--- get_bytecode: ${target}.${firstRealMethod.name} ---`);
    const bc = formatBytecode(cf, firstRealMethod.name);
    if (bc) {
      console.log(`  ${bc.header}  stack=${bc.stack} locals=${bc.locals}`);
      for (const l of bc.lines.slice(0, 15)) {
        console.log(`  ${String(l.offset).padStart(5)}: ${l.mnemonic}${l.operands.length ? ' ' + JSON.stringify(l.operands) : ''}`);
      }
      if (bc.lines.length > 15) console.log(`  ... (${bc.lines.length - 15} more)`);
    }
  }

  console.log(`\n--- decompile: ${target} ---`);
  const res = await decompile(session, target);
  console.log(`  (engine: ${res.engine}, cached: ${res.cached})`);
  console.log(res.source.split('\n').slice(0, 30).join('\n'));
  if (res.source.split('\n').length > 30) console.log('  ... (truncated)');

  console.log('\n--- decompile second call (should be cached) ---');
  const res2 = await decompile(session, target);
  console.log(`  cached: ${res2.cached}`);

  console.log('\nAll smoke checks passed.');
}

main().catch((e) => {
  console.error('Smoke test failed:', e);
  process.exit(1);
});
