// Exports Gerber (zip), BOM and pick-and-place (CSV, UTF-16 as JLCEDA writes them) for the
// current project. args: { prefix: "voicekey-main", dir: "/abs/output/dir/" }
const { prefix, dir } = __CLI__.args;
const info = await eda.dmt_Project.getCurrentProjectInfo();
await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
await new Promise(r => setTimeout(r, 2000));
const save = async (file, name) => file && await eda.sys_FileSystem.saveFileToFileSystem(dir, file, name);
return {
  gerber: await save(await eda.pcb_ManufactureData.getGerberFile(prefix + "_Gerber"), prefix + "_Gerber.zip"),
  bom: await save(await eda.pcb_ManufactureData.getBomFile(prefix + "_BOM", "csv"), prefix + "_BOM.csv"),
  pnp: await save(await eda.pcb_ManufactureData.getPickAndPlaceFile(prefix + "_PickAndPlace", "csv", "mm"),
                  prefix + "_PickAndPlace.csv"),
};
