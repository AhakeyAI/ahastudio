/** One MCP tool as an agent sees it in `tools/list` (U2/P4: the host owns every tool definition). */
export interface AgentToolDef {
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The definitions of `names`, in order, for a `_context` reply; unknown names are skipped. */
export function toolDefsFor(defs: Readonly<Record<string, AgentToolDef>>, names: readonly string[]): Array<AgentToolDef & { name: string }> {
  return names.filter((name) => Object.prototype.hasOwnProperty.call(defs, name)).map((name) => ({ name, ...defs[name]! }));
}

/** The normal role matrix never grants this capability. A live room supplies it. */
export type OfficeCaller = {id:string; session?:string; agent?:string; team?:string; task?:string};
export interface OfficePort {
  offersOffice(caller:OfficeCaller):boolean;
  officeEdit(caller:OfficeCaller,args:unknown,signal?:AbortSignal):Promise<unknown>;
}
export const OFFICE_EDIT_DEF:AgentToolDef = {
  description:'Edit an existing relative Office file in your authorized workspace. Word blockIndex is zero-based (a table row counts as one block; set numeric cell for a column). PPT page is one-based with string shapeId. Excel uses sheet and cell like A1, with value or a basic formula starting with =. Cached formulas are not recalculated. Use this instead of shell or raw binary edits.',
  inputSchema:{type:'object',additionalProperties:false,required:['path','edits'],properties:{
    path:{type:'string'},edits:{type:'array',minItems:1,maxItems:100,items:{type:'object',additionalProperties:false,
      properties:{blockIndex:{type:'integer'},page:{type:'integer'},shapeId:{type:'string'},text:{type:'string'},
        color:{type:'string',description:'Hex RGB'},fontSize:{type:'number'},bold:{type:'boolean'},sheet:{type:'string'},
        cell:{type:['string','integer']},value:{type:['string','boolean','number']},formula:{type:'string'}}}},
  }},
};
