import {diagnostics,settingsURL} from '../artifacts/native-diagnostics.js';
import {checkPicker} from '../artifact-host/window-generation.js';
import {checkWindows} from '../artifact-host/windows-picker.js';
import { selectionInput } from '../artifacts/document-evidence.js';
import { roomModelConfig } from '../artifact-host/room-models.js';
import { actionError, RoomEngineError } from '../artifact-host/room-engine-error.js';
import { captureFailure } from '../artifact-host/room-microphone.js';
import { z } from 'zod';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';
import { verifyPickedFolder } from './dialog.js';
import type { ArtifactViewHost } from '../artifact-host/artifact-view-host.js';
import { sceneTarget, sensitiveText } from '../artifacts/probe-guard.js';

const cwd = z.string().min(1).max(1024);
const snapshotId = z.union([z.literal('working'), z.string().regex(/^[a-f0-9]{64}$/)]);
const instanceId = z.uuid();
const instance = z.strictObject({ instanceId });
const coordinate = z.int().min(-65536).max(65536);
const rect = z.strictObject({
  x: coordinate,
  y: coordinate,
  width: coordinate.nonnegative(),
  height: coordinate.nonnegative(),
});
const command = z.discriminatedUnion('op', [
  instance.extend({ op: z.literal('mode'), value: z.enum(['area', 'operate']) }),
  instance.extend({ op: z.enum(['clear', 'cancel']) }),
  instance.extend({ op: z.literal('validate'), token: z.uuid() }),
  instance.extend({
    op: z.literal('highlight'),
    token: z.uuid(),
    value: z
      .strictObject({
        targetId: z
          .string()
          .regex(/^(selection|t\d{1,2})$/)
          .optional(),
        agent: z.boolean().optional(),
        badgeName: z
          .string()
          .max(64)
          .refine((s) => !sensitiveText(s))
          .optional(),
      })
      .optional(),
  }),
  instance.extend({
    op: z.literal('recall'),
    value: sceneTarget,
    scene: z.strictObject({ left: z.number().finite(), top: z.number().finite() }).optional(),
  }),
]);

export function registerArtifactsIpc(
  ctx: IpcContext,
  host: () => ArtifactViewHost,
  rooms: import('../artifact-host/room-host.js').RoomHost,
  runtime:string,
  relocation:import('../artifact-host/room-relocate.js').RoomRelocate,
) {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  function handle<S extends z.ZodType>(channel: string, schema: S, run: (input: z.infer<S>) => unknown) {
    handleSecure(channel, {
      authorize,
      authorizeError: 'Sender is not the main window',
      schema,
      stateWrite: true,
      handler: async (input) => {
        try {
          return { ok: true, ...((await run(input)) as object) };
        } catch (e) {
          if (e instanceof RoomEngineError) return { ok: false, error: e.message, engineIssue: e.issue };
          if (channel === 'artifacts:room-action') return { ok: false, error: actionError(e) };
          return { ok: false, error: e instanceof Error ? e.message : '预览失败' };
        }
      },
    });
  }
  handle(
    'artifacts:detect',
    z.strictObject({
      cwd,
      snapshotId: snapshotId.optional(),
      localUrls: z.array(z.string().max(2048)).max(32).optional(),
      folderChoice: z.literal(true).optional(),
    }),
    async (i) => {
      if (i.folderChoice) await verifyPickedFolder(ctx, i.cwd);
      const result = await host().detect(i.cwd, i.localUrls, i.snapshotId, i.folderChoice);
      if (i.folderChoice) await verifyPickedFolder(ctx, i.cwd);
      return result;
    },
  );
  handle(
    'artifacts:open',
    z.strictObject({
      cwd,
      kind: z.enum([
        'web-static',
        'web-local-server',
        'code-diff',
        'markdown',
        'image',
        'office-word',
        'office-ppt',
        'office-pdf',
        'office-excel',
        'native-window',
        'mobile-simulator',
        'terminal-cli',
      ]),
      entry: z.string().min(1).max(2048),
      snapshotId: snapshotId.optional(),
    }),
    (i) => host().open(i),
  );
  const document = instance.extend({ snapshotId });
  handle('artifacts:terminal-frame', document, (i) => host().documents.terminal(i.instanceId, i.snapshotId));
  handle('artifacts:list-versions', z.strictObject({ cwd, instanceId: instanceId.optional() }), (i) =>
    host().versions(i.cwd, i.instanceId),
  );
  const scene = z.strictObject({
    left: z.number().finite(),
    top: z.number().finite(),
    page: z.int().positive().optional(),
    sheet: z.string().max(64).optional(),
    zoom: z.number().min(10).max(500).optional(),
  });
  handle(
    'artifacts:capture-checkpoint',
    instance.extend({
      cwd,
      label: z
        .string()
        .max(128)
        .refine((t) => !sensitiveText(t))
        .optional(),
      scene: scene.optional(),
    }),
    (i) => host().checkpoint(i.instanceId, i.cwd, i.label ?? '产物对比点', i.scene),
  );
  handle('artifacts:read-document', document, (i) => host().documents.read(i.instanceId, i.snapshotId));
  handle('artifacts:convert-high-fidelity', document, (i) =>
    host().documents.convert(i.instanceId, i.snapshotId),
  );
  handle(
    'artifacts:build-selection-packet',
    document.extend({
      selection: z.union([
        selectionInput,
        z.strictObject({
          type: z.literal('terminal-range'),
          startRow: z.int().positive(),
          endRow: z.int().positive(),
          revision: z.string().regex(/^[0-9a-f]{64}$/),
        }),
      ]),
    }),
    (i) =>
      i.selection.type === 'terminal-range'
        ? host().documents.selectTerminal(i.instanceId, i.snapshotId, i.selection)
        : host().documents.select(i.instanceId, i.snapshotId, i.selection),
  );
  handle('artifacts:native-diagnostics',z.strictObject({platform:z.enum(['desktop','ios','android'])}),async i=>{
    const {systemPreferences}=await import('electron');
    return diagnostics(i.platform,{picker:process.platform==='win32'?checkWindows:checkPicker,permission:()=>systemPreferences.getMediaAccessStatus('screen')});
  });
  handle('artifacts:open-system-settings',z.strictObject({target:z.literal('screen-recording')}),async i=>{
    const {shell}=await import('electron');
    await shell.openExternal(settingsURL(i.target));
  });
  handle('artifacts:sources', z.strictObject({ cwd, platform: z.enum(['desktop', 'android', 'ios']) }), (i) =>
    host().native.list(i.cwd, i.platform),
  );
  handle('artifacts:close-rooms',z.strictObject({}),()=>rooms.closeAll());
  handle('artifacts:room-demo',z.strictObject({}),async()=>{
    await rooms.authorizeDemo();
    const {roomDemo}=await import('../artifact-host/room-demo.js');
    const {root,bytes,snapshotId}=await roomDemo(runtime);
    return host().open({cwd:root,kind:'web-static',entry:'tickets.html',snapshotId},undefined,bytes);
  });
  const project=z.strictObject({workstreamId:z.string().min(1).max(200)});
  handle('artifacts:room-binding',project.extend({initialize:z.boolean()}),async i=>{
    const result = await relocation.check(i.workstreamId, i.initialize);
    if (result.valid || !i.initialize) return result;
    return { valid: false, detached: await host().openDetached(runtime, () => relocation.unavailableRoot(i.workstreamId)) };
  });
  handle('artifacts:room-archive',project.extend({snapshotId:snapshotId.optional(),path:z.string().max(1024).optional()}),i=>relocation.archive(i.workstreamId,i.snapshotId,i.path));
  handle('artifacts:room-relocate',project,i=>relocation.move(i.workstreamId));
  const preferredCli = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/).nullable();
  const room = instance.extend({ preferredCli });
  handle('artifacts:room-crop',room.extend({token:z.uuid(), role:z.enum(['开发','设计']).optional()}),i=>{
    rooms.setPreferredCli(i.preferredCli);
    return rooms.sendCrop(host(),i.instanceId,i.token,i.role);
  });
  const member=z.string().max(20);
  const bytes=z.instanceof(Uint8Array);
  const capture=z.strictObject({captureId:z.uuid()});
  const action=z.union([
    instance.extend({op:z.literal('model'),value:roomModelConfig}),
    z.strictObject({instanceId:instanceId.optional(),op:z.literal('preferredCli'),value:preferredCli}),
    instance.extend({op:z.enum(['interrupt','start','release','silence','acknowledge','area','clear','locate','delete','state','blur'])}),
    instance.extend({op:z.enum(['target','choose','version','crop','recall','replay','approval']),value:z.string().max(128)}),
    instance.extend({op:z.literal('engine'),value:z.enum(['text','local','cloud'])}),
    instance.extend({op:z.enum(['associate','speak']),value:z.boolean()}),
    instance.extend({op:z.literal('pcm'),value:capture.extend({bytes:bytes.refine(v=>v.length>0&&v.length<=4096&&v.length%4===0)})}),
    instance.extend({op:z.literal('micError'),value:capture.extend({code:captureFailure})}),
    instance.extend({op:z.literal('finish'),value:capture}),
    instance.extend({op:z.literal('cancel'),value:capture.optional()}),
    instance.extend({op:z.literal('invite'),value:z.strictObject({name:z.string().max(24),role:z.string().max(64)})}),
    instance.extend({op:z.enum(['ask','steer','queue','stop','resume','delegate','review','materials']),value:z.strictObject({
      text:z.string().max(1200).optional(),member:member.optional(),job:z.uuid().optional(),
      files:z.array(z.strictObject({name:z.string().max(255),bytes})).max(4).optional()})}),
  ]);
  handle('artifacts:room-action',action,i=>rooms.action(i.instanceId,i.op,'value' in i?i.value:undefined));
  handle('artifacts:room-side',instance.extend({side:z.enum(['','chat','info']),selecting:z.boolean()}),i=>rooms.action(i.instanceId,'side',i));
  handle('artifacts:room-open-centered', z.strictObject({cwd}), (i)=>host().openCentered(i.cwd));
  handle('artifacts:room', room.extend({sidebar:z.boolean().optional()}), i=>{
    rooms.setPreferredCli(i.preferredCli);
    return rooms.toggle(host(), i.instanceId,i.sidebar);
  });
  handle('artifacts:dispose', instance, (i) => host().dispose(i.instanceId));
  handle('artifacts:switch-snapshot', instance.extend({ snapshotId }), (i) =>
    host().switchVersion(i.instanceId, i.snapshotId),
  );
  handle('artifact-view:set-bounds', instance.extend({ rect, visible: z.boolean() }), (i) =>
    host().layers.setBounds(i.instanceId, i.rect, i.visible),
  );
  handle('artifact-view:set-stage-rect', z.strictObject({ rect }), (i) => host().layers.setStageRect(i.rect));
  handle('artifact-view:set-overlay-hidden', z.strictObject({ hidden: z.boolean() }), (i) =>
    host().layers.setOverlayHidden(i.hidden),
  );
  handle('artifact-probe:command', command, async (i) => {
    host().native.command(
      i.instanceId,
      i.op,
      'token' in i ? i.token : undefined,
      'value' in i ? i.value : undefined,
    );
    if (host().documents.rows.has(i.instanceId))
      return {
        result: await host().documents.command(
          i.instanceId,
          i.op,
          'token' in i ? i.token : undefined,
          'value' in i ? i.value : undefined,
        ),
      };
    const probe = host().probeBridge(i.instanceId);
    switch (i.op) {
      case 'mode':
        return { result: await probe.setMode(i.value) };
      case 'cancel':
      case 'clear':
        return { result: await probe.cancel() };
      case 'validate':
        return { result: await probe.validate(i.token) };
      case 'highlight':
        return { result: await probe.highlight(i.token, i.value) };
      case 'recall':
        return { result: await probe.recall(i.value, i.scene) };
    }
  });
}
