import { useState, useRef } from 'react';
import type { ArtifactOpen } from '../../types';
type Platform = 'desktop' | 'ios' | 'android';
export function NativePicker({ cwd, onOpen }: { cwd: string; onOpen: (input: ArtifactOpen) => void }) {
  const [platform, setPlatform] = useState<Platform>('desktop');
  const [sources, setSources] = useState<{ entry: string; name: string }[]>([]);
  const [note, setNote] = useState('');
  const [settings,setSettings]=useState(false);
  const sequence = useRef(0);
  return (
    <div className="art-picker">
      <select
        aria-label="外部画面类型"
        value={platform}
        onChange={(e) => {
          sequence.current++;
          setSources([]);setSettings(false);
          setNote('');
          setPlatform(e.target.value as Platform);
        }}
      >
        <option value="desktop">桌面窗口</option>
        <option value="ios">iOS 模拟器</option>
        <option value="android">Android 模拟器</option>
      </select>
      <button
        onClick={async () => {
          const key = ++sequence.current;
          setSources([]);
          setNote('正在查找…');
          try {
            const check=await window.vibeMeet.artifacts.diagnostics({platform});
            if(sequence.current!==key)return;
            if(!check.ok)throw Error(check.error);
            setSettings(check.settingsTargets.includes('screen-recording'));
            const hints=check.hints.join(' ');
            if(!check.osSupported||check.status==='missing-tool'||check.status==='permission-denied'||check.status==='no-booted-device')throw Error(hints);
            const r = await window.vibeMeet.artifacts.sources({ cwd, platform });
            if (sequence.current !== key) return;
            if (!r.ok) throw Error(r.error);
            setSources(r.sources);
            setNote([hints,check.streamEngine,r.sources.length?'纯像素只读，不录音或控制':'没有可用窗口或已启动的模拟器'].join(' '));
          } catch (e) {
            if (sequence.current === key) setNote(e instanceof Error ? e.message : '来源不可用');
          }
        }}
      >
        查找来源
      </button>
      {settings&&<button onClick={async()=>{const r=await window.vibeMeet.artifacts.systemSettings({target:'screen-recording'});if(!r.ok)setNote(r.error)}}>打开系统隐私设置</button>}
      {note && <div role="status">{note}</div>}
      {!!sources.length && (
        <select
          aria-label="选择预览来源"
          value=""
          onChange={(e) => {
            onOpen({
              cwd,
              kind: platform === 'desktop' ? 'native-window' : 'mobile-simulator',
              entry: e.target.value,
            });
            setSources([]);
            setNote('');
          }}
        >
          <option disabled value="">
            选择来源
          </option>
          {sources.map((s) => (
            <option key={s.entry} value={s.entry}>
              {s.name}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
