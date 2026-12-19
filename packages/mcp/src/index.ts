#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';
import { ensureEngines } from '@jdec-local/core';

async function main(): Promise<void> {
  // First-run: auto-download any missing decompiler engine JARs to
  // ~/.jdec/engines/ (or JDEC_ENGINES_DIR if set). Logs to stderr only —
  // stdout is the MCP protocol channel and must stay clean.
  const engineStatus = await ensureEngines();
  if (engineStatus.failed.length > 0) {
    console.error(`[jdec-mcp] WARNING: ${engineStatus.failed.length} engine(s) unavailable — decompilation calls will fail. Engines dir: ${engineStatus.dir}`);
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // The stdio transport keeps the process alive. Log to stderr only — stdout is the MCP channel.
  console.error('[jdec-mcp] MCP server ready on stdio.');
}

main().catch((err) => {
  console.error('[jdec-mcp] Fatal:', err);
  process.exit(1);
});
