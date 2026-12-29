import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { Scan, X } from 'lucide-react';
import { webImageDrafts } from '../../lib/web-image-drafts';
import type { WebImageDraft } from '../../types';
import { Modal } from '../Modal';

export function WebImageCards({ items, sending }: { items: readonly WebImageDraft[]; sending: boolean }) {
  const [previewId, setPreviewId] = useState('');
  const preview = items.find((item) => item.id === previewId);
  const close = useCallback(() => setPreviewId(''), []);
  return (
    <div className="web-ref-list">
      {items.map((item) => (
        <div key={item.id} className="web-ref">
          <button type="button" aria-label={item.source.startsWith('aha-widget:') ? '查看画布标注' : '查看网页引用'} onClick={() => setPreviewId(item.id)}>
            {item.dataUrl ? <img src={item.dataUrl} alt="标注预览" /> : <Scan size={18} />}
            <span>
              {item.source.startsWith('aha-widget:') ? '画布标注' : '网页引用'} · {new URL(item.source).host}
              <small>
                {new Date(item.capturedAt).toLocaleTimeString()} ·{' '}
                {item.summary ? (item.dataUrl ? '元素与截图' : '元素资料') : '仅本次草稿'}
              </small>
            </span>
          </button>
          <button
            type="button"
            aria-label={item.source.startsWith('aha-widget:') ? '移除画布标注' : '移除网页引用'}
            disabled={sending}
            onClick={() => webImageDrafts.remove(item.sessionId, [item.id])}
          >
            <X size={14} />
          </button>
        </div>
      ))}
      {preview &&
        createPortal(
          <Modal open className="web-ref-preview" ariaLabel={preview.source.startsWith('aha-widget:') ? '画布标注预览' : '网页引用预览'} onClose={close}>
            {preview.dataUrl && <img src={preview.dataUrl} alt="待发送的标注" />}
            {preview.summary && <pre>{preview.summary}</pre>}
            <button type="button" onClick={close}>
              关闭预览
            </button>
          </Modal>,
          document.body,
        )}
    </div>
  );
}
