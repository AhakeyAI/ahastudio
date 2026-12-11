#!/usr/bin/env node
'use strict';

// Compatibility entry point for the Swarm plane of the unified agent MCP server
// (`electron/agent-runtime/agent-mcp-server.cjs`, U2). The desktop launches the unified server directly.

const agent = require('../agent-runtime/agent-mcp-server.cjs');

function runSwarmMcpServer(options = {}) {
  return agent.runAgentMcpServer({ ...options, plane: 'swarm' });
}

if (require.main === module) {
  runSwarmMcpServer().catch(() => { process.exitCode = 1; });
}

module.exports = {
  runSwarmMcpServer, extractFrames: agent.extractFrames, encodeFrame: agent.encodeFrame,
  toolsFor: (context) => agent.toolsFor(context, 'swarm'), TOOL_DEFS: agent.SWARM_TOOL_DEFS,
};
