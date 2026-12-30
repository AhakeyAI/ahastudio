import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  createUniver,
  LocaleType,
  LifecycleStages,
  CellValueType,
  BorderStyleTypes,
  type IWorksheetData,
  type IStyleData,
} from '@univerjs/presets';
import { UniverSheetsCorePreset, CalculationMode } from '@univerjs/preset-sheets-core';
import zhCN from '@univerjs/preset-sheets-core/locales/zh-CN';
import '@univerjs/preset-sheets-core/lib/index.css';
import type { ArtifactBook, ArtifactSheet } from '../../types';
import type { ViewProps } from './DocumentView';

const col = (n: number): string =>
  (n > 26 ? col(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));
const addr = (r: number, c: number) => col(c + 1) + (r + 1);
function point(a: string) {
  const letters = a.match(/^[A-Z]+/)![0];
  return [
    Number(a.slice(letters.length)) - 1,
    [...letters].reduce((n, ch) => 26 * n + ch.charCodeAt(0) - 64, 0) - 1,
  ];
}
function model(sheet: ArtifactSheet, formats: ArtifactBook['formats']): Partial<IWorksheetData> {
  const cellData: IWorksheetData['cellData'] = {},
    columnData: IWorksheetData['columnData'] = {},
    rowData: IWorksheetData['rowData'] = {};
  const styles: IStyleData[] = formats.map((f) => ({
    ff: f.family,
    fs: f.size,
    bl: f.bold ? 1 : 0,
    it: f.italic ? 1 : 0,
    cl: f.color ? { rgb: f.color } : undefined,
    bg: f.background ? { rgb: f.background } : undefined,
    ht: f.align === 'center' ? 2 : f.align === 'right' ? 3 : 1,
    bd: Object.fromEntries(
      f.borders.flatMap((v, i) =>
        v
          ? [
              [
                ['t', 'b', 'l', 'r'][i],
                {
                  s:
                    v.style === 'thick'
                      ? BorderStyleTypes.THICK
                      : v.style === 'medium'
                        ? BorderStyleTypes.MEDIUM
                        : BorderStyleTypes.THIN,
                  cl: { rgb: v.color },
                },
              ],
            ]
          : [],
      ),
    ),
  }));
  for (const [key, v] of Object.entries(sheet.cells)) {
    const [r, c] = point(key);
    // Only cached display strings enter the engine, including literal CSV cells beginning with '='.
    (cellData[r] ??= {})[c] = { v, t: CellValueType.STRING, s: styles[sheet.styles[key]] };
  }
  for (const [n, w] of Object.entries(sheet.widths)) columnData[+n - 1] = { w };
  for (const [n, h] of Object.entries(sheet.heights)) rowData[+n - 1] = { h };
  const { x, y } = sheet.freeze;
  return {
    id: 'view',
    name: sheet.name,
    rowCount: Math.max(50, sheet.rows),
    columnCount: Math.max(16, sheet.cols),
    cellData,
    columnData,
    rowData,
    freeze: { xSplit: x, ySplit: y, startRow: y || -1, startColumn: x || -1 },
    mergeData: sheet.merges.map((v) => {
      const [[startRow, startColumn], [endRow, endColumn]] = v.split(':').map(point);
      return { startRow, startColumn, endRow, endColumn };
    }),
  };
}

export function ExcelArtifactView(props: ViewProps & ArtifactBook) {
  const { sheets, formats, state, position } = props;
  const [index, setIndex] = useState(
    Math.max(
      0,
      sheets.findIndex((s) => s.name === (position.sheet ?? state.scene?.sheet)),
    ),
  );
  const sheet = sheets[index];
  const [cell, setCell] = useState('A1');
  const [range, setRange] = useState('A1');
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const localSelection = useRef<string>();
  const locate = useRef<(range: string) => void>();
  useLayoutEffect(() => {
    if (!sheet) return;
    const el = box.current!;
    const { univer, univerAPI } = createUniver({
      locale: LocaleType.ZH_CN,
      locales: { [LocaleType.ZH_CN]: zhCN },
      presets: [
        UniverSheetsCorePreset({
          container: el,
          header: false,
          toolbar: false,
          contextMenu: false,
          formulaBar: false,
          disableAutoFocus: true,
          footer: false,
          sheets: { enableFillHandle: false },
          formula: { initialFormulaComputing: CalculationMode.NO_CALCULATION },
        }),
      ],
    });
    const book = univerAPI.createWorkbook({
      id: 'artifact-' + crypto.randomUUID(),
      name: sheet.name,
      sheetOrder: ['view'],
      sheets: { view: model(sheet, formats) },
    });
    book.setEditable(false);
    const ws = book.getActiveSheet();
    let dragging = false,
      frame = 0;
    const saved = position.sheet === sheet.name ? position.sheetScroll : undefined;
    position.sheet = sheet.name;
    position.sheetScroll = saved;
    const cancel = () => {
      cancelAnimationFrame(frame);
      if (dragging) latest.current.drag('cancel');
      dragging = false;
    };
    const down = (event: PointerEvent) => {
      if (event.button !== 0 || !(event.target instanceof HTMLCanvasElement)) return;
      cancel();
      dragging = true;
      latest.current.drag('start');
    };
    // Univer commits mouse selection after pointerup. Query the public facade
    // on the next frame so single clicks and drag completions use the same range.
    const read = (pick: boolean) => {
      const r = ws.getActiveRange()?.getRange();
      if (!r) {
        cancel();
        return;
      }
      const start = addr(r.startRow, r.startColumn);
      const rangeA1 = start + ':' + addr(r.endRow, r.endColumn);
      setRange(rangeA1);
      setCell(start);
      if (pick && dragging) {
        dragging = false;
        localSelection.current = sheet.name + '!' + rangeA1;
        latest.current.pick({ type: 'sheet-cells', sheet: sheet.name, rangeA1 });
      }
    };
    const up = () => {
      if (dragging) frame = requestAnimationFrame(() => read(true));
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cancel();
        return;
      }
      if (!dragging) frame = requestAnimationFrame(() => read(false));
    };
    el.addEventListener('pointerdown', down, true);
    el.addEventListener('keyup', key);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel);
    // Univer stores the scroll origin relative to the unfrozen viewport.
    // Replay the same command with both intra-cell offsets after layout.
    const scrollTo = (origin: NonNullable<typeof position.sheetScroll>) =>
      univerAPI.syncExecuteCommand('sheet.command.scroll-view', {
        unitId: book.getId(),
        sheetId: ws.getSheetId(),
        ...origin,
        duration: 0,
      });
    let ready = false;
    let pending: string | undefined;
    locate.current = (range) => {
      if (!ready) {
        pending = range;
        return;
      }
      if (dragging || localSelection.current === sheet.name + '!' + range) return;
      const active = ws.getActiveRange()?.getRange();
      if (
        active &&
        addr(active.startRow, active.startColumn) + ':' + addr(active.endRow, active.endColumn) === range
      )
        return;
      const [row, column] = point(range.split(':')[0]);
      ws.setActiveRange(ws.getRange(range));
      const viewport = ws.getVisibleRange();
      if (
        !viewport ||
        row < viewport.startRow ||
        row > viewport.endRow ||
        column < viewport.startColumn ||
        column > viewport.endColumn
      )
        scrollTo({
          sheetViewStartRow: Math.max(0, row - sheet.freeze.y),
          sheetViewStartColumn: Math.max(0, column - sheet.freeze.x),
          offsetX: 0,
          offsetY: 0,
        });
      setCell(range.split(':')[0]);
      setRange(range);
    };
    let restoreFrame = 0;
    const restore = (stage: LifecycleStages) => {
      if (stage < LifecycleStages.Rendered || ready || restoreFrame) return;
      restoreFrame = requestAnimationFrame(() => {
        ready = true;
        if (saved) scrollTo(saved);
        if (pending) locate.current?.(pending);
      });
    };
    const lifecycle = univerAPI.addEvent(univerAPI.Event.LifeCycleChanged, ({ stage }) => restore(stage));
    restore(univerAPI.getCurrentLifecycleStage());
    const scrollEvent = univerAPI.addEvent(univerAPI.Event.Scroll, () => {
      if (!ready || position.sheet !== sheet.name || !el.clientWidth) return;
      const { sheetViewStartRow, sheetViewStartColumn, offsetX, offsetY } = ws.getScrollState();
      position.sheetScroll = { sheetViewStartRow, sheetViewStartColumn, offsetX, offsetY };
    });
    return () => {
      cancelAnimationFrame(restoreFrame);
      lifecycle.dispose();
      scrollEvent.dispose();
      locate.current = undefined;
      el.removeEventListener('pointerdown', down, true);
      el.removeEventListener('keyup', key);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel);
      cancel();
      univer.dispose();
    };
  }, [sheet]);
  useEffect(() => {
    const s = state.packet?.selection;
    if (s?.type !== 'sheet-cells') {
      localSelection.current = undefined;
      return;
    }
    const i = sheets.findIndex((v) => v.name === s.sheet);
    if (i < 0) return;
    if (i !== index) {
      position.sheetScroll = undefined;
      position.sheet = s.sheet;
      setIndex(i);
      return;
    }
    const timer = setTimeout(() => locate.current?.(s.rangeA1), 120);
    return () => clearTimeout(timer);
  }, [state.packet, index]);
  if (!sheet) return <p>工作表为空</p>;
  return (
    <>
      <div className="art-options">
        <strong>{range}</strong>
        <span>ƒx</span>
        <input
          style={{ flex: 1 }}
          aria-label="公式栏"
          readOnly
          value={sheet.formulas[cell] ?? sheet.cells[cell] ?? ''}
        />
        {sheet.formulas[cell] && <span>缓存值 {sheet.cells[cell] || '待计算'}</span>}
        <span>只读</span>
      </div>
      <div
        className="art-univer"
        data-art-sheet={sheet.name}
        ref={box}
        style={{ position: 'relative', minHeight: 0, flex: 1, overflow: 'hidden' }}
      />
      <div className="art-sheets">
        {sheets.map((s, i) => (
          <button
            key={s.name}
            aria-pressed={index === i}
            onClick={() => {
              if (i !== index) {
                props.clear();
                position.sheet = s.name;
                position.sheetScroll = undefined;
                setIndex(i);
                setRange('A1');
                setCell('A1');
              }
            }}
          >
            {s.name}
          </button>
        ))}
      </div>
    </>
  );
}
