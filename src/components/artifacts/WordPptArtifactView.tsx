import { useState } from 'react';
import type { ViewProps } from './DocumentView';
import { PdfArtifactView } from './PdfArtifactView';
export function WordPptArtifactView({
  doc,
  snapshotId,
  ...props
}: ViewProps & {
  doc: { paragraphs: string[]; tableRows: Record<number, string[]> } | { slides: string[] };
  snapshotId: string;
}) {
  const [pdf, setPdf] = useState<Uint8Array>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const slides = 'slides' in doc;
  const sel = props.state.packet?.selection;
  return (
    <>
      <div>
        <button
          disabled={busy}
          onClick={async () => {
            props.clear();
            if (pdf) {
              setPdf(undefined);
              return;
            }
            setBusy(true);
            setNote('');
            try {
              const res = await window.vibeMeet.artifacts.convertHighFidelity({
                snapshotId,
                instanceId: props.state.instanceId,
              });
              if (res.ok && res.pdf) setPdf(res.pdf);
              else setNote(res.ok ? (res.fallbackReason ?? '') : res.error);
            } catch {
              setNote('转换不可用，已保留轻量预览');
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? '转换中…' : pdf ? '轻量快速预览' : '高保真分页'}
        </button>
        {note}
      </div>
      {pdf ? (
        <PdfArtifactView
          pdf={pdf}
          converted
          onFailure={() => {
            setPdf(undefined);
            setNote('分页不可用，已保留轻量预览');
          }}
          {...props}
        />
      ) : (
        <div className="art-scroll">
          {(slides ? doc.slides : doc.paragraphs).map((text, i) => (
            <button
              className={slides ? 'art-slide' : 'art-paragraph'}
              key={i}
              data-selected={sel?.type === 'doc-page-rect' && sel.page === i + 1}
              onClick={() =>
                props.pick({
                  type: 'doc-page-rect',
                  page: i + 1,
                  normRect: { x: 0, y: 0, width: 1, height: 1 },
                })
              }
            >
              {slides && <small>幻灯片 {i + 1}</small>}
              {!slides && doc.tableRows[i] ? (
                <span className="art-table-row">
                  {doc.tableRows[i].map((cell, c) => (
                    <span key={c}>{cell}</span>
                  ))}
                </span>
              ) : (
                text
              )}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
