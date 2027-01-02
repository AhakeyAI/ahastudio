import { InitialMain } from './RoomComposerConfigPopover';
import type { RoomMemberConfig } from '../../../electron/artifacts/room-config';
import { useLayoutEffect, useState, type ReactElement } from 'react';
import { Folder, Pin, Plus } from 'lucide-react';
import { Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator,
  ContextMenuTrigger, Dialog, DialogContent, DialogDescription, DialogTitle, Input } from '../ui';
import type { ArtifactOpen, Workstream } from '../../types';
import type { DirectoryCommand, DiscussionRoom, RoomProject } from '../../../electron/artifacts/room-directory';
import { stageOverlayCoordinator } from '../../lib/artifacts/stage-overlay-coordinator';

function HideStage() {
  useLayoutEffect(() => stageOverlayCoordinator.acquireHide('room-menu'), []);
  return null;
}

type Target = { project: RoomProject; ws: Workstream; room?: DiscussionRoom };
export function RoomTree({ projects, directory, active, busy, manage, create, enter }: {
  projects: Workstream[]; directory: RoomProject[]; active?: string; busy: boolean;
  manage: (input: DirectoryCommand) => void; create: (project: Workstream) => void;
  enter: (project: Workstream, room?: DiscussionRoom) => void;
}) {
  const [dialog, edit] = useState<Target & { op: 'rename' | 'delete'; title: string }>();
  const [name, setName] = useState('');
  function menu(target: Target, row: ReactElement) {
    const { project, room, ws } = target;
    const title = (room ?? project).title ?? ws.title;
    const pinned = (room ?? project).pinned;
    return <ContextMenu key={room?.id ?? project.id}>
      <ContextMenuTrigger asChild disabled={busy}>{row}</ContextMenuTrigger>
      <ContextMenuContent className="room-context">
        <HideStage />
        <ContextMenuItem onSelect={() => { setName(title); edit({ ...target, op: 'rename', title }); }}>重命名</ContextMenuItem>
        <ContextMenuItem onSelect={() => manage({ op: 'pin', pinned: !pinned, workstreamId: ws.id, roomId: room?.id })}>
          {pinned ? '取消置顶' : '置顶'}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={() => edit({ ...target, op: 'delete', title })}>删除</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>;
  }
  const sorted = projects.flatMap(ws => {
    const project = directory.find(p => p.id === ws.id && !p.hidden);
    return project ? [{ project, ws }] : [];
  }).sort((a, b) => Number(b.project.pinned) - Number(a.project.pinned));
  const deleting = dialog?.op === 'delete';
  const object = dialog?.room ? '讨论室' : '项目';
  return <div id="projects">
    {sorted.map(({ ws, project }) => (
      <div key={ws.id} className="roomList">
        {menu({ ws, project }, <div className="project-row">
          <button className="projectName" title={ws.repos[0].rootPath} disabled={busy}
            onClick={() => enter(ws, project.rooms.find(r => r.id === project.selected))}>
            <Folder /><span>{project.title ?? ws.title}</span>{project.pinned && <Pin aria-label="已置顶" />}
          </button>
          <button aria-label="新建讨论室" title="新建讨论室" disabled={busy} onClick={() => create(ws)}><Plus /></button>
        </div>)}
        {[...project.rooms].sort((a, b) => Number(b.pinned) - Number(a.pinned)).map(room =>
          menu({ ws, project, room }, <button className={'roomItem' + (room.id === active ? ' on' : '')}
            disabled={busy} title={room.title + ' · ' + (room.primary?.entry ?? '待选择主产物')}
            onClick={() => enter(ws, room)}>
            {room.pinned && <Pin aria-label="已置顶" />}{room.title}
          </button>))}
      </div>
    ))}
    {dialog && <Dialog open onOpenChange={value => { if (!value && !busy) edit(undefined); }}>
      <DialogContent showCloseButton={false} className="discussion-dialog" busy={busy}>
        <HideStage />
        <DialogTitle>{deleting ? '删除' : '重命名'}{object}「{dialog.title}」{deleting ? '？' : ''}</DialogTitle>
        <DialogDescription>
          {deleting ? (dialog.room
            ? '将永久删除该讨论室的讨论记录，不可恢复。所属项目和其他讨论室的记录将保留。'
            : '将永久删除该项目下全部 ' + dialog.project.rooms.length + ' 间讨论室的讨论记录，不可恢复。其他项目不受影响。') +
            '本地目录、产物、源文件、快照、Git 历史和工作树均保留。' : '仅修改显示名称，目录、文件和绑定保持不变。'}
        </DialogDescription>
        <form onSubmit={e => {
          e.preventDefault();
          const { ws, project, room, title } = dialog;
          const target = { workstreamId: ws.id, roomId: room?.id };
          manage(deleting
            ? { op: 'delete', ...target, confirmed: true, title, rooms: (room ? [room] : project.rooms).map(r => r.id) }
            : { op: 'rename', ...target, title: name.trim() });
          edit(undefined);
        }}>
          {!deleting && <Input aria-label="名称" value={name} maxLength={100} autoFocus
            onFocus={e => e.target.select()} onChange={e => setName(e.target.value)} />}
          <div className="discussion-actions">
            <Button type="button" variant="outline" disabled={busy} onClick={() => edit(undefined)}>取消</Button>
            <Button type="submit" variant={deleting ? 'destructive' : 'default'} disabled={busy || !deleting && !name.trim()}>
              {deleting ? '确认删除' : '保存'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>}
  </div>;
}

export type ProductChoice = {
  project: Workstream; room?: DiscussionRoom; files?: ArtifactOpen[];
  shared?: { input: ArtifactOpen; matches: DiscussionRoom[] };
};
export function ProductDialog({ choice, busy, cancel, choose, enter, manage }: {
  manage: (id?: string) => void;
  choice: ProductChoice; busy: boolean; cancel: () => void;
  choose: (file?: ArtifactOpen, sharedWith?: string[], initialMain?: RoomMemberConfig) => void; enter: (r: DiscussionRoom) => void;
}) {
  const { room, files, shared } = choice;
  const [initial, setInitial] = useState<RoomMemberConfig>();
  return <Dialog open onOpenChange={value => { if (!value && !busy) cancel(); }}>
    <DialogContent showCloseButton={false} className="discussion-dialog" busy={busy}>
      <HideStage />
      <DialogTitle>{shared ? '已有讨论室使用这份产物' : room ? '首次选择主产物' : '新建讨论室'}</DialogTitle>
      <DialogDescription>{shared
        ? shared.input.entry + ' · 另开一室将共用同一份文件，不会创建副本。各室分别保存讨论和页签。'
        : '选定后，主产物将固定在本室。要讨论其他产物，请从左侧切换或新建讨论室。'}</DialogDescription>
      {!room && !shared && <InitialMain manage={id => { cancel(); manage(id); }} key={choice.project.id} scope={{ workstreamId: choice.project.id }} value={initial} change={setInitial} />}
      <div className="discussion-products">
        {shared ? shared.matches.map(r => <Button key={r.id} disabled={busy} variant="outline" onClick={() => enter(r)}>
          <span>{r.title}</span>进入原室
        </Button>) : files?.map(file => <Button key={JSON.stringify([file.kind, file.entry])}
          disabled={busy} variant="outline" onClick={() => choose(file, undefined, initial)}><span>{file.entry}</span></Button>)}
      </div>
      <div className="discussion-actions">
        <Button variant="outline" disabled={busy} onClick={cancel}>取消</Button>
        {shared ? <Button disabled={busy} onClick={() => choose(shared.input, shared.matches.map(r => r.id), initial)}>另开一室</Button>
          : !room && <Button disabled={busy} onClick={() => choose(undefined, undefined, initial)}>先开始讨论</Button>}
      </div>
    </DialogContent>
  </Dialog>;
}
