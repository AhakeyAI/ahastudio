import {RoomSidebar} from './RoomSidebar';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { StageWindow } from '../../lib/stage-window-store';
import type { StagePreviewActions } from '../workspace/WorkspaceStage';
import { artifactStore } from '../../lib/artifacts/artifact-store';
import { observeRect } from '../../lib/artifacts/stage-overlay-coordinator';
import { ArtifactToolbar } from './ArtifactToolbar';
import './artifact-stage.css';
import { TerminalArtifactView } from './TerminalArtifactView';
import { DocumentView, type ReadingPosition } from './DocumentView';

export function StageArtifactTab({
  win,
  hidden,
  interactive,
  slot,
  actions, projectRoom=false, readingPosition,
}: {
  readingPosition?: ReadingPosition;
  projectRoom?: boolean; win: StageWindow;
  hidden: boolean;
  interactive: boolean;
  slot: string | null;
  actions: StagePreviewActions;
}) {
  const position = useRef<ReadingPosition>({});
  const section = useRef<HTMLElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const { instanceId } = win;
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const update = (event:Event) => {
      const {instance,error}=(event as CustomEvent).detail;
      if(instance===instanceId)setNotice(error);
    };
    window.addEventListener('room-recall-result',update);
    return () => window.removeEventListener('room-recall-result',update);
  },[instanceId]);
  const [workChat,expand]=useState(false);
  useEffect(()=>{
    if(projectRoom||!instanceId)return;
    const off=window.vibeMeet.artifacts.onRoom(e=>{if(e.instanceId===instanceId&&e.state.open)expand(true)});
    const offState=window.vibeMeet.artifactView.onState(e=>{if(e.instanceId===instanceId&&e.roomOpen===false)expand(false)});
    return ()=>{off();offState()};
  },[projectRoom,instanceId]);
  const state = useSyncExternalStore(artifactStore.subscribe, () => artifactStore.state(instanceId ?? ''));
  useEffect(() => {
    if (!hidden && !instanceId) void artifactStore.restore(win).catch((e) => setError(e.message));
  }, [win, hidden, instanceId]);
  useLayoutEffect(() => {
    const el = ref.current ?? section.current;
    if (!instanceId || hidden || !interactive || !el) return;
    const stop = observeRect(
      el,
      (rect) => void window.vibeMeet.artifactView.setBounds({ instanceId, rect, visible: true }),
    );
    return () => {
      stop();
      void window.vibeMeet.artifactView.setBounds({
        instanceId,
        rect: { x: 0, y: 0, width: 0, height: 0 },
        visible: false,
      });
    };
  }, [instanceId, hidden, interactive, slot, win.artifact?.kind, win.artifact?.buildPreview]);

  const tools=state && <ArtifactToolbar win={win} state={state} actions={actions}  />;
  if(win.artifact?.kind==='room-centered')return <section ref={section} className="art-stage art-room-scope" data-instance={instanceId} aria-label="居中讨论室">{error}</section>;
  const content=(
    <section ref={section} className="art-stage" data-instance={instanceId}>
      {win.artifact?.buildPreview && (
        <div role="status">{win.artifact.buildPreview}{!projectRoom && ' · 构建目录不随历史快照回滚'}</div>
      )}
      {notice && <div role="alert">{notice} <button onClick={()=>setNotice('')}>关闭</button></div>}
      {!projectRoom && tools}
      {!state && (
        <div role="status">
          {error || '正在打开产物…'}
          {error && <button onClick={() => actions.onClose(win.id)}>关闭产物</button>}
        </div>
      )}
      {state && win.artifact?.kind === 'terminal-cli' ? (
        <TerminalArtifactView
          key={state.instanceId + win.artifact.snapshotId}
          meta={win.artifact}
          state={state}
          hidden={hidden || !interactive}
        />
      ) : state &&
        win.artifact &&
        !['web-static', 'web-local-server', 'native-window', 'mobile-simulator'].includes(
          win.artifact.kind,
        ) ? (
        <DocumentView position={readingPosition ?? position.current} cwd={win.cwd!} key={state.instanceId + win.artifact.snapshotId + ':' + state.mountId} meta={win.artifact} state={state} />
      ) : (
        <div ref={ref} className="art-view" />
      )}
    </section>
  );
  if(projectRoom||!instanceId)return content;
  return <div style={{display:'flex',height:'100%',minWidth:0,flex:1}}>{content}
    <aside className="art-room-scope" hidden={!workChat} style={workChat?{position:'relative',width:'clamp(322px,29vw,440px)',background:'white',display:'flex'}:undefined}>
      <RoomSidebar id={instanceId} visible={workChat&&!hidden} ready={!!state?.ready} close={()=>{expand(false);void window.vibeMeet.artifacts.roomSide({instanceId,side:'',selecting:false})}} settings={section=>void window.vibeMeet.settingsWindow.open(section)}/>
    </aside>
  </div>;
}
