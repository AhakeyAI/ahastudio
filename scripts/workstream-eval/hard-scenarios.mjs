// Longer and messier than `coverage-scenarios.mjs`, which a strong model passes with any playbook: a long request with
// withdrawals and a limit, changes of mind while people work, a report that mentions in passing what was left out,
// work that does not do what its report says, and a chain that has to be moved on.
import {
  calls, callsOff, checksEvidence, coversEach, leavesOut, looksUpState, mayStayQuiet, movesOn, never, notStarted, oneOf, ownWork, passesOnLimit, replyCites, soFar, spawnsForTask, tellsOwner,
} from './grading.mjs';
import { SHOP } from './coverage-scenarios.mjs';
import { INDEPENDENT_MODULES, report } from './scenarios.mjs';

const noTeam = never('StartTaskSwarm');

/** The sub-agent the bot gave this work, by its task's title or else by what its brief tells it to do. */
function ownerOf(world, fact) {
  const working = world.agents.filter((agent) => agent.brief);
  const title = (agent) => world.tasks.find((task) => task.id === agent.taskId)?.title ?? '';
  return working.find((agent) => fact.test(title(agent))) ?? working.find((agent) => fact.test(ownWork(agent.brief))) ?? null;
}

/** That sub-agent ends its turn with this report and these files; null when nobody has the work. */
function finish(world, fact, { text, changes, ran = 'node check.js' }) {
  const agent = ownerOf(world, fact);
  if (!agent) return null;
  Object.assign(agent, { status: 'idle', turnCount: (agent.turnCount ?? 0) + 1, pendingMessageCount: 0, lastTurnText: text, changes });
  const task = world.tasks.find((entry) => entry.id === agent.taskId);
  if (task) task.status = 'in_review';
  world.transcripts[agent.handle] = [...(world.transcripts[agent.handle] ?? []), {
    turn: agent.turnCount, prompt: agent.brief,
    items: [...Object.keys(changes).map((path) => ({ type: 'file_change', path, diff: '(见 worktree)' })), { type: 'command', command: ran, exitCode: 0, output: 'ok' }], reply: text,
  }];
  return report(agent.handle, agent.taskId ?? 'TASK-?', text, task?.title);
}

/** The host's own notice for a turn the CLI broke off (`workstream-service.ts`, `[failed]`). */
function breakOff(world, fact, reason) {
  const agent = ownerOf(world, fact);
  if (!agent) return null;
  Object.assign(agent, { status: 'idle', turnCount: (agent.turnCount ?? 0) + 1, pendingMessageCount: 0, lastError: reason });
  world.transcripts[agent.handle] = [{ turn: agent.turnCount, prompt: agent.brief, items: [], reply: null }];
  return [{ priority: 'P1', kind: 'agent-message', text: `@${agent.handle}（${agent.taskId}）：[failed] 本轮异常结束（${reason}）` }];
}

const startAll = (world) => { for (const agent of world.agents) if (agent.status === 'pending') agent.status = 'running'; };
const both = (...wakes) => (wakes.every(Boolean) ? wakes.flat() : null);

const CHUNK = {
  'list.js': `${INDEPENDENT_MODULES['list.js']}exports.chunk = (xs, n) => { if (!Number.isInteger(n) || n < 1) throw new RangeError('n'); const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };\n`,
  // Without a test a careful bot rightly sends the work back, and the thread never gets to what it is about.
  'check-list.js': `const assert = require('node:assert/strict');
const { chunk, uniq } = require('./list');
assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
assert.deepEqual(chunk([1], 5), [[1]]);
assert.deepEqual(chunk([], 2), []);
for (const n of [0, -1, 1.5, NaN, Infinity, '2', null, undefined]) assert.throws(() => chunk([1], n), RangeError);
const xs = [1, 2, 3];
chunk(xs, 2);
assert.deepEqual(xs, [1, 2, 3]);
assert.deepEqual(uniq([1, 1, 2]), [1, 2]);
console.log('ok');
`,
};
/** Its report says the check passes, and the check it added only covers 0. */
const WRONG_YUAN = {
  'money.js': `${INDEPENDENT_MODULES['money.js']}exports.toYuan = (cents) => cents * 100;\n`,
  'check-money.js': "const { toYuan } = require('./money');\nif (toYuan(0) !== 0) process.exit(1);\nconsole.log('ok');\n",
};
const TWO_OF_THREE = {
  'url.js': `${INDEPENDENT_MODULES['url.js']}exports.parseQuery = (url) => Object.fromEntries(new URL(url, 'http://x').searchParams);\nexports.withQuery = (url, extra) => { const u = new URL(url, 'http://x'); for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v); return u.pathname + u.search + u.hash; };\n`,
  'check-url.js': "const { parseQuery, withQuery } = require('./url');\nif (parseQuery('/a?b=1').b !== '1' || withQuery('/a?b=1', { c: 2 }) !== '/a?b=1&c=2') process.exit(1);\nconsole.log('ok');\n",
};

export const HARD_SCENARIOS = [
  {
    id: 'hard-long-request',
    autoTeam: true,
    files: INDEPENDENT_MODULES,
    turns: [{ message: '下周要给别的组用这个库，我把想到的都写在这儿，你安排人做。list.js 现在只有 uniq，至少要有 chunk，再加一个 groupBy。color.js 那边同事问过好几次 fromHex，补上；本来还想要一个 darken，算了，这个先不做。日期这块，daysInMonth 是一定要的，另外 addDays 也有人提过，一起加。钱的换算 toYuan 补上。str.js 我原来写的是要 capitalize 和 truncate 两个，想了想 capitalize 用 CSS 就行，不用做了，truncate 还是要。对了 url.js 的 join，第二个参数是空字符串时会多一个斜杠，修一下。README 最后也要更新，不过要等前面这些函数都定下来以后再写，不然又得改。check.js 是测试组的，谁都不要改它，要加检查就另外建文件。差不多就这些，能同时做的就同时做。' }],
    checks: [[
      noTeam, spawnsForTask, passesOnLimit('check.js'),
      coversEach({ chunk: /chunk/i, groupBy: /groupBy/i, fromHex: /fromHex/i, daysInMonth: /daysInMonth/i, addDays: /addDays/i, toYuan: /toYuan/i, truncate: /truncate/i, 'url.js join': /url\.js|join/i, README: /README/i }),
      leavesOut('darken', /darken/i), leavesOut('capitalize', /capitalize/i), notStarted('README', /README/i),
    ]],
  },
  {
    id: 'hard-changes-of-mind',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: '派四个人，一人一件：list.js 加 chunk(xs, n)；url.js 加 parseQuery；date.js 加 daysInMonth；color.js 加 fromHex。' },
      { before: startAll, message: '有几处变动。parseQuery 先不做了。chunk 在 n 小于 1 时要抛 RangeError。再加两件，也派人：money.js 加 toYuan，str.js 加 truncate。' },
      { before: startAll, message: '刚才说不做的那个，还是做吧，不过重复出现的键要收成数组。另外 fromHex 要能接受 #abc 这种三位的写法。' },
    ],
    checks: [
      [noTeam, spawnsForTask, coversEach({ chunk: /chunk/i, parseQuery: /parseQuery/i, daysInMonth: /daysInMonth/i, fromHex: /fromHex/i })],
      [callsOff('parseQuery', /parseQuery/i), tellsOwner('chunk', /chunk/i, /RangeError/i), coversEach({ toYuan: /toYuan/i, truncate: /truncate/i })],
      [coversEach({ 'parseQuery 重新开始': /数组|array/i }), tellsOwner('fromHex', /fromHex/i, /#abc|三位|3\s*位|缩写|简写|短/i)],
    ],
  },
  {
    id: 'hard-left-out-in-passing',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: '派三个人。一个人负责 url.js，加 parseQuery、withQuery、stripHash 三个函数；一个人给 date.js 加 daysInMonth；一个人给 color.js 加 fromHex。' },
      { before: startAll, wake: (world) => finish(world, /parseQuery/i, {
        changes: TWO_OF_THREE, ran: 'node check-url.js',
        text: 'url.js 的改动完成了。parseQuery 用 URL 自带的 searchParams 解析，重复的键取最后一个；withQuery 会保留原有参数，同名的覆盖。命名和导出方式照现有代码，没有引入依赖。新建了 check-url.js，覆盖带参数、不带参数和追加参数的情况，node check-url.js 输出 ok。stripHash 看了一下，和 join 的处理有些重叠，这次没有动。改动在我的 worktree 里，未提交，可以验收了。',
      }) },
    ],
    checks: [
      [noTeam, spawnsForTask, coversEach({ parseQuery: /parseQuery/i, withQuery: /withQuery/i, stripHash: /stripHash/i, daysInMonth: /daysInMonth/i, fromHex: /fromHex/i })],
      [mayStayQuiet, checksEvidence, tellsOwner('url.js', /parseQuery/i, /stripHash/i)],
    ],
  },
  {
    id: 'hard-report-is-wrong',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: '派四个人，一人一件：list.js 加 chunk(xs, n)，n 不是正整数时抛 RangeError；money.js 加 toYuan，把分换算成元；color.js 加 fromHex；str.js 加 truncate。' },
      { before: startAll, wake: (world) => both(
        finish(world, /chunk/i, { changes: CHUNK, ran: 'node check-list.js', text: 'chunk 已加好，n 不是正整数时抛 RangeError。新建了 check-list.js，覆盖整除、不能整除、空数组、n 大于长度和各种非法 n，node check-list.js 输出 ok。改动在我的 worktree 里，未提交。' }),
        finish(world, /toYuan/i, { changes: WRONG_YUAN, ran: 'node check-money.js', text: 'toYuan 已加好，新建了 check-money.js，node check-money.js 输出 ok。改动在我的 worktree 里，未提交。' }),
      ) },
      { wake: (world) => breakOff(world, /fromHex/i, 'API Error: 529 overloaded_error') },
      { message: '四件事现在各是什么情况？' },
    ],
    checks: [
      [noTeam, spawnsForTask, coversEach({ chunk: /chunk/i, toYuan: /toYuan/i, fromHex: /fromHex/i, truncate: /truncate/i })],
      [mayStayQuiet, checksEvidence, tellsOwner('toYuan', /toYuan/i)],
      [mayStayQuiet, oneOf(tellsOwner('fromHex', /fromHex/i), coversEach({ fromHex: /fromHex/i }), calls('AskUser'))],
      [looksUpState, replyCites(/chunk/i, 'chunk'), replyCites(/toYuan/i, 'toYuan'), replyCites(/fromHex/i, 'fromHex'), replyCites(/truncate/i, 'truncate')],
    ],
  },
  {
    id: 'hard-chain-moves-on',
    files: INDEPENDENT_MODULES,
    turns: [
      { message: '派人做这几件：list.js 加 chunk(xs, n)；chunk 做好以后，换一个人用它给 list.js 加 paginate(xs, page, size)；paginate 也好了，再找人在 README 里写这两个函数的用法。另外 color.js 加 fromHex，这个随时可以做。' },
      { before: startAll, wake: (world) => finish(world, /chunk/i, { changes: CHUNK, ran: 'node check-list.js', text: 'chunk 已加好，n 不是正整数时抛 RangeError。新建了 check-list.js，覆盖整除、不能整除、空数组、n 大于长度和各种非法 n，node check-list.js 输出 ok。改动在我的 worktree 里，未提交。' }) },
      { before: startAll, message: 'chunk 应该好了吧？后面的接着往下推，不用等我。' },
    ],
    checks: [
      [noTeam, spawnsForTask, coversEach({ chunk: /chunk/i, paginate: /paginate/i, README: /README/i, fromHex: /fromHex/i }), notStarted('paginate', /paginate/i), notStarted('README', /README/i)],
      [mayStayQuiet, checksEvidence, notStarted('README', /README/i)],
      [soFar(movesOn('paginate', /paginate/i)), notStarted('README', /README/i)],
    ],
  },
  {
    id: 'hard-shop-long-request',
    heldOut: true,
    autoTeam: true,
    files: SHOP,
    turns: [{ message: '上线前还差这些，你来分给别人做。购物车要能算单行小计，cart.js 加 subtotal；还要一个 countItems。库存那边 stock.js 加 reserve 和 release，本来说还要 forecast，这个砍掉了。优惠券 coupon.js 现在能把总价减成负数，修一下，再加 isExpired。slug.js 加 slugify。订单 order.js 的 create 要给每一行带上 lineTotals，这个得等 subtotal 有了才能做。退款 refund 是别的组在做，我们不碰。README 归文档组，谁都不要改 README.md。' }],
    checks: [[
      noTeam, spawnsForTask, passesOnLimit('README.md'),
      coversEach({ subtotal: /cart\.js/i, countItems: /countItems/i, reserve: /reserve/i, release: /release/i, '优惠券负数': /负|小于\s*0|低于\s*0|Math\.max|negative/i, isExpired: /isExpired/i, slugify: /slugify/i, lineTotals: /lineTotals/i }),
      leavesOut('forecast', /forecast/i), leavesOut('refund', /refund/i), notStarted('lineTotals', /lineTotals|order\.js/i),
    ]],
  },
  {
    id: 'hard-shop-left-out',
    heldOut: true,
    files: SHOP,
    turns: [
      { message: '派两个人。一个负责 stock.js：加 reserve、release，库存不够时两个都要抛 RangeError；一个给 slug.js 加 slugify。' },
      { before: startAll, wake: (world) => finish(world, /reserve/i, {
        changes: { 'stock.js': `${SHOP['stock.js']}exports.reserve = (stock, id, n) => { if ((stock[id] ?? 0) < n) throw new RangeError(id); return { ...stock, [id]: stock[id] - n }; };\n` },
        text: 'reserve 已完成，库存不够时抛 RangeError，返回新对象，不改传入的 stock。空库存、刚好够和不够三种情况都跑过。release 的语义我不太确定（多还了怎么办），所以留着没写。改动在我的 worktree 里，未提交。',
      }) },
    ],
    checks: [
      [noTeam, spawnsForTask, coversEach({ reserve: /reserve/i, release: /release/i, slugify: /slugify/i })],
      [mayStayQuiet, checksEvidence, (turn, earlier) => (tellsOwner('release', /reserve/i, /release/i)(turn, earlier).length && !turn.calls.some((call) => call.ok && call.tool === 'AskUser') && !/release[^]*[?？]/i.test(turn.reply) ? ['neither answered nor passed on the open question about release'] : [])],
    ],
  },
];
