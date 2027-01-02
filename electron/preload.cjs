const { contextBridge, ipcRenderer, webUtils } = require('electron');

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
    windowsSpeech: (op, id) => ipcRenderer.invoke('settings:windows-speech', op, id),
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
    scanClis: () => ipcRenderer.invoke('local-tools:scan-clis', {}),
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
      ...(opts && opts.pickerScope ? { pickerScope: opts.pickerScope } : {}),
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

  profileBackup: {
    create: () => ipcRenderer.invoke('profile-backup:create'),
    list: () => ipcRenderer.invoke('profile-backup:list'),
    restore: (id) => ipcRenderer.invoke('profile-backup:restore', id),
    restoreExternal: () => ipcRenderer.invoke('profile-backup:restore-external'),
    reviews: () => ipcRenderer.invoke('delivery:reviews'),
    resolveReview: (id, note) => ipcRenderer.invoke('delivery:resolve-review', id, note),
  },

  workspaceState: {
    get: () => ipcRenderer.invoke('workspace-state:get'),
    set: (state) => ipcRenderer.invoke('workspace-state:set', state),
  },

  workspace: {
    registerRoots: (opts) => ipcRenderer.invoke('workspace:register-roots', opts),
    inspect: (opts) => ipcRenderer.invoke('workspace:inspect', opts) },
  artifacts: {
    diagnostics: opts=>ipcRenderer.invoke('artifacts:native-diagnostics',opts),
    systemSettings: opts=>ipcRenderer.invoke('artifacts:open-system-settings',opts),
    sources: opts => ipcRenderer.invoke('artifacts:sources', opts),
    roomDirectory: opts=>ipcRenderer.invoke('artifacts:room-directory',opts),
    parkRoom: opts=>ipcRenderer.invoke('artifacts:park-room',opts),
    roomDefaults: opts=>ipcRenderer.invoke('artifacts:room-defaults',opts),
    enterRoom: opts=>ipcRenderer.invoke('artifacts:enter-room',opts),
    leaveRooms: ()=>ipcRenderer.invoke('artifacts:leave-rooms',{}),
    closeRooms: ()=>ipcRenderer.invoke('artifacts:close-rooms',{}),
    roomDemo: opts=>ipcRenderer.invoke('artifacts:room-demo',opts),
    roomBinding: opts=>ipcRenderer.invoke('artifacts:room-binding',opts),
    roomArchive: opts=>ipcRenderer.invoke('artifacts:room-archive',opts),
    roomRelocate: opts=>ipcRenderer.invoke('artifacts:room-relocate',opts),
    roomCrop: opts=>ipcRenderer.invoke('artifacts:room-crop',opts),
    roomAction: opts=>ipcRenderer.invoke('artifacts:room-action',opts),
    roomSide: opts=>ipcRenderer.invoke('artifacts:room-side',opts),
    onRoom: cb=>{
      const listener=(_,event)=>cb(event);
      ipcRenderer.on('artifact-room:state',listener);
      return ()=>ipcRenderer.removeListener('artifact-room:state',listener);
    },
    centered: opts => ipcRenderer.invoke('artifacts:room-open-centered', opts),
    room: opts => ipcRenderer.invoke('artifacts:room', opts),
    terminalFrame: opts => ipcRenderer.invoke('artifacts:terminal-frame', opts),
    listVersions: opts => ipcRenderer.invoke('artifacts:list-versions', opts),
    captureCheckpoint: opts => ipcRenderer.invoke('artifacts:capture-checkpoint', opts),
    localImage: opts => ipcRenderer.invoke('artifacts:local-image', opts),
    systemFile: opts => ipcRenderer.invoke('artifacts:system-file', opts),
    readDocument: opts => ipcRenderer.invoke('artifacts:read-document', opts),
    convertHighFidelity: opts => ipcRenderer.invoke('artifacts:convert-high-fidelity', opts),
    buildSelectionPacket: opts => ipcRenderer.invoke('artifacts:build-selection-packet', opts),
    detect: opts => ipcRenderer.invoke('artifacts:detect', opts),
    open: opts => ipcRenderer.invoke('artifacts:open', opts),
    dispose: opts => ipcRenderer.invoke('artifacts:dispose', opts),
    switchSnapshot: opts => ipcRenderer.invoke('artifacts:switch-snapshot', opts),
  },
  artifactView: {
    setBounds: opts => ipcRenderer.invoke('artifact-view:set-bounds', opts),
    setStageRect: opts => ipcRenderer.invoke('artifact-view:set-stage-rect', opts),
    setOverlayHidden: opts => ipcRenderer.invoke('artifact-view:set-overlay-hidden', opts),
    command: opts => ipcRenderer.invoke('artifact-probe:command', opts),
    onState: cb => {
      const listener = (_, state) => cb(state);
      ipcRenderer.on('artifact-probe:state', listener);
      return () => ipcRenderer.removeListener('artifact-probe:state', listener);
    },
  },
  snapshots: {
    list: (opts) => ipcRenderer.invoke('snapshots:list', opts),
    create: (opts) => ipcRenderer.invoke('snapshots:create', opts),
    status: (opts) => ipcRenderer.invoke('snapshots:status', opts),
    diff: (opts) => ipcRenderer.invoke('snapshots:diff', opts),
    readFile: (opts) => ipcRenderer.invoke('snapshots:read-file', opts),
    restore: (opts) => ipcRenderer.invoke('snapshots:restore', opts),
    pin: (opts) => ipcRenderer.invoke('snapshots:pin', opts),
    reclaimPreview: (opts) => ipcRenderer.invoke('snapshots:reclaim-preview', opts),
    reclaimConfirm: (opts) => ipcRenderer.invoke('snapshots:reclaim-confirm', opts),
  },
  git: {
    init: (opts) => ipcRenderer.invoke('git:init', opts),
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
    acknowledgeUnknownOutcome: (opts) => ipcRenderer.invoke('workstream:acknowledge-unknown-outcome', opts),
    rolloverOrchestrator: (opts) => ipcRenderer.invoke('workstream:rollover-orchestrator', opts),
    agentModels: (opts) => ipcRenderer.invoke('workstream:agent-models', opts),
    setAgentModel: (opts) => ipcRenderer.invoke('workstream:set-agent-model', opts),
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
    timelinePage: (opts) => ipcRenderer.invoke('agent-sessions:timeline-page', opts),
    timelineText: (opts) => ipcRenderer.invoke('agent-sessions:timeline-text', opts),
    rename: (opts) => ipcRenderer.invoke('agent-sessions:rename', opts),
    goal: (opts) => ipcRenderer.invoke('agent-sessions:goal', opts),
    uploadFeedback: (opts) => ipcRenderer.invoke('agent-sessions:upload-feedback', opts),
    history: (opts) => ipcRenderer.invoke('agent-sessions:history', opts),
    openHistory: (opts) => ipcRenderer.invoke('agent-sessions:open-history', opts),
    archiveHistory: (opts) => ipcRenderer.invoke('agent-sessions:archive-history', opts),
    drivers: () => ipcRenderer.invoke('agent-sessions:drivers', {}),
    harnesses: () => ipcRenderer.invoke('agent-sessions:harnesses', {}),
    onRoomCatalogInvalidated: (cb) => {
      const listener = (_, provider, reason, withdrawn) => cb(provider, reason, withdrawn);
      ipcRenderer.on('agent-sessions:room-catalog-invalidated', listener);
      return () => ipcRenderer.removeListener('agent-sessions:room-catalog-invalidated', listener);
    },
    providerModels: (opts) => ipcRenderer.invoke('agent-sessions:provider-models', opts),
    handoff: (opts) => ipcRenderer.invoke('agent-sessions:handoff', opts),
    reclaim: (opts) => ipcRenderer.invoke('agent-sessions:reclaim', opts),
    setPermission: (opts) => ipcRenderer.invoke('agent-sessions:set-permission', opts),
    approveAutoReviewDenial: (opts) => ipcRenderer.invoke('agent-sessions:approve-auto-review-denial', opts),
    models: (opts) => ipcRenderer.invoke('agent-sessions:models', opts?.cancel === true
      ? { owner: opts.owner, cancel: true }
      : opts?.id ? { id: opts.id } : opts?.owner ? { owner: opts.owner } : {}),
    rateLimits: () => ipcRenderer.invoke('agent-sessions:rate-limits', {}),
    skills: (opts) => ipcRenderer.invoke('agent-sessions:skills', opts),
    setSkillEnabled: (opts) => ipcRenderer.invoke('agent-sessions:set-skill-enabled', opts),
    plugins: (opts) => ipcRenderer.invoke('agent-sessions:plugins', opts),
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

contextBridge.exposeInMainWorld('vibeMeet', api);
