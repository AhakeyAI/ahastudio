// Official install and update guidance, checked against each vendor's documentation in December 2026.
// AhaStudio only shows, copies or opens these; it never runs an installer or changes PATH.
import type { LocalCliId } from './catalog.js';

export type GuidePlatform = 'win32' | 'darwin' | 'linux';

export interface GuideCommand {
  command: string;
  /** `script` downloads and runs the vendor's installer; `package` uses a package manager. */
  kind: 'package' | 'script' | 'self';
  label: string;
}

export interface CliGuide {
  docsUrl: string;
  installUrl: string;
  updateUrl: string | null;
  install: Readonly<Record<GuidePlatform, readonly GuideCommand[]>>;
  update: readonly GuideCommand[];
  note: string | null;
}

const npm = (pkg: string): GuideCommand => ({ command: `npm install -g ${pkg}`, kind: 'package', label: 'npm（需要 Node.js）' });
const script = (command: string, label = '官方安装脚本'): GuideCommand => ({ command, kind: 'script', label });
const self = (command: string, label = 'CLI 自带更新'): GuideCommand => ({ command, kind: 'self', label });
const pkg = (command: string, label: string): GuideCommand => ({ command, kind: 'package', label });

export const CLI_GUIDES: Readonly<Record<LocalCliId, CliGuide>> = {
  codex: {
    docsUrl: 'https://developers.openai.com/codex/cli',
    installUrl: 'https://github.com/openai/codex#installing-and-running-codex-cli',
    updateUrl: 'https://developers.openai.com/codex/cli',
    install: {
      win32: [npm('@openai/codex'), script('powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"', '官方安装脚本（PowerShell）')],
      darwin: [npm('@openai/codex'), pkg('brew install --cask codex', 'Homebrew'), script('curl -fsSL https://chatgpt.com/codex/install.sh | sh')],
      linux: [npm('@openai/codex'), script('curl -fsSL https://chatgpt.com/codex/install.sh | sh')],
    },
    update: [pkg('npm install -g @openai/codex@latest', 'npm 安装的版本')],
    note: '官方说明：脚本安装的版本重新运行同一安装命令即可更新。',
  },
  claude: {
    docsUrl: 'https://code.claude.com/docs/en/overview',
    installUrl: 'https://code.claude.com/docs/en/setup',
    updateUrl: 'https://code.claude.com/docs/en/setup',
    install: {
      win32: [script('irm https://claude.ai/install.ps1 | iex', '官方安装脚本（PowerShell）'), pkg('winget install Anthropic.ClaudeCode', 'WinGet')],
      darwin: [script('curl -fsSL https://claude.ai/install.sh | bash'), pkg('brew install --cask claude-code', 'Homebrew')],
      linux: [script('curl -fsSL https://claude.ai/install.sh | bash')],
    },
    update: [self('claude update'), pkg('brew upgrade claude-code', 'Homebrew 安装的版本'), pkg('winget upgrade Anthropic.ClaudeCode', 'WinGet 安装的版本')],
    note: '官方安装方式会在后台自动更新；Homebrew 和 WinGet 安装需要手动更新。Windows 建议安装 Git for Windows。',
  },
  opencode: {
    docsUrl: 'https://opencode.ai/docs/',
    installUrl: 'https://opencode.ai/docs/',
    updateUrl: 'https://opencode.ai/docs/cli/commands/',
    install: {
      win32: [npm('@opencode/cli')],
      darwin: [script('curl -fsSL https://opencode.ai/v2/install | bash'), pkg('brew install anomalyco/tap/opencode-v2', 'Homebrew'), npm('@opencode/cli')],
      linux: [script('curl -fsSL https://opencode.ai/v2/install | bash'), npm('@opencode/cli')],
    },
    update: [self('opencode upgrade')],
    note: 'OpenCode 2 的 npm 包名是 @opencode/cli；旧的安装命令会装上 OpenCode 1。',
  },
  pi: {
    docsUrl: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/README.md',
    installUrl: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/quickstart.md',
    updateUrl: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/quickstart.md',
    install: {
      win32: [script('powershell -c "irm https://pi.dev/install.ps1 | iex"', '官方安装脚本（PowerShell）'), npm('--ignore-scripts @earendil-works/pi-coding-agent')],
      darwin: [script('curl -fsSL https://pi.dev/install.sh | sh'), npm('--ignore-scripts @earendil-works/pi-coding-agent')],
      linux: [script('curl -fsSL https://pi.dev/install.sh | sh'), npm('--ignore-scripts @earendil-works/pi-coding-agent')],
    },
    update: [self('pi update')],
    note: '官方安装脚本会固定依赖版本，必要时安装 Node.js；登录在 Pi 内输入 /login。',
  },
  antigravity: {
    docsUrl: 'https://antigravity.google/docs/cli/reference/',
    installUrl: 'https://antigravity.google/docs/install/?tab=cli',
    updateUrl: 'https://antigravity.google/docs/cli/reference/',
    install: {
      win32: [script('irm https://antigravity.google/cli/install.ps1 | iex', '官方安装脚本（PowerShell）')],
      darwin: [script('curl -fsSL https://antigravity.google/cli/install.sh | bash')],
      linux: [script('curl -fsSL https://antigravity.google/cli/install.sh | bash')],
    },
    update: [self('agy update')],
    note: null,
  },
  grok: {
    docsUrl: 'https://docs.grok.com/build/overview',
    installUrl: 'https://docs.grok.com/build/overview#install',
    updateUrl: 'https://docs.grok.com/build/overview#update',
    install: {
      win32: [script('irm https://x.ai/cli/unified/install.ps1 | iex', '官方安装脚本（PowerShell）')],
      darwin: [script('curl -fsSL https://x.ai/cli/unified/install.sh | bash')],
      linux: [script('curl -fsSL https://x.ai/cli/unified/install.sh | bash')],
    },
    update: [self('grok update')],
    note: null,
  },
  gemini: {
    docsUrl: 'https://geminicli.com/docs/',
    installUrl: 'https://geminicli.com/docs/get-started/installation/',
    updateUrl: 'https://geminicli.com/docs/cli/cli-reference/',
    install: {
      win32: [npm('@google/gemini-cli')],
      darwin: [npm('@google/gemini-cli'), pkg('brew install gemini-cli', 'Homebrew')],
      linux: [npm('@google/gemini-cli'), pkg('brew install gemini-cli', 'Homebrew')],
    },
    update: [pkg('npm install -g @google/gemini-cli@latest', 'npm 安装的版本')],
    note: '自 2026 年 6 月起，Google 个人免费和 AI Pro/Ultra 用户转到 Antigravity CLI；Gemini CLI 需要 API Key、Vertex AI 或企业账号。',
  },
  kimi: {
    docsUrl: 'https://www.kimi.com/code/docs/en/',
    installUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started',
    updateUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html',
    install: {
      win32: [script('irm https://code.kimi.ai/kimi-code/install.ps1 | iex', '官方安装脚本（PowerShell）'), npm('@moonshot-ai/kimi-code')],
      darwin: [script('curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash'), npm('@moonshot-ai/kimi-code')],
      linux: [script('curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash'), npm('@moonshot-ai/kimi-code')],
    },
    update: [self('kimi upgrade')],
    note: 'Windows 上需要 Git for Windows。旧版 Python kimi-cli 已停止维护。',
  },
  qwen: {
    docsUrl: 'https://qwenlm.github.io/qwen-code-docs/en/users/overview/',
    installUrl: 'https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/',
    updateUrl: null,
    install: {
      win32: [npm('@qwen-code/qwen-code@latest'), script('irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex', '官方安装脚本（PowerShell）')],
      darwin: [npm('@qwen-code/qwen-code@latest'), pkg('brew install qwen-code', 'Homebrew'), script('curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash')],
      linux: [npm('@qwen-code/qwen-code@latest'), script('curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash')],
    },
    update: [],
    note: 'npm 安装需要 Node.js 22 或更新版本。官方文档没有单独的更新命令。',
  },
  dsh: {
    docsUrl: 'https://github.com/deepseek-ai/deepseek-harness',
    installUrl: 'https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/cli',
    updateUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    install: { win32: [npm('@deepseek-ai/dsh')], darwin: [npm('@deepseek-ai/dsh')], linux: [npm('@deepseek-ai/dsh')] },
    update: [npm('@deepseek-ai/dsh@latest')],
    note: 'dsh 是配置宿主。dsh-tui / dst 另需兼容的 dsh，宿主的更新命令不会更新第三方终端界面。',
  },
  zcode: {
    docsUrl: 'https://zcode.z.ai/en/docs/', installUrl: 'https://zcode.z.ai/en/docs/install',
    updateUrl: 'https://zcode.z.ai/en/docs/install',
    install: { win32: [], darwin: [], linux: [] }, update: [],
    note: '请从官方安装或更新 ZCode，并启用 zcode 命令。桌面应用版本与 CLI 版本不同。',
  },
  qoder: {
    docsUrl: 'https://docs.qoder.com/cli/quickstart',
    installUrl: 'https://docs.qoder.com/cli/installation',
    updateUrl: 'https://docs.qoder.com/cli/installation#upgrade',
    install: {
      win32: [script('irm https://qoder.com/install.ps1 | iex', '官方安装脚本（PowerShell）'), npm('@qoder-ai/qodercli')],
      darwin: [script('curl -fsSL https://qoder.com/install | bash'), npm('@qoder-ai/qodercli')],
      linux: [script('curl -fsSL https://qoder.com/install | bash'), npm('@qoder-ai/qodercli')],
    },
    update: [pkg('npm install -g @qoder-ai/qodercli@latest', 'npm 安装的版本')],
    note: '支持 qoder 和 qodercli，不与 qoderclicn 混用。安装后请点「重新检测」。',
  },
};

export function guidePlatform(platform: NodeJS.Platform = process.platform): GuidePlatform {
  return platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux';
}

export type GuideLink = 'docs' | 'install' | 'update';

export function guideUrl(id: LocalCliId, link: GuideLink): string | null {
  const guide = CLI_GUIDES[id];
  return link === 'docs' ? guide.docsUrl : link === 'install' ? guide.installUrl : guide.updateUrl;
}

/** Runtimes: where to get them; AhaStudio offers no command for these. */
export const RUNTIME_GUIDES = {
  git: { url: 'https://git-scm.com/downloads', label: 'Git 官方下载' },
  node: { url: 'https://nodejs.org/en/download', label: 'Node.js 官方下载' },
} as const;
