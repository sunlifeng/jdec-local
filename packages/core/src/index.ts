// Barrel export — re-export everything consumers (mcp / web / electron) need
// from the core modules, so they can `import { ... } from '@jdec-local/core'`
// without having to know the internal file layout.
export * from './jar.js';
export * from './classfile.js';
export * from './decompile.js';
export * from './sessions.js';
export * from './analysis.js';
export * from './class-edit.js';
export * from './engines.js';
