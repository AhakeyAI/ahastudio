import { z } from 'zod';

// Shared by documents, native sources, terminal excerpts and credential checks.
// A user-drawn web crop only validates the shape and size of its metadata.
export function sensitiveText(value: string): boolean {
  const text = value.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
  return /(?:pass(?:word|wd|phrase)|api[-_ ]?key|access[-_ ]?key|token|secret|bearer\b|private[-_ ]?key|authorization|one[-_ ]?time[-_ ]?code|cc-(?:number|csc)|(?:密[码钥]|口令|验证码|令牌|私钥|银行卡号|身份证号)|(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z0-9_-]{8,}|eyJ[a-z0-9_-]{5,}\.[a-z0-9_-]+\.[a-z0-9_-]+)/i.test(
    text,
  );
}

export const privacyMessage = '选区包含敏感内容，请重新选取';
export const captureMessage = '无法读取网页选区，请重新框选';
export class ProbeError extends Error {
  constructor(
    message: string,
    readonly reasonCode:
      | 'capture'
      | 'timeout'
      | 'viewport'
      | 'changed'
      | 'invalid_reply'
      | 'origin'
      | 'selection' = 'capture',
  ) {
    super(message);
  }
}

export async function bounded<T>(operation: Promise<T>, ms = 1800): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProbeError('目标页面未响应，请重试', 'timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ProbeError(captureMessage, 'invalid_reply');
  return result.data;
}

const safeString = (length: number) =>
  z
    .string()
    .min(1)
    .max(length)
    .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value));
const coordinate = z.number().min(-10_000_000).max(10_000_000);
const dimension = z.number().positive().max(16384);
const rect = z.strictObject({ x: coordinate, y: coordinate, width: dimension, height: dimension });
const path = z.array(z.number().int().min(0).max(100000)).max(96);
const key = safeString(900).refine((value) => {
  if (!value.startsWith('[')) return /^[a-z][\w:-]*:.+/is.test(value);
  try {
    return z.tuple([path, safeString(180)]).safeParse(JSON.parse(value)).success;
  } catch {
    return false;
  }
});
const targetItem = z.strictObject({
  id: z.string().regex(/^t(?:[0-9]|1[0-9]|2[0-3])$/),
  key,
  role: safeString(80),
});
const item = targetItem.extend({
  label: safeString(70),
  path,
  classes: z.array(safeString(256)).max(8),
  selected: z.enum(['true', 'false']).nullable(),
  x: coordinate.int(),
  y: coordinate.int(),
});
const target = z.strictObject({
  kind: z.enum(['area', 'point']),
  label: safeString(380),
  anchor: key,
  offset: rect.optional(),
  items: z.array(targetItem).min(1).max(24),
});
function validTarget(value: z.infer<typeof target>): boolean {
  return (
    value.items[0].key === value.anchor &&
    value.items.every((element, i) => element.id === 't' + i) &&
    new Set(value.items.map((element) => element.key)).size === value.items.length
  );
}
export const sceneTarget = target.refine(validTarget);
export const selection = target.extend({ items: z.array(item).min(1).max(24), r: rect }).refine(validTarget);
const measurement = z.strictObject({
  r: rect,
  viewport: z.strictObject({ width: dimension, height: dimension }),
  visible: z.boolean(),
  revision: z.number().int().nonnegative(),
});
export const poll = z.union([
  selection,
  z.strictObject({ cancelled: z.literal(true) }),
  z.strictObject({ error: z.enum([captureMessage, '请拖出一个更大的选区']) }),
]);

// Never forward image bytes, file paths, source excerpts or host metadata to the page.
const recallInput = z.object({ ...target.shape, items: z.array(z.object(targetItem.shape)).min(1).max(24) });
export function recallTarget(value: unknown): z.infer<typeof sceneTarget> {
  return checked(sceneTarget, checked(recallInput, value));
}

const flag = z.boolean();
const replies: Record<string, z.ZodType> = {
  ready: flag,
  mode: flag,
  clear: flag,
  scrollTo: flag,
  valid: flag,
  highlight: flag,
  scroll: z.strictObject({ left: coordinate, top: coordinate }),
  poll: poll.nullable(),
  resolve: selection.nullable(),
  measure: measurement.nullable(),
};
export function parseReply(op: string, value: unknown): unknown {
  if (!Object.hasOwn(replies, op)) throw new ProbeError('未知页面操作');
  return checked(replies[op], value);
}

// Guard the capture on both sides. Keep the drag fixed in viewport pixels, independent of the live DOM.
export function captureRect(value: unknown, scale: number) {
  const { r, viewport, visible } = checked(measurement, value);
  if (!visible || r.x < 0 || r.y < 0 || r.x + r.width > viewport.width || r.y + r.height > viewport.height)
    throw new ProbeError('请将目标完整移入窗口，再重新选取', 'viewport');
  if (!(scale > 0 && scale <= 5)) throw new ProbeError(captureMessage);
  const x = Math.ceil(r.x * scale),
    y = Math.ceil(r.y * scale);
  const width = Math.floor((r.x + r.width) * scale) - x,
    height = Math.floor((r.y + r.height) * scale) - y;
  if (width < 1 || height < 1 || width * height > 32_000_000)
    throw new ProbeError('截图尺寸超出范围，请调整选区', 'selection');
  return { x, y, width, height };
}

export function confirmCapture(before: unknown, after: unknown, scale: number, currentScale: number): void {
  const first = checked(measurement, before),
    last = checked(measurement, after);
  captureRect(first, scale);
  captureRect(last, currentScale);
  if (
    scale !== currentScale ||
    first.revision !== last.revision ||
    first.r.x + first.r.width > last.viewport.width ||
    first.r.y + first.r.height > last.viewport.height ||
    (['x', 'y', 'width', 'height'] as const).some((k) => Math.abs(first.r[k] - last.r[k]) > 1)
  )
    throw new ProbeError('截图时页面已变化，请重新框选', 'changed');
}

export function safeSourceTitle(value: string) {
  const name = value.normalize('NFKC');
  return value.length <= 200 && name.length <= 200 && !!name.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value) &&
    !sensitiveText(name) && !sensitiveText(value);
}
