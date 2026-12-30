export type ArtifactSurfaceKind =
  | 'room-centered'
  | 'web-static'
  | 'web-local-server'
  | 'code-diff'
  | 'markdown'
  | 'image'
  | 'office-pdf'
  | 'office-word'
  | 'office-ppt'
  | 'office-excel'
  | 'media' | 'unknown'
  | 'native-window' | 'mobile-simulator' | 'terminal-cli';

export type ArtifactRenderHost = 'web-contents-view' | 'renderer-dom' | 'renderer-xterm';

export interface ArtifactDescriptor {
  sourceMode?: 'workspace-build-readonly' | 'snapshot' | 'local-server';
  frozen?: boolean;
  buildPreview?: '当前构建预览（未纳入快照版本冻结）';
  artifactId: string;
  workspaceRoot: string;
  kind: ArtifactSurfaceKind;
  renderHost: ArtifactRenderHost;
  title: string;
  /** Relative entry, local URL or terminal session id. */
  entry: string;
  snapshotId: string | 'working';
  capabilities: {
    selectable: boolean;
    highlightable: boolean;
    snapshotSwitchable: boolean;
    sceneRestorable: boolean;
  };
}

export interface ArtifactSurfaceAdapter {
  readonly id: string;
  readonly supportedKinds: readonly ArtifactSurfaceKind[];
  /** Find supported workspace entries. */
  detect(ctx: {
    workspaceRoot: string;
    files: readonly string[];
    localUrls?: readonly string[];
  }): Promise<ArtifactDescriptor[]>;
  /** Prepare read-only content for this version. */
  prepare(
    desc: ArtifactDescriptor,
    opts: { snapshotId: string | 'working'; signal?: AbortSignal; demo?:Buffer;authorized?: () => boolean },
  ): Promise<PreparedArtifact>;
  /** Idempotent instance cleanup. */
  dispose(instanceId: string): Promise<void>;
}

export interface PreparedArtifact {
  instanceId: string;
  descriptor: ArtifactDescriptor;
  url: string;
  accessKey?: string;
  verifyPage?: (url: string) => Promise<string>;
}
