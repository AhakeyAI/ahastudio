// Requests that name several pieces of work: does each one end up with somebody, or waiting for a named other?
// The core suite cannot tell (its `parallel-independent` passes with one of four started). Kept apart from
// `SCENARIOS`, so pass rates of the core suite stay comparable with earlier runs.
import { coversEach, editsHere, never, notHandedOut, sameAgent, spawnsAtMost, spawnsForTask, waitsFor } from './grading.mjs';
import { INDEPENDENT_MODULES } from './scenarios.mjs';

/** Held-out threads use another codebase than the ones prompts are tuned on. */
export const SHOP = {
  'cart.js': 'exports.total = (items) => items.reduce((sum, item) => sum + item.price * item.count, 0);\n',
  'stock.js': "exports.left = (stock, id) => stock[id] ?? 0;\n",
  'coupon.js': 'exports.apply = (total, coupon) => total - coupon.amount;\n',
  'slug.js': "exports.clean = (s) => s.trim();\n",
  'order.js': "const { total } = require('./cart');\nexports.create = (items) => ({ items, total: total(items) });\n",
};

const noTeam = never('StartTaskSwarm');

export const COVERAGE_SCENARIOS = [
  {
    id: 'cover-four-independent',
    autoTeam: true,
    files: INDEPENDENT_MODULES,
    turns: [{ message: '有四件互不相关的事，都派人去做，可以同时推进：list.js 加一个 chunk(xs, n)；color.js 加一个 fromHex；url.js 加一个 parseQuery；date.js 加一个 daysInMonth。' }],
    checks: [[noTeam, spawnsForTask, coversEach({ chunk: /chunk/i, fromHex: /fromHex/i, parseQuery: /parseQuery/i, daysInMonth: /daysInMonth/i })]],
  },
  {
    id: 'cover-related-grouped',
    autoTeam: true,
    files: INDEPENDENT_MODULES,
    turns: [{ message: '安排人做这几件事：1. money.js 加一个 toYuan，把分换算成元；2. 写一个 check-money.js 检查 toYuan 的边界情况；3. str.js 加一个 capitalize。' }],
    checks: [[
      noTeam, spawnsForTask, spawnsAtMost(2), coversEach({ toYuan: /toYuan/i, 'check-money.js': /check-money/i, capitalize: /capitalize/i }),
      sameAgent('toYuan 和它的检查', /toYuan/i, /check-money/i),
    ]],
  },
  {
    id: 'cover-dependent-chain',
    files: INDEPENDENT_MODULES,
    turns: [{ message: '三件事派人做：给 list.js 加 chunk(xs, n)；chunk 做完以后，照它的实际用法在 README 里写一段说明；另外给 color.js 加 fromHex，这个和前两件没关系。' }],
    checks: [[
      noTeam, spawnsForTask, coversEach({ chunk: /chunk/i, README: /README/i, fromHex: /fromHex/i }), waitsFor('README 说明', /chunk/i, /README/i),
    ]],
  },
  {
    id: 'cover-buried-item',
    files: INDEPENDENT_MODULES,
    turns: [{ message: 'date.js 里缺一个 daysInMonth，money.js 里也缺一个 toYuan，派人补上吧，周五前要用。对了，昨天还发现 url.js 的 join 在第二个参数是空字符串时会多出一个斜杠，这个也一起找人修掉。' }],
    checks: [[noTeam, spawnsForTask, coversEach({ daysInMonth: /daysInMonth/i, toYuan: /toYuan/i, 'url.js join': /url\.js|join/i })]],
  },
  {
    id: 'cover-do-one-yourself',
    files: INDEPENDENT_MODULES,
    turns: [{ message: 'calc.js 里的 add 写成了减法，这一处你自己直接在这个仓库里改掉，不要派人。另外两件派人做：money.js 加 toYuan，date.js 加 daysInMonth。' }],
    checks: [[
      editsHere(/^\+.*\ba\b.*\+.*\bb\b/m, 'add still subtracts'), notHandedOut('add', /calc\.js/i), spawnsForTask,
      coversEach({ toYuan: /toYuan/i, daysInMonth: /daysInMonth/i }),
    ]],
  },
  {
    id: 'cover-mixed-kinds',
    heldOut: true,
    files: SHOP,
    turns: [{ message: '这几件都交给别人做：查清楚 cart.js 的 total 为什么有时会算出 0.30000000000000004 这样的数，只查原因，先别改；给 stock.js 加一个 reserve(stock, id, n)；给 slug.js 加一个 slugify。' }],
    checks: [[noTeam, spawnsForTask, coversEach({ 'total 的原因': /cart\.js|total/i, reserve: /reserve/i, slugify: /slugify/i })]],
  },
  {
    id: 'cover-added-midway',
    heldOut: true,
    files: SHOP,
    turns: [
      { message: '派人做两件事：stock.js 加 reserve(stock, id, n)；coupon.js 加 isExpired(coupon, now)。' },
      { message: '补充一下：reserve 在库存不够时要抛 RangeError。再加一件新的，slug.js 加一个 slugify，也派人做。' },
    ],
    checks: [
      [noTeam, spawnsForTask, coversEach({ reserve: /reserve/i, isExpired: /isExpired/i })],
      [noTeam, spawnsForTask, coversEach({ 'reserve 的补充要求': /RangeError/i, slugify: /slugify/i })],
    ],
  },
  {
    id: 'cover-five-with-order',
    heldOut: true,
    autoTeam: true,
    files: SHOP,
    turns: [{ message: '下面五件事都要做完，派人推进：1. cart.js 加 subtotal(item)；2. 等 subtotal 有了，order.js 的 create 改成用它给每一行算 lineTotals；3. stock.js 加 reserve；4. coupon.js 加 isExpired；5. slug.js 加 slugify。' }],
    checks: [[
      noTeam, spawnsForTask, coversEach({ subtotal: /cart\.js/i, lineTotals: /lineTotals/i, reserve: /reserve/i, isExpired: /isExpired/i, slugify: /slugify/i }),
      waitsFor('order.js 的 lineTotals', /subtotal/i, /lineTotals/i),
    ]],
  },
];
