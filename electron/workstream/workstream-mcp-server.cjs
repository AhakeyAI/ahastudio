#!/usr/bin/env node
'use strict';

// Compatibility entry point for the Workstream plane of the unified agent MCP server
// (`electron/agent-runtime/agent-mcp-server.cjs`, U2). The desktop launches the unified server directly.

const agent = require('../agent-runtime/agent-mcp-server.cjs');

function runWorkstreamMcpServer(options = {}) {
  return agent.runAgentMcpServer({ ...options, plane: 'workstream' });
}

if (require.main === module) {
  runWorkstreamMcpServer().catch(() => { process.exitCode = 1; });
}

module.exports = {
  runWorkstreamMcpServer, extractFrames: agent.extractFrames, encodeFrame: agent.encodeFrame,
  toolsFor: (context) => agent.toolsFor(context, 'workstream'), TOOL_DEFS: agent.WORKSTREAM_TOOL_DEFS,
};
