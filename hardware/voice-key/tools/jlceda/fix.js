// Post-import fixups for a KiCad project imported into JLCEDA Pro (run after import-changes.js).
// args: output of tools/jlceda_parts.py -> { parts: { <designator>: { lcsc, mpn, brand, bom } } }
const parts = __CLI__.args.parts;
const out = { pcb: 0, sch: 0, missing: [] };
const info = await eda.dmt_Project.getCurrentProjectInfo();
const board = info.data[0];

// PCB: via rule (this build applies the "inner" minimum to the drill) and per-part BOM fields.
await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
await new Promise(r => setTimeout(r, 2000));
const cur = await eda.pcb_Drc.getCurrentRuleConfiguration();
const cfg = cur.config || cur;
const via = cfg.Physics["Via Size"].viaSize.form;
via.viaInnerdiameterMin = 0.3;
via.viaOuterdiameterMin = 0.5;
await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg);

const fields = (p) => {
  const prop = { addIntoBom: !!p.bom };
  if (p.lcsc) Object.assign(prop, { supplier: "LCSC", supplierId: p.lcsc, manufacturer: p.brand, manufacturerId: p.mpn });
  return prop;
};
for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
  const p = parts[c.designator];
  if (!p) { out.missing.push("pcb:" + c.designator); continue; }
  await eda.pcb_PrimitiveComponent.modify(c.primitiveId, fields(p));
  out.pcb++;
}
out.pcbSaved = await eda.pcb_Document.save();

await eda.dmt_EditorControl.openDocument(board.schematic.page[0].uuid);
await new Promise(r => setTimeout(r, 2000));
for (const c of await eda.sch_PrimitiveComponent.getAll()) {
  if (!c.designator) continue;
  const p = parts[c.designator];
  if (!p) { out.missing.push("sch:" + c.designator); continue; }
  await eda.sch_PrimitiveComponent.modify(c.primitiveId, fields(p));
  out.sch++;
}
out.schSaved = await eda.sch_Document.save();

await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
await new Promise(r => setTimeout(r, 2000));
const r = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
const byType = {};
for (const v of r.violations || []) { const k = v.errorType + " | " + v.ruleName; byType[k] = (byType[k] || 0) + 1; }
out.drc = { state: r.state, byType };
return out;
