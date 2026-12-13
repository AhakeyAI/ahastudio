/** One MCP tool as an agent sees it in `tools/list` (U2/P4: the host owns every tool definition). */
export interface AgentToolDef {
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The definitions of `names`, in order, for a `_context` reply; unknown names are skipped. */
export function toolDefsFor(defs: Readonly<Record<string, AgentToolDef>>, names: readonly string[]): Array<AgentToolDef & { name: string }> {
  return names.filter((name) => Object.prototype.hasOwnProperty.call(defs, name)).map((name) => ({ name, ...defs[name]! }));
}
