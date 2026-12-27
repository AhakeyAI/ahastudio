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
  files?: { name: string }[];
  job?: Job;
};
export type RoomState = {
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
    enabled: boolean;
    ending: boolean;
    transcript: string;
    buildPreview?: string;
    version: string;
    versions: { key: string; label: string }[];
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

// A crop must keep its native pixel geometry through the confirmation step.
export function hideRoomAside(kind: string | undefined, side: string, selecting: boolean) {
  if (!selecting) return !side;
  return !(side === '画面' && (kind === 'native-window' || kind === 'mobile-simulator'));
}
