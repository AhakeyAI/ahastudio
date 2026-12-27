import { sensitiveText } from '../artifacts/probe-guard.js';
export const members = [
  {
    id: 'main',
    handle: 'main',
    name: '林夏',
    role: '主助手',
    aliases: ['主助手', '主智能体', '主代理', '主持人', '主Agent', '主 agent'],
  },
  {
    id: 'design',
    handle: 'design',
    name: '阿澈',
    role: '设计',
    aliases: ['设计', '设计师', '设计助手', '设计智能体'],
  },
  {
    id: 'dev',
    handle: 'dev',
    name: '小屿',
    role: '开发',
    aliases: ['开发', '开发者', '开发助手', '开发智能体', '程序员'],
  },
];
export type Member = (typeof members)[number];
export function invite(list: Member[], raw: unknown): Member {
  if (list.length >= 6) throw Error('讨论室最多 6 人');
  const v = raw as Partial<Member>;
  if (!v || typeof v.name !== 'string' || typeof v.role !== 'string') throw Error('请填写称呼和职责');
  const name = v.name.normalize('NFKC').trim(),
    role = v.role.trim();
  if (
    !/^[\p{L}\d]{2,12}$/u.test(name) ||
    !/^[-\p{L}\d 、，。]{1,32}$/u.test(role) ||
    sensitiveText(name + role)
  )
    throw Error('称呼需 2–12 字，职责需 1–32 字');
  if (
    list
      .flatMap((m) => [m.handle, m.name, ...m.aliases])
      .some((alias) => alias.toLowerCase() === name.toLowerCase()) ||
    /^(?:停止|取消|暂停|别做了|我|系统)$/.test(name)
  )
    throw Error('称呼已使用或与指令冲突');
  const id = 'guest-' + (list.length - 2);
  return { id, handle: id, name, role, aliases: [] };
}
