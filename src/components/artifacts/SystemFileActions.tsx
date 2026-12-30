import { useEffect, useState } from 'react';

export function SystemFileActions({ cwd, entry, compact }: { cwd: string; entry: string; compact?: boolean }) {
  const [note, setNote] = useState('');
  const run = async (reveal: boolean) => {
    const r = await window.vibeMeet.artifacts.systemFile({ cwd, entry, reveal });
    setNote(!r.ok ? r.error : r.revealed && !reveal ? '此类型仅允许在文件夹中显示' : '');
  };
  return (
    <span className="art-system-actions">
      <button title="用系统默认应用打开" onClick={() => void run(false)}>
        {compact ? '打开' : '用系统默认应用打开'}
      </button>
      <button title="在 Finder / 文件管理器中显示" onClick={() => void run(true)}>
        {compact ? '定位' : '在 Finder / 文件管理器中显示'}
      </button>
      {note && <small role="status">{note}</small>}
    </span>
  );
}

export function LocalMedia({ media, mime, video }: { media: Uint8Array; mime: string; video: boolean }) {
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([Uint8Array.from(media)], { type: mime }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [media, mime]);
  const Tag = video ? 'video' : 'audio';
  return (
    <>
      <Tag
        controls
        preload="metadata"
        style={{ maxWidth: '100%', maxHeight: '95%', margin: 'auto' }}
        src={src}
        onError={() => setError(true)}
      />
      {error && <p>此音视频编码暂不支持播放。</p>}
    </>
  );
}
