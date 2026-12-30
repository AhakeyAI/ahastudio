import type { RoomEngineIssue } from '../../../electron/artifacts/room-model-state';

export type Member = { id: string; name: string; role: string; handle: string; working: boolean };
export type Activity = {
  id: string;
  kind: 'reasoning' | 'command' | 'file_change' | 'tool_call' | 'plan';
  label: string;
  detail: string;
  status: 'running' | 'completed' | 'failed' | 'declined';
};
export type Job = {
  engineIssue?: RoomEngineIssue;
  id: string;
  member: string;
  progress?: string;
  activities?: Activity[];
  queued?: boolean;
  followUp?: { id: string; text: string; draft?: boolean };
  status: string;
  source?: string;
  review?: string;
  assignments?: { member: string; question: string }[];
};
export type Row = {
  id: string;
  name: string;
  member?: string;
  text: string;
  created?: number;
  snapshot?: string;
  external?: boolean;
  image?: boolean;
  thumbnail?: string;
  web?: boolean;
  label?: string;
  currentSelection?: boolean;
  savedSelection?: boolean;
  files?: { name: string }[];
  job?: Job;
};
export type RoomState = {
  choosePrimary?: Pick<import('../../types').ArtifactOpen, 'kind' | 'entry'>;
  coordination?: {
    roomId?: string;
    workstreamId: string; enabled: boolean; pending: number; needsRelocation: boolean;
    runMode: 'auto' | 'confirm';
    plan?: { id: string; summary: string; tasks: { title: string; role: string; writes: boolean; dependsOn: number[] }[] };
  };
  model:import('../../../electron/artifacts/room-model-state').RoomModel;
  demo: boolean;
  readOnly: boolean;
  detached: boolean;
  associate: boolean;
  unknown: boolean;
  centered: boolean;
  engine: string;
  speak: boolean;
  approval: string;
  rows: Row[];
  project: string;
  usage?: string;
  selection?: { image?: string; label: string } | null;
  dock: {
    ready: boolean;
    busy: boolean;
    fixed: boolean;
    recording: boolean;
    dictation?: boolean;
    enabled: boolean;
    ending: boolean;
    transcript: string;
    buildPreview?: string;
    version: string;
    versionBusy: boolean;
    versionPageSize: number;
    historical: boolean;
    terminal: boolean;
    working: string;
    versions: { key: string; label: string; pinned: boolean; createdAt?: number }[];
  };
  reply: { speaking: boolean; target: string; members: Member[]; error: string; engineIssue?: RoomEngineIssue };
};
export type RoomEvent = Partial<RoomState> & {
  stream?: { rowId: string; text: string; progress: string; activities: Activity[] };
  confirming?: boolean;
  open?: boolean;
  setup?: boolean;
  recovery?: { text: string; intent: { op: string; job: Job } };
  draft?: string;
  dictation?: { turn: string; text: string };
  audio?: string;
  captureId?: string;
  microphoneError?: string;
  level?: number;
  crop?: { id: string; image: string };
  deleted?: boolean;
  sent?: boolean;
};

export function roomError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /[\u4e00-\u9fff]/.test(message) && !/Error:|[\r\n]/i.test(message)
    ? message
    : '操作未完成，请重试或重新打开讨论室';
}

// A crop must keep its native pixel geometry until saved or canceled.
export function hideRoomAside(kind: string | undefined, side: string, selecting: boolean) {
  if (!selecting) return !side;
  return !(side === '画面' && (kind === 'native-window' || kind === 'mobile-simulator'));
}
