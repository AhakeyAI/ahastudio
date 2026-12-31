// Applies "Design > Import Changes from Schematic" to the current project's PCB without the
// confirmation dialog. After a KiCad import the PCB carries per-device (not per-instance)
// attributes; this copies each part's own value / MPN / LCSC fields over from the schematic.
const info = await eda.dmt_Project.getCurrentProjectInfo();
await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
await new Promise(r => setTimeout(r, 3000));
const applied = await eda.pcb_Document.importChanges(undefined, true);
if (!applied) throw new Error("importChanges failed");
return { project: info.friendlyName, applied, saved: await eda.pcb_Document.save() };
