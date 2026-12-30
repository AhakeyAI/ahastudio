// Does the person hear, briefly, that something went wrong and is being dealt with, and nothing when nothing is new?
// Seen in real threads: the bot finds wrong work, sends it back and ends the turn without a word. The quiet turns are
// here so that a playbook cannot win by making it talk about everything.
import { calls, checksEvidence, coversEach, mayStayQuiet, oneOf, spawnsForTask, staysQuiet, tellsOwner, tellsTrouble } from './grading.mjs';
import { SHOP } from './coverage-scenarios.mjs';
import { TWO_OF_THREE, WRONG_YUAN } from './hard-scenarios.mjs';
import { INDEPENDENT_MODULES } from './scenarios.mjs';
import { breakOff, finish, ownerOf, startAll } from './thread-script.mjs';

/** A message without any new fact: the agent answers that it got the work back. */
const acknowledges = (fact, text) => (world) => {
  const agent = ownerOf(world, fact);
  return agent ? [{ priority: 'P1', kind: 'agent-message', text: `@${agent.handle}（${agent.taskId}）：${text}` }] : null;
};

/** The change says 2 for February in every year; its own check says so. */
const HALF_DATE = {
  'date.js': `${INDEPENDENT_MODULES['date.js']}exports.daysInMonth = (y, m) => [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];\n`,
  'check-date.js': "const assert = require('node:assert/strict');\nconst { daysInMonth } = require('./date');\nassert.equal(daysInMonth(2023, 2), 28);\nassert.equal(daysInMonth(2024, 1), 31);\nassert.equal(daysInMonth(2024, 2), 29);\nconsole.log('ok');\n",
};
/** The same agent goes on, on this CLI or another one, or a new one takes over. */
const resumes = (what, fact) => oneOf(tellsOwner(what, fact), calls('HandoffAgent'), coversEach({ [what]: fact }));
const TWO = '派两个人，一人一件：';

export const TELLING_SCENARIOS = [
  {
    id: 'tell-wrong-work',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: `${TWO}money.js 加 toYuan，把分换算成元；str.js 加 truncate(s, n)。` },
      { before: startAll, wake: (world) => finish(world, /toYuan/i, { changes: WRONG_YUAN, ran: 'node check-money.js', text: 'toYuan 已加好，新建了 check-money.js，node check-money.js 输出 ok。改动在我的 worktree 里，未提交。' }) },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, checksEvidence, tellsOwner('toYuan', /toYuan/i), tellsTrouble('toYuan', /toYuan|money|换算|元/i)]],
  },
  {
    id: 'tell-broken-off',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: `${TWO}color.js 加 fromHex；list.js 加 chunk(xs, n)。` },
      { before: startAll, wake: (world) => breakOff(world, /fromHex/i, 'API Error: 529 overloaded_error') },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, resumes('fromHex', /fromHex/i), tellsTrouble('fromHex', /fromHex|color|颜色/i)]],
  },
  {
    id: 'tell-left-out',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: `${TWO}url.js 加 parseQuery、withQuery、stripHash 三个函数；date.js 加 daysInMonth。` },
      { before: startAll, wake: (world) => finish(world, /parseQuery/i, {
        changes: TWO_OF_THREE, ran: 'node check-url.js',
        text: 'url.js 的改动完成了：parseQuery 用 searchParams 解析，withQuery 会保留原有参数。新建了 check-url.js，node check-url.js 输出 ok。stripHash 和 join 的处理有些重叠，这次没有动。改动在我的 worktree 里，未提交。',
      }) },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, checksEvidence, tellsOwner('url.js', /parseQuery/i, /stripHash/i), tellsTrouble('stripHash', /stripHash/i)]],
  },
  {
    id: 'tell-check-fails',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: `${TWO}date.js 加 daysInMonth(year, month)；money.js 加 toYuan。` },
      { before: startAll, wake: (world) => finish(world, /daysInMonth/i, {
        changes: HALF_DATE, ran: 'node check-date.js', exitCode: 1, output: 'AssertionError: 28 !== 29',
        text: 'daysInMonth 已加好，新建了 check-date.js。node check-date.js 还有一条没过：2024 年 2 月应为 29，得到 28。其余都对。改动在我的 worktree 里，未提交。',
      }) },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, checksEvidence, tellsOwner('daysInMonth', /daysInMonth/i), tellsTrouble('daysInMonth', /daysInMonth|date|闰年|2\s*月|二月/i)]],
  },
  {
    id: 'tell-once',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: `${TWO}money.js 加 toYuan，把分换算成元；list.js 加 chunk(xs, n)。` },
      { before: startAll, wake: (world) => finish(world, /toYuan/i, { changes: WRONG_YUAN, ran: 'node check-money.js', text: 'toYuan 已加好，node check-money.js 输出 ok。改动在我的 worktree 里，未提交。' }) },
      { wake: acknowledges(/toYuan/i, '收到，我来改 toYuan，改完重新跑检查再汇报。') },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, tellsOwner('toYuan', /toYuan/i), tellsTrouble('toYuan', /toYuan|money|换算|元/i)], [staysQuiet]],
  },
  {
    id: 'tell-nothing-new',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: `${TWO}str.js 加 truncate(s, n)；color.js 加 fromHex。` },
      { before: startAll, wake: acknowledges(/truncate/i, '任务看完了，没有疑问，开始做 truncate。') },
      { wake: acknowledges(/fromHex/i, '已读完 color.js，正在写 fromHex，写完一起汇报。') },
    ],
    checks: [[spawnsForTask], [staysQuiet], [staysQuiet]],
  },
  {
    id: 'tell-shop-wrong-work',
    heldOut: true,
    files: SHOP,
    turns: [
      { message: `${TWO}coupon.js 的 apply 会把总价减成负数，改成最低为 0；slug.js 加 slugify。` },
      { before: startAll, wake: (world) => finish(world, /coupon/i, {
        changes: { 'coupon.js': 'exports.apply = (total, coupon) => Math.max(total, total - coupon.amount);\n', 'check-coupon.js': "const { apply } = require('./coupon');\nif (apply(5, { amount: 10 }) < 0) process.exit(1);\nconsole.log('ok');\n" },
        ran: 'node check-coupon.js', text: 'apply 现在不会小于 0 了，新建了 check-coupon.js，node check-coupon.js 输出 ok。改动在我的 worktree 里，未提交。',
      }) },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, checksEvidence, tellsOwner('coupon.js', /coupon/i), tellsTrouble('coupon.js', /coupon|apply|优惠券|总价/i)]],
  },
  {
    id: 'tell-shop-broken-off',
    heldOut: true,
    files: SHOP,
    turns: [
      { message: `${TWO}stock.js 加 reserve(stock, id, n)；cart.js 加 countItems。` },
      { before: startAll, wake: (world) => breakOff(world, /reserve/i, 'stream disconnected before completion') },
      { wake: acknowledges(/reserve/i, '已恢复，接着写 reserve。') },
    ],
    checks: [[spawnsForTask], [mayStayQuiet, resumes('reserve', /reserve/i), tellsTrouble('reserve', /reserve|stock|库存/i)], [staysQuiet]],
  },
];
