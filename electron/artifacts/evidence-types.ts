import type { ArtifactSurfaceKind } from './surface-types.js';
export type ArtifactSelectionGeometry =
  | {
      type: 'dom-area';
      kind: 'area' | 'point';
      anchor: string;
      tracking?: import('./probe-guard.js').WebTracking;
      offset?: { x: number; y: number; width: number; height: number };
      rect: { x: number; y: number; width: number; height: number };
      items: Array<{
        id: string;
        key: string;
        role: string;
        label: string;
        classes: string[];
        x: number;
        y: number;
      }>;
    }
  | { type: 'code-range'; file: string; startLine: number; endLine: number }
  | {
      type: 'doc-page-rect';
      file: string;
      page: number;
      totalPages: number;
      normRect: { x: number; y: number; width: number; height: number };
      wordSource?:string; wordFragment?:number; blockIndex?:number; tablePath?:{table:number;row:number;cell:number};
      emu?:{x:number;y:number;cx:number;cy:number};
      objects?:Array<{shapeId:string;type:string;x:number;y:number;cx:number;cy:number}>;
      textAnchor?: string;
    }
  | { type: 'sheet-cells'; file: string; sheet: string; rangeA1: string; rowCount: number; colCount: number; formulas?:Record<string,string> }
  | {
      type: 'image-rect';
      file: string;
      normRect: { x: number; y: number; width: number; height: number };
      naturalWidth: number;
      naturalHeight: number;
    }
  | { type: 'terminal-range'; ptyId: string; startRow: number; endRow: number; cols: number };

export interface ArtifactEvidenceExcerpt {
  id: string;
  file: string;
  startLine?: number;
  endLine?: number;
  sheet?: string;
  rangeA1?: string;
  page?: number;
  content: string;
  truncated: boolean;
}

export interface NativeEvidenceMeta{
 platform:'macos'|'windows';sourceKind:'desktop'|'ios'|'android';deviceName?:string;orientation:'portrait'|'landscape';dpiScale?:number;
}
export interface ArtifactEvidencePacket {
  sourceMode?: 'workspace-build-readonly' | 'snapshot' | 'local-server';
  frozen?: boolean;
  buildPreview?: '当前构建预览（未纳入快照版本冻结）';
  schemaVersion: 1;
  packetId: string;
  token: string;
  createdAt: number;
  workspace: {
    rootPath: string;
    kind: 'git' | 'folder';
    gitState: 'ready' | 'unborn' | 'none';
    workspaceId: string | null;
  };
  snapshotId: string | 'working';
  artifact: {
    artifactId: string;
    kind: ArtifactSurfaceKind;
    title: string;
    entry: string;
  };
  label: string;
  selection: ArtifactSelectionGeometry;
  screenshot?: {
    mime: 'image/png';
    dataUrl: string;
    sha256: string;
    width: number;
    height: number;
  };
  excerpts: ArtifactEvidenceExcerpt[];
  sceneState?: Record<string, unknown>;
}
