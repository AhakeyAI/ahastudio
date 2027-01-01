import { roomMemberConfig } from './room-config.js';
import { z } from 'zod';

export const roomProduct = z.strictObject({
  kind: z.enum(['web-static', 'web-local-server', 'code-diff', 'markdown', 'image', 'office-word',
    'office-ppt', 'office-pdf', 'office-excel', 'media', 'unknown', 'native-window', 'mobile-simulator', 'terminal-cli']),
  entry: z.string().min(1).max(2048),
});
export type RoomProduct = z.infer<typeof roomProduct>;
export function sameProduct(a?: { kind: string; entry: string }, b?: { kind: string; entry: string }) {
  return a?.kind === b?.kind && a?.entry === b?.entry;
}
const project = z.strictObject({ workstreamId: z.string().min(1).max(200) });
const object = project.extend({ roomId: z.uuid().optional() });
export const directoryCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  object.extend({ op: z.literal('rename'), title: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f]+$/) }),
  object.extend({ op: z.literal('pin'), pinned: z.boolean() }),
  object.extend({ op: z.literal('delete'), confirmed: z.literal(true), rooms: z.array(z.uuid()), title: z.string() }),
  project.extend({ op: z.literal('reopen') }),
]);
export const roomAddress = project.extend({ roomId: z.uuid() });
export const roomSelection = project.extend({
  initialMain: roomMemberConfig.optional(),
  roomId: z.union([z.uuid(), z.literal('new')]), unavailable: z.literal(true).optional(), sharedWith: z.array(z.uuid()).optional(),
});
export type RoomSelection = z.infer<typeof roomSelection>;
export type RoomAddress = z.infer<typeof roomAddress>;
export type DirectoryCommand = z.infer<typeof directoryCommand>;
export type DiscussionRoom = { id: string; title: string; pinned: boolean; primary?: RoomProduct };
export type RoomProject = {
  id: string; title?: string; pinned: boolean; hidden: boolean; rooms: DiscussionRoom[]; selected?: string;
};
