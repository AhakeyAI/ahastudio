const { contextBridge, ipcRenderer, webUtils } = require('electron');

// One host subscription per handle even when the split pane and side panel show
// the same member. Invoke before requesting the snapshot to close the read/subscribe race.
const timelineViews = new Map();
function watchTimeline(id) {
  const count = timelineViews.get(id) ?? 0;
  timelineViews.set(id, count + 1);
  const update = visible => ipcRenderer.invoke('agent-sessions:watch-timeline', { id, visible }).catch(() => {});
  if (!count) update(true);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = timelineViews.get(id) - 1;
    if (remaining) timelineViews.set(id, remaining);
    else {
      timelineViews.delete(id);
      update(false);
    }
  };
}

const ptyViews = new Map();
function watchPty(ptyId) {
  const count = ptyViews.get(ptyId) ?? 0;
  ptyViews.set(ptyId, count + 1);
  const update = visible => ipcRenderer.invoke('shell-pty:watch', { ptyId, visible }).catch(() => {});
  if (!count) update(true);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = ptyViews.get(ptyId) - 1;
    if (remaining) ptyViews.set(ptyId, remaining);
    else {
      ptyViews.delete(ptyId);
      update(false);
    }
  };
}

const api = {
  pickCwd: () => ipcRenderer.invoke('dialog:pick-cwd'),
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:pick-folder', { defaultPath }),
  listDir: (path, showHidden) => ipcRenderer.invoke('dialog:list-dir', { path, showHidden }),
  confirmCwd: (path) => ipcRenderer.invoke('dialog:confirm-cwd', { path }),
  addDroppedFolder: (path) => ipcRenderer.invoke('dialog:add-dropped-folder', { path }),
  // File objects from an OS drag-and-drop carry no path in the renderer; only webUtils can read it.
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },

  windowControls: {
    platform: process.platform,
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
    setCanvasColors: (colors) => ipcRenderer.invoke('window:set-canvas-colors', colors),
    onMaximizedChange: (cb) => {
      const listener = (_, maximized) => cb(Boolean(maximized));
      ipcRenderer.on('window:maximized-changed', listener);
      return () => ipcRenderer.removeListener('window:maximized-changed', listener);
    },
  },

  getVoiceConfig: () => ipcRenderer.invoke('settings:get-voice-config'),
  setVoiceLockEnabled: (on) => ipcRenderer.invoke('settings:set-voice-lock-enabled', on),
  setVoicePrint: (vp) => ipcRenderer.invoke('settings:set-voice-print', vp),
  onVoiceConfigChanged: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('voiceconfig:changed', listener);
    return () => ipcRenderer.removeListener('voiceconfig:changed', listener);
  },

  voiceLockEnrollStart: () => ipcRenderer.invoke('voicelock:enroll-start'),
  voiceLockEnrollCancel: () => ipcRenderer.invoke('voicelock:enroll-cancel'),
  onVoiceLockEnrollCmd: (cb) => {
    const listener = (_, cmd) => cb(cmd);
    ipcRenderer.on('voicelock:enroll-cmd', listener);
    return () => ipcRenderer.removeListener('voicelock:enroll-cmd', listener);
  },
  sendVoiceLockEnrollState: (state) => ipcRenderer.send('voicelock:enroll-state', state),
  onVoiceLockEnrollState: (cb) => {
    const listener = (_, state) => cb(state);
    ipcRenderer.on('voicelock:enroll-state', listener);
    return () => ipcRenderer.removeListener('voicelock:enroll-state', listener);
  },

  voiceInput: {
    get: () => ipcRenderer.invoke('settings:get-voice-input'),
    set: (patch) => ipcRenderer.invoke('settings:set-voice-input', patch),
    onChanged: (cb) => {
      const listener = () => cb();
      ipcRenderer.on('settings:voice-input-changed', listener);
      return () => ipcRenderer.removeListener('settings:voice-input-changed', listener);
    },
  },

  uiPreferences: {
    get: () => ipcRenderer.invoke('settings:get-ui-preferences'),
    set: (patch) => ipcRenderer.invoke('settings:set-ui-preferences', patch),
    onChanged: (cb) => {
      const listener = () => cb();
      ipcRenderer.on('settings:ui-preferences-changed', listener);
      return () => ipcRenderer.removeListener('settings:ui-preferences-changed', listener);
    },
  },

  cliInventory: {
    list: () => ipcRenderer.invoke('settings:list-cli-inventory'),
  },

  localTools: {
    list: () => ipcRenderer.invoke('local-tools:list', {}),
    refresh: (ids) => ipcRenderer.invoke('local-tools:refresh', ids ? { ids } : {}),
    choose: (id) => ipcRenderer.invoke('local-tools:choose', { id }),
    reset: (id) => ipcRenderer.invoke('local-tools:reset', { id }),
    onChanged: (cb) => {
      const listener = (_, tools) => cb(tools);
      ipcRenderer.on('local-tools:changed', listener);
      return () => ipcRenderer.removeListener('local-tools:changed', listener);
    },
    meta: () => ipcRenderer.invoke('local-tools:meta', {}),
    checks: (opts) => ipcRenderer.invoke('local-tools:checks', {
      ...(opts && opts.ids ? { ids: opts.ids } : {}),
      ...(opts && opts.kinds ? { kinds: opts.kinds } : {}),
      ...(opts && opts.force ? { force: true } : {}),
      ...(opts && opts.manual ? { manual: true } : {}),
    }),
    environment: (opts) => ipcRenderer.invoke('local-tools:environment', opts && opts.refresh ? { refresh: true } : {}),
    updates: () => ipcRenderer.invoke('local-tools:updates', {}),
    checkUpdates: (opts) => ipcRenderer.invoke('local-tools:check-updates', {
      ...(opts && opts.ids ? { ids: opts.ids } : {}),
      ...(opts && opts.force ? { force: true } : {}),
    }),
    openTerminal: (opts) => ipcRenderer.invoke('local-tools:open-terminal', {
      id: opts.id, action: opts.action, ...(opts.confirmed ? { confirmed: true } : {}),
    }),
    openGuide: (opts) => ipcRenderer.invoke('local-tools:open-guide', { id: opts.id, link: opts.link }),
    copy: (opts) => ipcRenderer.invoke('local-tools:copy', opts.what === 'path'
      ? { id: opts.id, what: 'path' }
      : { id: opts.id, what: opts.what, index: opts.index }),
    codexAccount: () => ipcRenderer.invoke('local-tools:codex-account', {}),
    onChecksChanged: (cb) => {
      const listener = (_, payload) => cb(payload);
      ipcRenderer.on('local-tools:checks-changed', listener);
      return () => ipcRenderer.removeListener('local-tools:checks-changed', listener);
    },
    onTerminal: (cb) => {
      const listener = (_, payload) => cb(payload);
      ipcRenderer.on('local-tools:terminal', listener);
      return () => ipcRenderer.removeListener('local-tools:terminal', listener);
    },
  },

  onboarding: {
    get: () => ipcRenderer.invoke('onboarding:get', {}),
    report: (outcome) => ipcRenderer.invoke('onboarding:report', { outcome }),
    onChanged: (cb) => {
      const listener = (_event, snapshot) => cb(snapshot);
      ipcRenderer.on('onboarding:changed', listener);
      return () => ipcRenderer.removeListener('onboarding:changed', listener);
    },
  },

  orchestrationSettings: {
    get: () => ipcRenderer.invoke('settings:get-orchestration'),
    set: (patch) => ipcRenderer.invoke('settings:set-orchestration', patch),
    taskKindUsage: (kind) => ipcRenderer.invoke('settings:task-kind-usage', kind),
    listSkills: (opts) => ipcRenderer.invoke('settings:list-skills', opts),
    pickSkillDir: (opts) => ipcRenderer.invoke('settings:pick-skill-dir', opts),
    onChanged: (cb) => {
      const listener = () => cb();
      ipcRenderer.on('settings:orchestration-changed', listener);
      return () => ipcRenderer.removeListener('settings:orchestration-changed', listener);
    },
  },

  agentPermissions: {
    get: () => ipcRenderer.invoke('settings:get-agent-permissions'),
    set: (settings) => ipcRenderer.invoke('settings:set-agent-permissions', settings),
    onChanged: (cb) => {
      const listener = (_event, settings) => cb(settings);
      ipcRenderer.on('settings:agent-permissions-changed', listener);
      return () => ipcRenderer.removeListener('settings:agent-permissions-changed', listener);
    },
  },

  cliEnv: {
    get: () => ipcRenderer.invoke('settings:get-cli-env'),
    set: (settings) => ipcRenderer.invoke('settings:set-cli-env', settings),
    onChanged: (cb) => {
      const listener = (_event, settings) => cb(settings);
      ipcRenderer.on('settings:cli-env-changed', listener);
      return () => ipcRenderer.removeListener('settings:cli-env-changed', listener);
    },
  },

  asrAvailable: () => ipcRenderer.invoke('asr:available'),
  startAsrStream: (lang, includePreRoll) =>
    ipcRenderer.invoke('asr:stream-start', { lang, includePreRoll }),
  sendAsrStreamFrame: (frameBuffer, isPreRoll) =>
    ipcRenderer.send('asr:stream-frame', frameBuffer, isPreRoll),
  finishAsrStream: (sessionId) => ipcRenderer.invoke('asr:stream-finish', sessionId),
  cancelAsrStream: (sessionId) => ipcRenderer.invoke('asr:stream-cancel', sessionId),
  polishAsrText: (text) => ipcRenderer.invoke('asr:polish-text', text),

  requestMicPermission: () => ipcRenderer.invoke('mic:request-permission'),

  settingsWindow: {
    open: (focus) => ipcRenderer.invoke('settings:open-window', { focus }),
    close: () => ipcRenderer.invoke('settings:close-window'),
    onFocusSection: (cb) => {
      const listener = (_, payload) => cb(payload.section);
      ipcRenderer.on('settings:focus-section', listener);
      return () => ipcRenderer.removeListener('settings:focus-section', listener);
    },
  },

  appVersion: () => ipcRenderer.invoke('app:version'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  diagnostics: {
    reportRendererError: (report) => ipcRenderer.invoke('diagnostics:report-renderer-error', report),
    exportBundle: () => ipcRenderer.invoke('diagnostics:export-bundle'),
    openLogsDir: () => ipcRenderer.invoke('diagnostics:open-logs-dir'),
    persistenceState: () => ipcRenderer.invoke('diagnostics:persistence-state'),
    onPersistenceFatal: (cb) => {
      const listener = (_event, state) => cb(state);
      ipcRenderer.on('diagnostics:persistence-fatal', listener);
      return () => ipcRenderer.removeListener('diagnostics:persistence-fatal', listener);
    },
  },
  appUpdate: {
    getState: () => ipcRenderer.invoke('app-update:get-state'),
    check: () => ipcRenderer.invoke('app-update:check'),
    download: () => ipcRenderer.invoke('app-update:download'),
    cancelDownload: () => ipcRenderer.invoke('app-update:cancel-download'),
    install: (opts) => ipcRenderer.invoke('app-update:install', opts ? { force: Boolean(opts.force) } : {}),
    scheduleInstallWhenIdle: () => ipcRenderer.invoke('app-update:schedule-install-when-idle'),
    cancelDeferredInstall: () => ipcRenderer.invoke('app-update:cancel-deferred-install'),
    dismissRecovery: () => ipcRenderer.invoke('app-update:dismiss-recovery'),
    setSettings: (patch) => ipcRenderer.invoke('app-update:set-settings', patch),
    onChanged: (cb) => {
      const listener = (_event, snapshot) => cb(snapshot);
      ipcRenderer.on('app-update:changed', listener);
      return () => ipcRenderer.removeListener('app-update:changed', listener);
    },
  },
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboardText: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  relaunchApp: () => ipcRenderer.invoke('app:relaunch'),
  setThemeSource: (source) => ipcRenderer.invoke('theme:set-source', source),

  onDisplayChanged: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('display:changed', listener);
    return () => ipcRenderer.removeListener('display:changed', listener);
  },

  shellPty: {
    onCompanionPaneSpawned: (cb) => {
      const listener = (_, payload) => cb(payload);
      ipcRenderer.on('terminal:companion-pane-spawned', listener);
      return () => ipcRenderer.removeListener('terminal:companion-pane-spawned', listener);
    },
    listClis: () => ipcRenderer.invoke('shell-pty:list-clis'),
    listShells: () => ipcRenderer.invoke('shell-pty:list-shells'),
    create: (opts) => ipcRenderer.invoke('shell-pty:create', opts),
    input: (ptyId, data) => ipcRenderer.invoke('shell-pty:input', { ptyId, data }),
    resize: (ptyId, rows, cols) => ipcRenderer.invoke('shell-pty:resize', { ptyId, rows, cols }),
    kill: (ptyId) => ipcRenderer.invoke('shell-pty:kill', { ptyId }),
    watch: watchPty,
    openLink: (opts) => ipcRenderer.invoke('shell-pty:open-link', opts),
    checkPaths: (opts) => ipcRenderer.invoke('shell-pty:check-paths', opts),
    onData: (cb) => {
      const listener = (_, e) => cb(e);
      ipcRenderer.on('shell-pty:data', listener);
      return () => ipcRenderer.removeListener('shell-pty:data', listener);
    },
    onRestore: (cb) => {
      const listener = (_, e) => cb(e);
      ipcRenderer.on('shell-pty:restore', listener);
      return () => ipcRenderer.removeListener('shell-pty:restore', listener);
    },
    onExit: (cb) => {
      const listener = (_, e) => cb(e);
      ipcRenderer.on('shell-pty:exit', listener);
      return () => ipcRenderer.removeListener('shell-pty:exit', listener);
    },
  },

  profileSearch: {
    query: (text) => ipcRenderer.invoke('profile-search:query', text),
    cancel: () => ipcRenderer.invoke('profile-search:cancel'),
    usage: () => ipcRenderer.invoke('profile-search:usage'),
    maintain: (action) => ipcRenderer.invoke('profile-search:maintain', action),
  },

  forge: {
    hostStatus: (opts) => ipcRenderer.invoke('forge:host-status', opts),
    saveToken: (opts) => ipcRenderer.invoke('forge:save-token', opts),
    deleteToken: (opts) => ipcRenderer.invoke('forge:delete-token', opts),
    branchStatus: (opts) => ipcRenderer.invoke('forge:branch-status', opts),
    pullRequests: (query) => ipcRenderer.invoke('forge:pull-requests', query),
    pullRequest: (ref) => ipcRenderer.invoke('forge:pull-request', ref),
    pullRequestFiles: (ref) => ipcRenderer.invoke('forge:pull-request-files', ref),
    links: (opts) => ipcRenderer.invoke('forge:links', opts),
    link: (opts) => ipcRenderer.invoke('forge:link', opts),
    unlink: (opts) => ipcRenderer.invoke('forge:unlink', opts),
    places: (opts) => ipcRenderer.invoke('forge:places', opts),
    fixPrompt: (request) => ipcRenderer.invoke('forge:fix-prompt', request),
    pushState: (opts) => ipcRenderer.invoke('forge:push-state', opts),
    pushFixes: (opts) => ipcRenderer.invoke('forge:push-fixes', opts),
    openCheckout: (opts) => ipcRenderer.invoke('forge:open-checkout', opts),
    repositories: (opts) => ipcRenderer.invoke('forge:repositories', opts),
    issues: (query) => ipcRenderer.invoke('forge:issues', query),
    issue: (ref) => ipcRenderer.invoke('forge:issue', ref),
    issuePrompt: (request) => ipcRenderer.invoke('forge:issue-prompt', request),
    openIssueCheckout: (opts) => ipcRenderer.invoke('forge:open-issue-checkout', opts),
    takeIssue: (opts) => ipcRenderer.invoke('forge:take-issue', opts),
    issueOwners: (ref) => ipcRenderer.invoke('forge:issue-owners', ref),
    importIssues: (opts) => ipcRenderer.invoke('forge:import-issues', opts),
    onLinksChanged: (cb) => {
      const listener = (_event, links) => cb(links);
      ipcRenderer.on('forge:links-changed', listener);
      return () => ipcRenderer.removeListener('forge:links-changed', listener);
    },
    onCredentialsChanged: (cb) => {
      const listener = () => cb();
      ipcRenderer.on('forge:credentials-changed', listener);
      return () => ipcRenderer.removeListener('forge:credentials-changed', listener);
    },
  },
  profileBackup: {
    create: () => ipcRenderer.invoke('profile-backup:create'),
    list: () => ipcRenderer.invoke('profile-backup:list'),
    restore: (id) => ipcRenderer.invoke('profile-backup:restore', id),
    reviews: () => ipcRenderer.invoke('delivery:reviews'),
    resolveReview: (id, note) => ipcRenderer.invoke('delivery:resolve-review', id, note),
  },

  workspaceState: {
    get: () => ipcRenderer.invoke('workspace-state:get'),
    set: (state) => ipcRenderer.invoke('workspace-state:set', state),
  },

  git: {
    onChanged: (cb) => {
      const listener = (_, change) => cb(change);
      ipcRenderer.on('git:changed', listener);
      return () => ipcRenderer.removeListener('git:changed', listener);
    },
    capabilities: (opts) => ipcRenderer.invoke('git:capabilities', opts),
    targets: (opts) => ipcRenderer.invoke('git:targets', opts),
    sync: (opts) => ipcRenderer.invoke('git:sync', opts),
    deleteBranch: (opts) => ipcRenderer.invoke('git:delete-branch', opts),
    commitMessage: (opts) => ipcRenderer.invoke('git:commit-message', opts),
    cancel: (opts) => ipcRenderer.invoke('git:cancel', opts),
    inspect: (opts) => ipcRenderer.invoke('git:inspect', opts),
    status: (opts) => ipcRenderer.invoke('git:status', opts),
    diff: (opts) => ipcRenderer.invoke('git:diff', opts),
    stage: (opts) => ipcRenderer.invoke('git:stage', opts),
    unstage: (opts) => ipcRenderer.invoke('git:unstage', opts),
    discard: (opts) => ipcRenderer.invoke('git:discard', opts),
    commit: (opts) => ipcRenderer.invoke('git:commit', opts),
    branches: (opts) => ipcRenderer.invoke('git:branches', opts),
    checkout: (opts) => ipcRenderer.invoke('git:checkout', opts),
    listWorktrees: (opts) => ipcRenderer.invoke('git:worktree-list', opts),
    compare: (opts) => ipcRenderer.invoke('git:compare', opts),
    rangeDiff: (opts) => ipcRenderer.invoke('git:range-diff', opts),
    worktreeSetup: (opts) => ipcRenderer.invoke('git:worktree-setup', opts),
    addWorktree: (opts) => ipcRenderer.invoke('git:worktree-add', opts),
    removeWorktree: (opts) => ipcRenderer.invoke('git:worktree-remove', opts),
  },

  workspaceFs: {
    listTree: (opts) => ipcRenderer.invoke('workspace-fs:list-tree', opts),
    readFile: (opts) => ipcRenderer.invoke('workspace-fs:read-file', opts),
  },

  agentHooks: {
    status: () => ipcRenderer.invoke('agent-hooks:status'),
    install: (opts) => ipcRenderer.invoke('agent-hooks:install', opts),
    uninstall: (opts) => ipcRenderer.invoke('agent-hooks:uninstall', opts),
  },

  agent: {
    listStatuses: () => ipcRenderer.invoke('agent:list-statuses'),
    getStatus: (opts) => ipcRenderer.invoke('agent:get-status', opts),
    acknowledge: (opts) => ipcRenderer.invoke('agent:acknowledge', opts),
    reportHook: (opts) => ipcRenderer.invoke('agent:report-hook', opts),
    sendPrompt: (opts) => ipcRenderer.invoke('agent:send-prompt', opts),
    readTail: (opts) => ipcRenderer.invoke('agent:read-tail', opts),
    onStatusChanged: (cb) => {
      const listener = (_, status) => cb(status);
      ipcRenderer.on('agent:status-changed', listener);
      return () => ipcRenderer.removeListener('agent:status-changed', listener);
    },
    onFocusPane: (cb) => {
      const listener = (_, payload) => cb(payload);
      ipcRenderer.on('agent:focus-pane', listener);
      return () => ipcRenderer.removeListener('agent:focus-pane', listener);
    },
  },
  activity: {
    setBadge: (opts) => ipcRenderer.invoke('activity:set-badge', opts),
    notify: (opts) => ipcRenderer.invoke('activity:notify', opts),
    onOpenItem: (cb) => {
      const listener = (_, payload) => cb(payload);
      ipcRenderer.on('activity:open-item', listener);
      return () => ipcRenderer.removeListener('activity:open-item', listener);
    },
  },
  swarm: {
    list: () => ipcRenderer.invoke('swarm:list', {}),
    snapshot: (opts) => ipcRenderer.invoke('swarm:snapshot', opts),
    start: (opts) => ipcRenderer.invoke('swarm:start', opts),
    unbind: (opts) => ipcRenderer.invoke('swarm:unbind', opts),
    approvePlan: (opts) => ipcRenderer.invoke('swarm:approve-plan', opts),
    post: (opts) => ipcRenderer.invoke('swarm:post', opts),
    memberAction: (opts) => ipcRenderer.invoke('swarm:member-action', opts),
    respondGrant: (opts) => ipcRenderer.invoke('swarm:respond-grant', opts),
    memberTimeline: (opts) => ipcRenderer.invoke('swarm:member-timeline', opts),
    gitDeliverySnapshot: (opts) => ipcRenderer.invoke('swarm:git-delivery-snapshot', opts),
    updateGitDelivery: (opts) => ipcRenderer.invoke('swarm:git-delivery-update', opts),
    takeoverIntegration: (opts) => ipcRenderer.invoke('swarm:git-integration-takeover', opts),
    resumeIntegration: (opts) => ipcRenderer.invoke('swarm:git-integration-resume', opts),
    settlePendingGitAction: (opts) => ipcRenderer.invoke('swarm:git-pending-settle', opts),
    respondGitApproval: (opts) => ipcRenderer.invoke('swarm:git-approval-respond', opts),
    revokeGitSessionTrust: (opts) => ipcRenderer.invoke('swarm:git-session-trust-revoke', opts),
    onChanged: (cb) => {
      const listener = (_, event) => cb(event);
      ipcRenderer.on('swarm:changed', listener);
      return () => ipcRenderer.removeListener('swarm:changed', listener);
    },
    onMemberTimelinePatch: (cb) => {
      const listener = (_, patch) => cb(patch);
      ipcRenderer.on('swarm:member-timeline-patch', listener);
      return () => ipcRenderer.removeListener('swarm:member-timeline-patch', listener);
    },
  },
  browser: {
    onLink: callback => {
      const listener = (_, url, cwd, source) => source ? callback(url, cwd, source) : callback(url, cwd);
      ipcRenderer.on('browser:link', listener);
      return () => ipcRenderer.removeListener('browser:link', listener);
    },
    command: request => ipcRenderer.invoke('browser:command', request),
    onEvent: callback => {
      const listener = (_, message) => callback(message);
      ipcRenderer.on('browser:event', listener);
      return () => ipcRenderer.removeListener('browser:event', listener);
    },
  },
  widgets: {
    enabled: () => ipcRenderer.invoke('widgets:enabled'),
    pin: (opts) => ipcRenderer.invoke('widgets:pin', opts),
    inspect: (opts) => ipcRenderer.invoke('widgets:inspect', opts),
    restore: (opts) => ipcRenderer.invoke('widgets:restore', opts),
    validate: (opts) => ipcRenderer.invoke('widgets:validate', opts),
    capture: (opts) => ipcRenderer.invoke('widgets:capture', opts),
    share: (opts) => ipcRenderer.invoke('widgets:share', opts),
    exportHtml: (opts) => ipcRenderer.invoke('widgets:export-html', opts),
    list: (opts) => ipcRenderer.invoke('widgets:list', opts),
    get: (opts) => ipcRenderer.invoke('widgets:get', opts),
    source: (opts) => ipcRenderer.invoke('widgets:source', opts),
    create: (opts) => ipcRenderer.invoke('widgets:create', opts),
    remove: (opts) => ipcRenderer.invoke('widgets:remove', opts),
    setNetwork: (opts) => ipcRenderer.invoke('widgets:set-network', opts),
    promote: (opts) => ipcRenderer.invoke('widgets:promote', opts),
    setPinned: (opts) => ipcRenderer.invoke('widgets:set-pinned', opts),
    setWorkspaceRead: (opts) => ipcRenderer.invoke('widgets:set-workspace-read', opts),
    workspace: (opts) => ipcRenderer.invoke('widgets:workspace', opts),
    workspaceDoc: (opts) => ipcRenderer.invoke('widgets:workspace-doc', opts),
    open: (opts) => ipcRenderer.invoke('widgets:open', opts),
    update: (opts) => ipcRenderer.invoke('widgets:update', opts),
    close: (opts) => ipcRenderer.invoke('widgets:close', opts),
    change: (opts) => ipcRenderer.invoke('widgets:change', opts),
    error: (opts) => ipcRenderer.invoke('widgets:error', opts),
    answer: (opts) => ipcRenderer.invoke('widgets:answer', opts),
    onEvent: (cb) => {
      const listener = (_, event) => cb(event);
      ipcRenderer.on('widgets:event', listener);
      return () => ipcRenderer.removeListener('widgets:event', listener);
    },
  },
  memory: {
    overview: (opts) => ipcRenderer.invoke('memory:overview', opts),
    history: (opts) => ipcRenderer.invoke('memory:history', opts),
    quickAdd: (opts) => ipcRenderer.invoke('memory:quick-add', opts),
    edit: (opts) => ipcRenderer.invoke('memory:edit', opts),
    forget: (opts) => ipcRenderer.invoke('memory:forget', opts),
    undo: (opts) => ipcRenderer.invoke('memory:undo', opts),
    open: (opts) => ipcRenderer.invoke('memory:open', opts),
    tidyNow: (opts) => ipcRenderer.invoke('memory:tidy-now', opts),
    command: (opts) => ipcRenderer.invoke('memory:command', opts),
    salvageAnswer: (opts) => ipcRenderer.invoke('memory:salvage-answer', opts),
    onChanged: (cb) => {
      const listener = (_event, change) => cb(change ?? {});
      ipcRenderer.on('memory:changed', listener);
      return () => ipcRenderer.removeListener('memory:changed', listener);
    },
    onTidied: (cb) => {
      const listener = (_event, note) => cb(note);
      ipcRenderer.on('memory:tidied', listener);
      return () => ipcRenderer.removeListener('memory:tidied', listener);
    },
  },
  workstream: {
    snapshot: (opts) => ipcRenderer.invoke('workstream:snapshot', opts || {}),
    setActive: (opts) => ipcRenderer.invoke('workstream:set-active', opts),
    boardSince: (opts) => ipcRenderer.invoke('workstream:board-since', opts),
    askPage: (opts) => ipcRenderer.invoke('workstream:ask-page', opts),
    agentTimeline: (opts) => ipcRenderer.invoke('workstream:agent-timeline', opts),
    createWorkstream: (opts) => ipcRenderer.invoke('workstream:create', opts),
    skillStatus: (opts) => ipcRenderer.invoke('workstream:skill-status', opts),
    renameWorkstream: (opts) => ipcRenderer.invoke('workstream:rename', opts),
    archiveWorkstream: (opts) => ipcRenderer.invoke('workstream:archive', opts),
    restoreWorkstream: (opts) => ipcRenderer.invoke('workstream:restore', opts),
    deleteWorkstream: (opts) => ipcRenderer.invoke('workstream:delete', opts),
    bindRepo: (opts) => ipcRenderer.invoke('workstream:bind-repo', opts),
    unbindRepo: (opts) => ipcRenderer.invoke('workstream:unbind-repo', opts),
    ensureOrchestrator: (opts) => ipcRenderer.invoke('workstream:ensure-orchestrator', opts),
    sendToAgent: (opts) => ipcRenderer.invoke('workstream:send-to-agent', opts),
    interruptAgent: (opts) => ipcRenderer.invoke('workstream:interrupt-agent', opts),
    pauseAgent: (opts) => ipcRenderer.invoke('workstream:pause-agent', opts),
    resumeAgent: (opts) => ipcRenderer.invoke('workstream:resume-agent', opts),
    changeAgentModel: (opts) => ipcRenderer.invoke('workstream:change-agent-model', opts),
    renameAgent: (opts) => ipcRenderer.invoke('workstream:rename-agent', opts),
    handoffAgent: (opts) => ipcRenderer.invoke('workstream:handoff-agent', opts),
    answerAskUser: (opts) => ipcRenderer.invoke('workstream:answer-ask-user', opts),
    respondAgentPermission: (opts) => ipcRenderer.invoke('workstream:respond-permission', opts),
    deliveryReview: (opts) => ipcRenderer.invoke('workstream:delivery-review', opts),
    deliver: (opts) => ipcRenderer.invoke('workstream:deliver', opts),
    undoDelivery: (opts) => ipcRenderer.invoke('workstream:undo-delivery', opts),
    requestTargetUpdate: (opts) => ipcRenderer.invoke('workstream:request-target-update', opts),
    setNetwork: (opts) => ipcRenderer.invoke('workstream:set-network', opts),
    trustedCommands: (opts) => ipcRenderer.invoke('workstream:trusted-commands', opts),
    forgetTrustedCommand: (opts) => ipcRenderer.invoke('workstream:forget-trusted-command', opts),
    acknowledgeUnknownOutcome: (opts) => ipcRenderer.invoke('workstream:acknowledge-unknown-outcome', opts),
    rolloverOrchestrator: (opts) => ipcRenderer.invoke('workstream:rollover-orchestrator', opts),
    agentModels: (opts) => ipcRenderer.invoke('workstream:agent-models', opts),
    setAgentModel: (opts) => ipcRenderer.invoke('workstream:set-agent-model', opts),
    setTaskSkill: (opts) => ipcRenderer.invoke('workstream:set-task-skill', opts),
    listSkills: (opts) => ipcRenderer.invoke('workstream:list-skills', opts),
    objective: (opts) => ipcRenderer.invoke('workstream:objective', opts),
    setObjective: (opts) => ipcRenderer.invoke('workstream:set-objective', opts),
    objectiveAction: (opts) => ipcRenderer.invoke('workstream:objective-action', opts),
    updateTaskStatus: (opts) => ipcRenderer.invoke('workstream:update-task-status', opts),
    deleteTask: (opts) => ipcRenderer.invoke('workstream:delete-task', opts),
    archiveAgent: (opts) => ipcRenderer.invoke('workstream:archive-agent', opts),
    readDoc: (opts) => ipcRenderer.invoke('workstream:read-doc', opts),
    writeDoc: (opts) => ipcRenderer.invoke('workstream:write-doc', opts),
    addDocComment: (opts) => ipcRenderer.invoke('workstream:add-doc-comment', opts),
    dispatchDocComment: (opts) => ipcRenderer.invoke('workstream:dispatch-doc-comment', opts),
    resolveDocComment: (opts) => ipcRenderer.invoke('workstream:resolve-doc-comment', opts),
    startSwarm: (opts) => ipcRenderer.invoke('workstream:start-swarm', opts),
    postBoardMessage: (opts) => ipcRenderer.invoke('workstream:post-board', opts),
    gitDeliverySnapshot: (opts) => ipcRenderer.invoke('workstream:git-delivery-snapshot', opts),
    updateGitDelivery: (opts) => ipcRenderer.invoke('workstream:git-delivery-update', opts),
    takeoverIntegration: (opts) => ipcRenderer.invoke('workstream:git-integration-takeover', opts),
    resumeIntegration: (opts) => ipcRenderer.invoke('workstream:git-integration-resume', opts),
    settlePendingGitAction: (opts) => ipcRenderer.invoke('workstream:git-pending-settle', opts),
    respondGitApproval: (opts) => ipcRenderer.invoke('workstream:git-approval-respond', opts),
    revokeGitSessionTrust: (opts) => ipcRenderer.invoke('workstream:git-session-trust-revoke', opts),
    onEvent: (cb) => {
      const listener = (_, event) => cb(event);
      ipcRenderer.on('workstream:changed', listener);
      return () => ipcRenderer.removeListener('workstream:changed', listener);
    },
    onAgentTimelinePatch: (cb) => {
      const listener = (_, patch) => cb(patch);
      ipcRenderer.on('workstream:agent-timeline-patch', listener);
      return () => ipcRenderer.removeListener('workstream:agent-timeline-patch', listener);
    },
  },
  agentSessions: {
    runtime: (opts) => ipcRenderer.invoke('agent-sessions:runtime', opts),
    revealRuntimeConfig: () => ipcRenderer.invoke('agent-sessions:runtime-config', {}),
    reloadTools: (opts) => ipcRenderer.invoke('agent-sessions:reload-tools', opts),
    list: () => ipcRenderer.invoke('agent-sessions:list', {}),
    create: (opts) => ipcRenderer.invoke('agent-sessions:create', opts),
    send: (opts) => ipcRenderer.invoke('agent-sessions:send', opts),
    enqueue: (opts) => ipcRenderer.invoke('agent-sessions:enqueue', opts),
    unqueue: (opts) => ipcRenderer.invoke('agent-sessions:unqueue', opts),
    resumeQueue: (opts) => ipcRenderer.invoke('agent-sessions:resume-queue', opts),
    interrupt: (opts) => ipcRenderer.invoke('agent-sessions:interrupt', opts),
    steer: (opts) => ipcRenderer.invoke('agent-sessions:steer', opts),
    respond: (opts) => ipcRenderer.invoke('agent-sessions:respond', opts),
    answer: (opts) => ipcRenderer.invoke('agent-sessions:answer', opts),
    close: (opts) => ipcRenderer.invoke('agent-sessions:close', opts),
    timeline: (opts) => ipcRenderer.invoke('agent-sessions:timeline', opts),
    watchTimeline,
    activity: (opts) => ipcRenderer.invoke('agent-sessions:activity', opts),
    onActivity: (cb) => {
      const listener = (_, summary) => cb(summary);
      ipcRenderer.on('agent-sessions:activity', listener);
      return () => ipcRenderer.removeListener('agent-sessions:activity', listener);
    },
    timelinePage: (opts) => ipcRenderer.invoke('agent-sessions:timeline-page', opts),
    liveOutput: (opts) => ipcRenderer.invoke('agent-sessions:live-output', opts),
    timelineText: (opts) => ipcRenderer.invoke('agent-sessions:timeline-text', opts),
    rename: (opts) => ipcRenderer.invoke('agent-sessions:rename', opts),
    goal: (opts) => ipcRenderer.invoke('agent-sessions:goal', opts),
    uploadFeedback: (opts) => ipcRenderer.invoke('agent-sessions:upload-feedback', opts),
    history: (opts) => ipcRenderer.invoke('agent-sessions:history', opts),
    openHistory: (opts) => ipcRenderer.invoke('agent-sessions:open-history', opts),
    archiveHistory: (opts) => ipcRenderer.invoke('agent-sessions:archive-history', opts),
    drivers: () => ipcRenderer.invoke('agent-sessions:drivers', {}),
    harnesses: () => ipcRenderer.invoke('agent-sessions:harnesses', {}),
    providerModels: (opts) => ipcRenderer.invoke('agent-sessions:provider-models', opts),
    handoff: (opts) => ipcRenderer.invoke('agent-sessions:handoff', opts),
    reclaim: (opts) => ipcRenderer.invoke('agent-sessions:reclaim', opts),
    setPermission: (opts) => ipcRenderer.invoke('agent-sessions:set-permission', opts),
    approveAutoReviewDenial: (opts) => ipcRenderer.invoke('agent-sessions:approve-auto-review-denial', opts),
    models: (opts) => ipcRenderer.invoke('agent-sessions:models', opts && opts.id ? { id: opts.id } : {}),
    rateLimits: () => ipcRenderer.invoke('agent-sessions:rate-limits', {}),
    skills: (opts) => ipcRenderer.invoke('agent-sessions:skills', opts),
    setSkillEnabled: (opts) => ipcRenderer.invoke('agent-sessions:set-skill-enabled', opts),
    plugins: (opts) => ipcRenderer.invoke('agent-sessions:plugins', opts),
    setPluginEnabled: (opts) => ipcRenderer.invoke('agent-sessions:set-plugin-enabled', opts),
    searchFiles: (opts) => ipcRenderer.invoke('agent-sessions:search-files', opts),
    attachImage: (opts) => ipcRenderer.invoke('agent-sessions:attach-image', opts),
    attachFile: (opts) => ipcRenderer.invoke('agent-sessions:attach-file', opts),
    onChanged: (cb) => {
      const listener = (_, sessions) => cb(sessions);
      ipcRenderer.on('agent-sessions:changed', listener);
      return () => ipcRenderer.removeListener('agent-sessions:changed', listener);
    },
    onTimelinePatch: (cb) => {
      const listener = (_, patch) => cb(patch);
      ipcRenderer.on('agent-sessions:timeline-patch', listener);
      return () => ipcRenderer.removeListener('agent-sessions:timeline-patch', listener);
    },
  },
};

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('vibeMeet', api);
} else {
  // Subframes hold agent-written widgets. They never get the bridge, and lose WebRTC before their own scripts run:
  // no CSP directive covers it, and a nested srcdoc frame would otherwise bring a fresh copy of the constructors.
  contextBridge.executeInMainWorld({
    func: () => {
      for (const name of Object.getOwnPropertyNames(globalThis)) {
        if (/^(webkit)?RTC/.test(name)) delete globalThis[name];
      }
    },
  });
}
