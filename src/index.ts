#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './mcp/server.js';

async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // The stdio transport keeps the process alive. Log to stderr only — stdout is the MCP channel.
  console.error('[jdec-local] MCP server ready on stdio.');
}

main().catch((err) => {
  console.error('[jdec-local] Fatal:', err);
  process.exit(1);
});
