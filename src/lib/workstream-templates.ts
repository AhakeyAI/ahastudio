/**
 * Built-in Workstream templates, grouped by the person's role. A template's playbook is saved as an
 * ordinary shared document under `setup-notes/`, so the Orchestrator and every sub-agent start with
 * it and the person can edit it later. Its `initialWidgets` are pinned in the Workstream's 「面板」.
 */

import { LAUNCH_CHECKLIST, PROGRESS_BOARD, type WorkstreamTemplateWidget } from './workstream-template-widgets';

/** Every note under `setup-notes/` shares one 4 KiB budget; a playbook leaves room for the person's own. */
export const PLAYBOOK_MAX_BYTES = 2_400;
export const PLAYBOOK_PATH = 'setup-notes/playbook.md';
/** All answers of the person together; they come on top of `PLAYBOOK_MAX_BYTES`. */
export const ANSWERS_MAX_BYTES = 1_200;

export type WorkstreamTemplateArt =
  | 'branch' | 'scan' | 'migrate' | 'explore' | 'overlap' | 'hub' | 'pen' | 'launch' | 'check' | 'blank';

export interface WorkstreamQuestion {
  label: string;
  placeholder: string;
}

export interface WorkstreamTemplate {
  id: string;
  /** Raised when the playbook changes in substance; absent: 1. */
  version?: number;
  title: string;
  summary: string;
  art: WorkstreamTemplateArt;
  /** How the Orchestrator splits the work, in order. Empty for the blank template. */
  steps: readonly string[];
  /** Rules every agent of the Workstream follows. */
  rules: readonly string[];
  /** What must exist before a task counts as done. */
  done: readonly string[];
  /** Panels the Workstream starts with. */
  initialWidgets?: readonly WorkstreamTemplateWidget[];
  /** Asked before the start, all optional. The first answer is also the Workstream's goal. */
  questions?: readonly WorkstreamQuestion[];
  /** A skill of the CLIs this work goes better with, and what to tell the coordinator about it. */
  skill?: { name: string; steps: string };
}

export type WorkstreamCategoryId = 'general' | 'engineering' | 'security' | 'data' | 'product' | 'design';

export interface WorkstreamCategory {
  id: WorkstreamCategoryId;
  label: string;
  templates: readonly WorkstreamTemplate[];
}

const blank = (category: WorkstreamCategoryId): WorkstreamTemplate => ({
  id: `${category}-custom`,
  title: '自定义',
  summary: '自己描述目标，从零开始安排。',
  art: 'blank',
  steps: [],
  rules: [],
  done: [],
});

const vulnerability = (category: WorkstreamCategoryId): WorkstreamTemplate => ({
  id: `${category}-vulnerability`,
  title: '漏洞发现与修复',
  summary: '排查代码和依赖里的漏洞，逐条确认、修复并复查。',
  art: 'scan',
  steps: [
    '按模块或攻击面划分范围，派只读子 Agent 并行排查，互不重叠',
    '合并去重，每条都要有代码位置和触发路径；不能证实的标为“待确认”，不进入修复',
    '按严重程度排序，每个已确认的漏洞建一个任务，单独派可写子 Agent 修复',
    '修好后另派一个只读子 Agent 复查，不由修复者自己验收',
  ],
  rules: [
    '只在本机的代码和测试环境里验证，不对线上系统或第三方服务发起攻击',
    '发现密钥或口令时只写位置和类型，不要复制原文',
    '修复保持最小改动，不顺手重构',
  ],
  done: ['漏洞能说清成因和影响', '有修复前失败、修复后通过的测试或复现步骤', '复查结论已写进共享文档'],
});

export const WORKSTREAM_CATEGORIES: readonly WorkstreamCategory[] = [
  {
    id: 'general',
    label: '通用',
    templates: [
      {
        id: 'general-core',
        title: '通用工作',
        summary: '从任何一件事开始，边做边把分工固定下来。',
        art: 'overlap',
        steps: [
          '先弄清目标和范围，把要做的事拆成能独立完成的任务',
          '互不依赖的任务并行派出，有先后关系的写明依赖',
          '同一件事的后续修改交回原来的子 Agent，不另起新的',
        ],
        rules: ['范围不清时先问，不要自行扩大', '结论附上依据：文件位置、命令输出或来源'],
        done: ['成果已写进共享文档或工作树', '协调者亲自核对过，而不是只转述子 Agent 的话'],
      },
      {
        id: 'general-quality',
        title: '质量与风险检查',
        summary: '检查已有成果里的错误和风险，并修好它们。',
        art: 'check',
        steps: [
          '确定检查范围和标准，派只读子 Agent 分头检查',
          '合并结果，去掉重复和无法证实的，按影响排序',
          '影响大的逐条派人修复；拿不准该不该改的，问我',
          '修复后重新检查同一处',
        ],
        rules: ['每个问题写清位置、影响和依据', '检查阶段不改文件'],
        done: ['问题清单标明已修复、不处理或待决定', '已修复的都重新检查过'],
      },
      {
        id: 'general-project',
        title: '大型项目',
        summary: '有明确终点的项目，从启动一直做到收尾。',
        art: 'launch',
        steps: [
          '先写一份计划：目标、范围、里程碑、风险和验收标准，给我确认后再动工',
          '按里程碑建任务并写明依赖，一次只推进当前里程碑',
          '每个里程碑结束时汇总进展、偏差和下一步',
          '收尾时整体验收，列出遗留事项',
        ],
        rules: ['计划有变先更新计划文档，再改任务', '不提前做后面里程碑的内容'],
        done: ['验收标准逐条有证据', '计划文档和实际结果一致'],
        initialWidgets: [PROGRESS_BOARD],
      },
      {
        id: 'general-research',
        title: '研究',
        summary: '多路调查一个问题，留下有依据的结论。',
        art: 'explore',
        version: 2,
        questions: [
          { label: '想回答什么问题？', placeholder: '例如：我们该不该换掉现在的构建工具' },
          { label: '结论用来做什么决定？', placeholder: '例如：决定下个季度要不要安排迁移' },
          { label: '有没有指定的范围或资料？', placeholder: '例如：只看官方文档和本仓库的代码' },
        ],
        steps: [
          '把问题拆成几个可以独立回答的小问题，先查会影响决定的，不影响决定的少查或不查',
          '写下目前的假设，以及什么证据会推翻它',
          '每个小问题派一个只读子 Agent 调查，可以并行；也要主动找反面的证据',
          '对照各路结果，互相矛盾的地方再查一次',
          '汇总成一份报告：结论、依据、不确定之处和建议',
        ],
        rules: ['默认不修改项目代码', '区分事实、推断和猜测，事实要写来源'],
        done: ['报告已写进共享文档', '每条关键结论都能追到来源', '每个假设都标明成立、被推翻或证据不足'],
      },
      blank('general'),
    ],
  },
  {
    id: 'engineering',
    label: '工程',
    templates: [
      {
        id: 'engineering-core',
        version: 2,
        title: '日常开发',
        summary: '新功能、修 Bug、重构都可以从这里开始。',
        art: 'branch',
        steps: [
          '先读相关代码，确认改动范围和现有约定',
          '互不冲突的改动各派一个可写子 Agent，在各自的工作树里完成',
          '改动较大或影响公共接口时，完成后另派只读子 Agent 审查',
          '审查意见交回原来的子 Agent 修改',
          '子 Agent 做错、漏做或中断时，先处理好，再用一两句话告诉我哪里有问题、你怎么处理的；没有新情况就不用发消息',
        ],
        rules: ['遵守仓库里的 AGENTS.md 和现有代码风格', '修 Bug 先复现再修改', '不改与任务无关的文件'],
        done: ['相关测试和类型检查通过，并写出运行的命令和结果', '新行为有测试覆盖'],
      },
      vulnerability('engineering'),
      {
        id: 'engineering-migration',
        title: '迁移',
        summary: '把代码或基础设施迁到新平台，再下线旧的。',
        art: 'migrate',
        steps: [
          '只读盘点：列出要迁的内容、依赖关系和风险，写成清单',
          '先迁一小块走通全程，确认方法可行后再铺开',
          '按清单分批迁移，每批都能单独回退',
          '新旧结果对比一致后，再单独建任务下线旧的',
        ],
        rules: ['迁移时不同时改功能', '下线旧实现之前必须先得到我的同意'],
        done: ['清单每一项都标明已迁移、保留或放弃', '新旧行为的对比结果已记录', '写清回退方法'],
      },
      {
        id: 'engineering-experiments',
        title: '自动化实验',
        summary: '反复试验性能、算法或模型方案，记录每次结果。',
        art: 'explore',
        version: 2,
        questions: [
          { label: '想优化什么指标，目标是多少？', placeholder: '例如：完整构建时间，从 7 分钟降到 4 分钟以内' },
          { label: '用什么命令或方法测量？', placeholder: '例如：npm run build，清掉缓存后跑 3 次取中位数' },
          { label: '哪些不能变差或不能改？', placeholder: '例如：测试要全部通过，产物内容不变' },
        ],
        skill: {
          name: 'autoresearch',
          steps: '开始前先加载 autoresearch skill 并按它推进；派实验子 Agent 时，在任务说明里写明也要加载。和本应用的规则冲突时（例如 Git 操作和权限）以本应用为准。找不到它就告诉我，再按下面的步骤做。',
        },
        steps: [
          '先和我确认指标、测量方法和预算；测量命令要先在没改过的代码上跑通',
          '重复测量基线，记下结果和波动范围，查清指标主要耗在哪里',
          '按预期收益列出假设，每个假设一个任务，在独立工作树里试验',
          '用同一套方法测量，提升超过波动范围才保留；无效的写明原因',
          '连续几次无效就换方向；达到目标、预算用完或剩下的想法不值得试时停下',
          '最好的方案整理成可以合并的改动，再和基线并排测一次',
        ],
        rules: [
          '一次只改一个变量',
          '同时测量会互相干扰的实验不要并行',
          '不改评分脚本、测试和测量条件来换取好成绩；提升异常大时先查原因',
          '失败的实验也要记录',
        ],
        done: ['实验记录包含假设、改动、数据和结论', '最终结果重复测量过，不只是一次最好成绩', '不能变差的地方也测过'],
      },
      blank('engineering'),
    ],
  },
  {
    id: 'security',
    label: '安全',
    templates: [
      {
        id: 'security-core',
        title: '日常安全',
        summary: '安全评审、加固、排查都可以从这里开始。',
        art: 'scan',
        steps: [
          '说清要保护什么、信任边界在哪里',
          '派只读子 Agent 沿数据流检查相关代码',
          '确认的问题逐条派人加固，再由另一个子 Agent 复查',
        ],
        rules: ['只检查我授权的代码和环境', '不把密钥、口令写进任何文档或消息', '结论要有代码依据'],
        done: ['每个风险都有处理结果或接受理由', '加固后的行为有测试'],
      },
      vulnerability('security'),
      {
        id: 'security-compliance',
        title: '合规准备',
        summary: '对照 SOC 2 这类框架找出差距，整理证据。',
        art: 'check',
        steps: [
          '先和我确认框架、版本和范围，列出适用的控制项',
          '按控制项分组，派只读子 Agent 找现有证据和差距',
          '差距逐项建任务：补代码、补配置或补文档',
          '汇总成控制项和证据的对照表',
        ],
        rules: ['没有找到证据就写“缺失”，不要推测已经做到', '需要人工提供的材料单独列出'],
        done: ['每个控制项都有证据位置或差距说明', '注明这份整理不能代替正式审计'],
      },
      {
        id: 'security-threats',
        title: '威胁研究',
        summary: '分析系统可能怎样被攻击，验证防护是否有效。',
        art: 'explore',
        steps: [
          '画出资产、入口和信任边界',
          '按攻击面派只读子 Agent 分析可能的攻击路径',
          '挑选重要的路径，在本机隔离环境里验证防护',
          '按可能性和影响排序，给出防护建议',
        ],
        rules: ['验证只在本机隔离环境里进行，不接触线上系统', '只写到能证明风险的程度，不制作可直接利用的工具'],
        done: ['威胁模型已写进共享文档', '每条路径都标明已防护、部分防护或未防护'],
      },
      blank('security'),
    ],
  },
  {
    id: 'data',
    label: '数据',
    templates: [
      {
        id: 'data-core',
        title: '日常数据',
        summary: '取数、管道、报表都可以从这里开始。',
        art: 'hub',
        steps: [
          '先确认数据来源、口径和更新频率',
          '取数、转换、输出分别建任务，写明依赖',
          '另派只读子 Agent 抽样核对结果',
        ],
        rules: ['默认只读原始数据，不覆盖、不删除', '不把个人信息写进文档或日志', '口径写在结果旁边'],
        done: ['结果可以重新运行得到', '抽样核对通过，并写明抽了什么'],
      },
      {
        id: 'data-quality',
        title: '数据质量检查',
        summary: '检查管道和表里的失败、过期和异常值，再修复。',
        art: 'check',
        steps: [
          '列出要检查的表和规则：完整、唯一、及时、取值范围',
          '按表或管道派只读子 Agent 检查',
          '异常追到源头再修，不只改结果',
          '把有用的检查写成可以重复运行的脚本',
        ],
        rules: ['修复数据之前先说明影响范围并得到我的同意', '保留修复前的备份或回退方法'],
        done: ['每个异常都有原因和处理结果', '检查脚本能重复运行'],
      },
      {
        id: 'data-migration',
        title: '数据平台迁移',
        summary: '把管道或数仓迁到新平台，并证明数字对得上。',
        art: 'migrate',
        steps: [
          '盘点表、管道、依赖和使用者',
          '先迁一条完整链路，定好核对方法',
          '分批迁移，每批都和旧平台核对行数、汇总和抽样',
          '全部对上后，再单独建任务切换和下线',
        ],
        rules: ['新旧平台并行期间不改口径', '切换和删除旧数据必须先得到我的同意'],
        done: ['每张表都有核对结果', '差异都有解释', '写清切换和回退步骤'],
      },
      {
        id: 'data-analysis',
        title: '数据分析',
        summary: '用你自己的数据做分析、建模型并检验。',
        art: 'explore',
        steps: [
          '先把问题写成可以验证的假设，确认指标口径',
          '检查数据质量，再做分析',
          '不同方法或模型各派一个子 Agent，用同一份验证数据比较',
          '汇总结论、局限和建议',
        ],
        rules: ['不要把相关说成因果', '验证数据不能参与训练或调参'],
        done: ['分析可以重新运行', '结论写明样本、方法和局限'],
      },
      blank('data'),
    ],
  },
  {
    id: 'product',
    label: '产品',
    templates: [
      {
        id: 'product-core',
        title: '日常产品',
        summary: '需求、方案、改进都可以从这里开始。',
        art: 'overlap',
        steps: [
          '先说清用户、场景和要解决的问题',
          '派只读子 Agent 了解现状，再写方案',
          '方案经我确认后，拆成可以独立交付的任务',
        ],
        rules: ['方案写清不做什么', '没有数据支持的判断要标明是假设'],
        done: ['方案有明确的验收标准', '交付结果逐条对照过验收标准'],
      },
      {
        id: 'product-quality',
        title: '产品质量',
        summary: '在用户之前找到走不通的流程和退步的功能。',
        art: 'check',
        steps: [
          '列出关键流程和预期结果',
          '每条流程派一个子 Agent 走查，记录步骤和现象',
          '能复现的问题逐条派人修复',
          '修复后把原流程重新走一遍',
        ],
        rules: ['问题写清复现步骤、预期和实际结果', '没有实际运行过的，要注明只看了代码'],
        done: ['关键流程都有走查结果', '修复的问题有防止再次出现的测试'],
      },
      {
        id: 'product-launch',
        title: '功能发布',
        summary: '把一个功能从需求做到发布，再收尾。',
        art: 'launch',
        steps: [
          '写需求和验收标准，给我确认',
          '拆成实现、测试、文档和发布说明，写明依赖',
          '全部完成后按验收标准整体检查一遍',
          '列出发布步骤、回退方法和发布后要看的指标',
        ],
        rules: ['需求确认之前不写代码', '对外发布由我来做，不要自行发布'],
        done: ['验收标准逐条有证据', '发布说明和文档已更新'],
        initialWidgets: [LAUNCH_CHECKLIST],
      },
      {
        id: 'product-research',
        title: '产品研究',
        summary: '用使用数据、实验和访谈回答产品问题。',
        art: 'explore',
        steps: [
          '把问题拆开，确认手头有哪些资料',
          '不同来源各派一个只读子 Agent 分析',
          '对照不同来源，找出一致和矛盾的地方',
          '给出结论、把握程度和建议的下一步',
        ],
        rules: ['引用用户原话时去掉个人信息', '样本小的时候要写明'],
        done: ['报告已写进共享文档', '每条结论都标明来源'],
      },
      blank('product'),
    ],
  },
  {
    id: 'design',
    label: '设计',
    templates: [
      {
        id: 'design-core',
        title: '日常设计',
        summary: '界面、交互、组件都可以从这里开始。',
        art: 'pen',
        steps: [
          '先看现有界面和设计规范，说清要解决的问题',
          '方向不确定时，派人各做一个不同方案，给我挑选',
          '选定后实现，并检查各种状态：空、加载、出错、内容很长',
        ],
        rules: ['使用项目已有的颜色、字号和组件', '成果附上截图，浅色和深色都要有'],
        done: ['实际界面运行检查过', '截图已放进共享文档'],
      },
      {
        id: 'design-accessibility',
        title: '体验与无障碍',
        summary: '找出界面退步和无障碍问题，然后修好。',
        art: 'check',
        steps: [
          '按页面分工，派只读子 Agent 检查键盘操作、焦点、对比度和读屏名称',
          '按对使用者的影响排序',
          '逐条修复，优先改公共组件',
          '用同样的方法重新检查',
        ],
        rules: ['写清问题出现的页面和元素', '自动检查通过不等于没问题，关键流程要实际操作'],
        done: ['主要流程能只用键盘完成', '每个问题都有修复或保留的理由'],
      },
      {
        id: 'design-redesign',
        title: '改版',
        summary: '把一个界面换到新的设计规范，再交付。',
        art: 'migrate',
        steps: [
          '盘点页面、组件和状态，截下改版前的样子',
          '先改一个有代表性的页面，给我确认方向',
          '按页面分批改，公共组件由同一个子 Agent 负责',
          '前后对比，检查有没有丢失功能',
        ],
        rules: ['只改界面，不改行为', '不新增规范之外的颜色和圆角'],
        done: ['每个页面都有改版前后的截图', '原有功能逐项核对过'],
      },
      {
        id: 'design-research',
        title: '设计研究',
        summary: '把访谈、可用性测试和数据整理成发现。',
        art: 'explore',
        steps: [
          '确认研究问题和已有资料',
          '按资料来源派只读子 Agent 提取观察',
          '归类成主题，每个主题附上原始依据',
          '把发现转成设计机会，按价值排序',
        ],
        rules: ['观察和解读分开写', '去掉参与者的个人信息'],
        done: ['每个发现都有至少一条原始依据', '报告已写进共享文档'],
      },
      blank('design'),
    ],
  },
];

export const DEFAULT_CATEGORY_ID: WorkstreamCategoryId = 'engineering';

export function workstreamCategory(id: string | null | undefined): WorkstreamCategory {
  return WORKSTREAM_CATEGORIES.find((item) => item.id === id)
    ?? WORKSTREAM_CATEGORIES.find((item) => item.id === DEFAULT_CATEGORY_ID)!;
}

const bullets = (items: readonly string[]) => items.map((item) => `- ${item}`);

/** An answer on one line, so it can never add a heading or a list to the playbook. */
const oneLine = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

export interface WorkstreamTemplateSetup {
  /** In the order of the template's questions. */
  answers?: readonly string[];
  useSkill?: boolean;
}

export function answersBytes(answers: readonly string[]): number {
  return new TextEncoder().encode(answers.map(oneLine).join('')).length;
}

/** What the Workstream is for, when the person said so before the start. */
export function workstreamGoal(template: WorkstreamTemplate, answers: readonly string[] = []): string {
  return template.questions?.length ? oneLine(answers[0]) : '';
}

function requirements(template: WorkstreamTemplate, answers: readonly string[]): string[] {
  const questions = template.questions ?? [];
  if (!questions.length) return [];
  const given = questions.flatMap((question, index) => (oneLine(answers[index]) ? [`${question.label}${oneLine(answers[index])}`] : []));
  const open = questions.filter((_, index) => !oneLine(answers[index])).map((question) => question.label);
  return ['## 这次的要求', ...bullets(given), ...(open.length ? [`- 我还没说明，协调者开工前先问我：${open.join('')}`] : []), ''];
}

/** The shared document a template starts with, or null for a blank one. */
export function workstreamPlaybook(template: WorkstreamTemplate, { answers = [], useSkill = false }: WorkstreamTemplateSetup = {}): string | null {
  if (!template.steps.length) return null;
  return [
    `# ${template.title}：工作方式`,
    '',
    '这个 Workstream 按下面的方式分工。我在对话里另有要求时，以对话为准。',
    '',
    ...requirements(template, answers),
    '## 协调者怎么分工',
    ...(useSkill && template.skill ? [template.skill.steps, ''] : []),
    ...template.steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    '任务很小、用不上完整流程时，可以跳过不需要的步骤，但要告诉我。',
    '',
    '## 所有 Agent 都要遵守',
    ...bullets(template.rules),
    '',
    '## 怎样算完成',
    ...bullets(template.done),
    '',
  ].join('\n');
}

/** The name a new Workstream starts with; the blank template is named after its project. */
export function defaultWorkstreamName(template: WorkstreamTemplate, project: string | null): string {
  return template.steps.length ? template.title : project ?? template.title;
}

export const TEMPLATE_CATEGORY_KEY = 'aha.workstream.templateCategory';

export function readTemplateCategory(storage: Pick<Storage, 'getItem'>): WorkstreamCategoryId {
  try {
    return workstreamCategory(storage.getItem(TEMPLATE_CATEGORY_KEY)).id;
  } catch {
    return DEFAULT_CATEGORY_ID;
  }
}

export function writeTemplateCategory(storage: Pick<Storage, 'setItem'>, id: WorkstreamCategoryId): void {
  try {
    storage.setItem(TEMPLATE_CATEGORY_KEY, id);
  } catch {
    // Storage can be unavailable; the dialog then opens on the default role next time.
  }
}
