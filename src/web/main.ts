#!/usr/bin/env node
// Entry point for the jdec-local Web UI server.
// Usage:  node dist/web/main.js   or   npx tsx src/web/main.ts
import { startWebServer } from './server.js';

const port = parseInt(process.env.JDEC_WEB_PORT || '8787', 10);
const host = process.env.JDEC_WEB_HOST || '127.0.0.1';

startWebServer(port, host);

process.on('SIGINT', () => {
  console.error('\n[jdec-local] shutting down.');
  process.exit(0);
});
