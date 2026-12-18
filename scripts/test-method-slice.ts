// Test: decompile with each available engine, and method slicing.
import { openJar } from '../src/sessions.js';
import { decompile, availableEngines, ALL_ENGINES, hasEngine } from '../src/decompile.js';

async function main() {
  const session = await openJar('test/hello.jar');

  console.log('Available engines:', availableEngines());
  console.log('All engines:', ALL_ENGINES.map((e) => `${e}:${hasEngine(e) ? 'installed' : 'missing'}`).join(', '));

  for (const engine of ALL_ENGINES) {
    if (!hasEngine(engine)) {
      console.log(`\n=== ${engine}: SKIPPED (not installed) ===`);
      continue;
    }
    console.log(`\n=== decompile with ${engine} (full class) ===`);
    try {
      const res = await decompile(session, 'com.example.Hello', { engine });
      console.log(`  engine used: ${res.engine}, cached: ${res.cached}`);
      console.log(`  attempts: ${res.attempts.map((a) => `${a.engine}:${a.ok ? 'ok' : 'fail'}`).join(', ')}`);
      const lines = res.source.split('\n');
      // Show the class declaration and first method
      const declLine = lines.find((l) => l.includes('class Hello'));
      console.log(`  class decl: ${declLine?.trim()}`);
      const reportLine = lines.find((l) => l.includes('report'));
      console.log(`  report method: ${reportLine?.trim()}`);
    } catch (e) {
      console.log(`  FAILED: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  // Test method slicing with the default engine
  console.log('\n=== method slice: report ===');
  const res = await decompile(session, 'com.example.Hello', { method_name: 'report' });
  console.log(`  engine: ${res.engine}, cached: ${res.cached}`);
  console.log(res.source);
  if (res.ranges) console.log(`  ranges: ${res.ranges.join(', ')}`);

  // Test fallback: request a missing engine explicitly? No — we can't easily
  // simulate failure. But we can verify the chain by requesting each engine.
  console.log('\nAll engine tests done.');
}

main().catch((e) => {
  console.error('Test failed:', e);
  process.exit(1);
});
