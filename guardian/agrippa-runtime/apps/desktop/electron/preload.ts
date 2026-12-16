import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'

// Which translucency the OS can back. Asked synchronously because the renderer
// needs it before its first paint, and answered by main because deciding it
// needs `os.release()` — a sandboxed preload may only require electron, events,
// timers and url, so importing node:os here throws before contextBridge runs
// and takes the ENTIRE bridge down with it (window.agrippaDesktop undefined =>
// "Desktop IPC bridge is unavailable"). No reply means no glass, which degrades
// to an ordinary opaque window rather than a page thinned over nothing.
const translucencySupport = ipcRenderer.sendSync('agrippa:translucency:support')
const hudWindowing = ipcRenderer.sendSync('agrippa:hud:windowing')
const hudNativeDrag = hudWindowing?.nativeDrag === true
const launchFlags = ipcRenderer.sendSync('agrippa:launch-flags')

contextBridge.exposeInMainWorld('agrippaDesktop', {
  glassSupported: translucencySupport?.glass === true,
  translucencySupported: translucencySupport?.translucency === true,
  // Launch-flag fact: the app was started with --local, so the renderer may
  // show the local-models surfaces. Static for the window's lifetime.
  localModelsEnabled: launchFlags?.localModels === true,
  // Launch-flag fact: the Nous free tier is on for this launch
  // (AGRIPPA_GUEST_ONBOARDING=1 or --guest-onboarding). Read-only; the same
  // decision is stamped onto every backend the app spawns.
  guestOnboardingEnabled: launchFlags?.guestOnboarding === true,
  // Launch-flag fact: skip the first-run film (AGRIPPA_SKIP_INTRO=1 or
  // --skip-intro). Rehearsal aid for the guided chat behind it.
  skipIntro: launchFlags?.skipIntro === true,
  getConnection: (profile, opts) => ipcRenderer.invoke('agrippa:connection', profile, opts),
  // Registry-scoped backend resolution: { connectionId, profile } → descriptor.
  getConnectionFor: payload => ipcRenderer.invoke('agrippa:connection:for', payload),
  getProfileRoutes: profiles => ipcRenderer.invoke('agrippa:plugin-profile-routes', profiles),
  revalidateConnection: () => ipcRenderer.invoke('agrippa:connection:revalidate'),
  touchBackend: profile => ipcRenderer.invoke('agrippa:backend:touch', profile),
  getPoolLimits: () => ipcRenderer.invoke('agrippa:pool-limits:get'),
  setPoolLimits: limits => ipcRenderer.invoke('agrippa:pool-limits:set', limits),
  getGatewayWsUrl: profile => ipcRenderer.invoke('agrippa:gateway:ws-url', profile),
  // Registry-scoped fresh WS URL: { connectionId, profile } → result shape of
  // getGatewayWsUrl, minted against that connection's backend.
  getGatewayWsUrlFor: payload => ipcRenderer.invoke('agrippa:gateway:ws-url-for', payload),
  // Union agent roster across every registered connection.
  getAgentRoster: () => ipcRenderer.invoke('agrippa:agents:roster'),
  openSessionWindow: (sessionId, opts) => ipcRenderer.invoke('agrippa:window:openSession', sessionId, opts),
  openSessionInTerminal: (sessionId, opts) => ipcRenderer.invoke('agrippa:window:openInTerminal', sessionId, opts),
  openWindow: () => ipcRenderer.invoke('agrippa:window:openInstance'),
  openBrowserWindow: tabId => ipcRenderer.invoke('agrippa:window:openBrowser', tabId),
  onBrowserPopoutClosed: callback => {
    const listener = (_event, tabId) => callback(tabId)
    ipcRenderer.on('agrippa:browser-popout:closed', listener)

    return () => ipcRenderer.removeListener('agrippa:browser-popout:closed', listener)
  },
  claimAmbientCue: key => ipcRenderer.invoke('agrippa:ambient:claim', key),
  wakeIndicator: {
    getState: () => ipcRenderer.invoke('agrippa:wake-indicator:get'),
    setState: state => ipcRenderer.send('agrippa:wake-indicator:set', state),
    onState: callback => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('agrippa:wake-indicator:state', listener)

      return () => ipcRenderer.removeListener('agrippa:wake-indicator:state', listener)
    }
  },
  chatOnboarding: {
    grow: request => ipcRenderer.send('agrippa:chat-onboarding:grow', request),
    soloBoot: () => ipcRenderer.send('agrippa:chat-onboarding:solo-boot')
  },
  introReveal: {
    open: (payload?: { hideMain?: boolean }) => ipcRenderer.invoke('agrippa:intro-reveal:open', payload),
    close: (payload?: { showMain?: boolean }) => ipcRenderer.invoke('agrippa:intro-reveal:close', payload),
    skip: () => ipcRenderer.send('agrippa:intro-reveal:skip'),
    ready: () => ipcRenderer.send('agrippa:intro-reveal:ready'),
    onSkip: callback => {
      const listener = () => callback()

      ipcRenderer.on('agrippa:intro-reveal:skip', listener)

      return () => ipcRenderer.removeListener('agrippa:intro-reveal:skip', listener)
    },
    onClosed: callback => {
      const listener = () => callback()

      ipcRenderer.on('agrippa:intro-reveal:closed', listener)

      return () => ipcRenderer.removeListener('agrippa:intro-reveal:closed', listener)
    }
  },
  petOverlay: {
    // Main renderer → main process: window lifecycle + drag. `request` is
    // `{ bounds, screen }`; resolves with the screen bounds it actually used.
    open: request => ipcRenderer.invoke('agrippa:pet-overlay:open', request),
    close: () => ipcRenderer.invoke('agrippa:pet-overlay:close'),
    setBounds: bounds => ipcRenderer.send('agrippa:pet-overlay:set-bounds', bounds),
    setIgnoreMouse: ignore => ipcRenderer.send('agrippa:pet-overlay:ignore-mouse', ignore),
    // Flip the overlay focusable (and focus it) while the composer needs keys.
    setFocusable: focusable => ipcRenderer.send('agrippa:pet-overlay:set-focusable', focusable),
    // Main renderer → overlay (forwarded by main): push the latest pet state.
    pushState: payload => ipcRenderer.send('agrippa:pet-overlay:state', payload),
    // Overlay → main renderer (forwarded by main): pop back in / composer submit.
    control: payload => ipcRenderer.send('agrippa:pet-overlay:control', payload),
    // Overlay subscribes to state pushes.
    onState: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:pet-overlay:state', listener)

      return () => ipcRenderer.removeListener('agrippa:pet-overlay:state', listener)
    },
    // Main renderer subscribes to overlay control messages.
    onControl: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:pet-overlay:control', listener)

      return () => ipcRenderer.removeListener('agrippa:pet-overlay:control', listener)
    }
  },
  // HUD mode: the chrome-free floating chat. A full app renderer (own gateway)
  // sized as a floating bar, so it mounts the real composer. Main owns the
  // window; `onChanged` keeps every window's toggle truthful.
  hud: {
    nativeDrag: hudNativeDrag,
    windowing: {
      clientPlacement: hudWindowing?.clientPlacement !== false,
      controlDrag: hudWindowing?.controlDrag === true,
      nativeDrag: hudNativeDrag,
      solid: hudWindowing?.solid === true,
      workspaceTransfer: hudWindowing?.workspaceTransfer === true
    },
    open: request => ipcRenderer.invoke('agrippa:hud:open', request),
    close: () => ipcRenderer.invoke('agrippa:hud:close'),
    setIgnoreMouse: ignore => ipcRenderer.send('agrippa:hud:ignore-mouse', ignore),
    beginMove: () => ipcRenderer.send('agrippa:hud:begin-move'),
    endMove: () => ipcRenderer.send('agrippa:hud:end-move'),
    moveBy: delta => ipcRenderer.send('agrippa:hud:move-by', delta),
    setWorkspaceTransfer: transferring => ipcRenderer.send('agrippa:hud:workspace-transfer', transferring),
    setBounds: bounds => ipcRenderer.send('agrippa:hud:set-bounds', bounds),
    resetLayout: () => ipcRenderer.invoke('agrippa:hud:reset-layout'),
    // Whether the band covers the window below the bar. Main pairs it with the
    // user's translucency setting to decide the native frost (macOS vibrancy /
    // Windows 11 DWM backdrop) — see hudFrostFor.
    setFrost: showing => ipcRenderer.invoke('agrippa:hud:frost', showing),
    // The HUD tells main which session it is on; main hands that back to the
    // app window when the HUD closes, so the app can re-home onto it.
    setSession: sessionId => ipcRenderer.send('agrippa:hud:session', sessionId),
    onGoto: callback => {
      const listener = (_event, sessionId) => callback(sessionId)
      ipcRenderer.on('agrippa:hud:goto', listener)

      return () => ipcRenderer.removeListener('agrippa:hud:goto', listener)
    },
    onChanged: callback => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('agrippa:hud:changed', listener)

      return () => ipcRenderer.removeListener('agrippa:hud:changed', listener)
    },
    // Linux only, and silent elsewhere: where the cursor is, in page
    // coordinates, or null when it has left the window. Stands in for the
    // mousemove that `setIgnoreMouseEvents(true, { forward: true })` delivers on
    // macOS and Windows but not here.
    onCursor: callback => {
      const listener = (_event, point) => callback(point)
      ipcRenderer.on('agrippa:hud:cursor', listener)

      return () => ipcRenderer.removeListener('agrippa:hud:cursor', listener)
    },
    // Main's game-overlay watch: whether a fullscreen app (a game) is under
    // the HUD, so the renderer can step back to the low-opacity overlay
    // treatment while one owns the screen.
    onGameOverlay: callback => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('agrippa:hud:game-overlay', listener)

      return () => ipcRenderer.removeListener('agrippa:hud:game-overlay', listener)
    }
  },
  // Quick Entry: the global-hotkey mini composer window. Main owns the OS
  // shortcut + the persisted preference; the quick window only captures text
  // and hands it back, and the primary renderer submits it through the normal
  // prompt path.
  quickEntry: {
    getSettings: () => ipcRenderer.invoke('agrippa:quick-entry:settings:get'),
    setSettings: patch => ipcRenderer.invoke('agrippa:quick-entry:settings:set', patch),
    submit: payload => ipcRenderer.send('agrippa:quick-entry:submit', payload),
    dismiss: () => ipcRenderer.send('agrippa:quick-entry:dismiss'),
    // Primary renderer → main → quick window: gateway connection state + the
    // recent-session options the target picker offers. Main caches the latest
    // payload so a freshly spawned quick window starts from truth.
    pushState: payload => ipcRenderer.send('agrippa:quick-entry:state', payload),
    // Quick window subscribes to those pushes.
    onState: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:quick-entry:state', listener)

      return () => ipcRenderer.removeListener('agrippa:quick-entry:state', listener)
    },
    // Main → primary renderer: a submit captured by the quick window.
    onSubmit: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:quick-entry:submit', listener)

      return () => ipcRenderer.removeListener('agrippa:quick-entry:submit', listener)
    },
    // Main → quick window: you were just summoned (reset draft + refocus).
    onShown: callback => {
      const listener = () => callback()
      ipcRenderer.on('agrippa:quick-entry:shown', listener)

      return () => ipcRenderer.removeListener('agrippa:quick-entry:shown', listener)
    }
  },
  getBootProgress: () => ipcRenderer.invoke('agrippa:boot-progress:get'),
  getConnectionConfig: profile => ipcRenderer.invoke('agrippa:connection-config:get', profile),
  saveConnectionConfig: payload => ipcRenderer.invoke('agrippa:connection-config:save', payload),
  applyConnectionConfig: payload => ipcRenderer.invoke('agrippa:connection-config:apply', payload),
  testConnectionConfig: payload => ipcRenderer.invoke('agrippa:connection-config:test', payload),
  // Opt-in OS-keychain encryption for stored gateway secrets (default off —
  // see secret-storage-policy.ts). get never touches the OS keychain.
  getSecretStorageEncryption: () => ipcRenderer.invoke('agrippa:secret-storage:get'),
  setSecretStorageEncryption: (on: boolean) => ipcRenderer.invoke('agrippa:secret-storage:set', on),
  // v2 multi-connection registry: named agent sources (local / remote / cloud / ssh).
  connections: {
    list: () => ipcRenderer.invoke('agrippa:connections:list'),
    save: payload => ipcRenderer.invoke('agrippa:connections:save', payload),
    remove: id => ipcRenderer.invoke('agrippa:connections:remove', id),
    setPrimary: id => ipcRenderer.invoke('agrippa:connections:set-primary', id),
    setLaunchMode: mode => ipcRenderer.invoke('agrippa:connections:set-launch-mode', mode),
    setLastUsed: id => ipcRenderer.invoke('agrippa:connections:set-last-used', id),
    test: id => ipcRenderer.invoke('agrippa:connections:test', id),
    updateManaged: id => ipcRenderer.invoke('agrippa:connections:update-managed', id),
    // Fan out `agrippa update` to every eligible registered connection.
    // Optional excludeIds skips rows the caller updates through another path.
    updateAll: options => ipcRenderer.invoke('agrippa:connections:update-all', options),
    // Registry lifecycle push (main → renderer): a connection was removed or
    // materially edited, so secondaries scoped to it must be disposed (and,
    // for edits, re-dialed at the new target).
    onChanged: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:connections:changed', listener)

      return () => ipcRenderer.removeListener('agrippa:connections:changed', listener)
    }
  },
  sshConfigHosts: () => ipcRenderer.invoke('agrippa:ssh-config:hosts'),
  sshResolveHost: host => ipcRenderer.invoke('agrippa:ssh-config:resolve', host),
  probeConnectionConfig: remoteUrl => ipcRenderer.invoke('agrippa:connection-config:probe', remoteUrl),
  oauthLoginConnectionConfig: remoteUrl => ipcRenderer.invoke('agrippa:connection-config:oauth-login', remoteUrl),
  oauthLogoutConnectionConfig: remoteUrl => ipcRenderer.invoke('agrippa:connection-config:oauth-logout', remoteUrl),
  // Agrippa Cloud: one portal login powers discovery + silent per-agent sign-in
  // (cloud-auto-discovery Phase 3).
  cloud: {
    status: () => ipcRenderer.invoke('agrippa:cloud:status'),
    login: () => ipcRenderer.invoke('agrippa:cloud:login'),
    logout: () => ipcRenderer.invoke('agrippa:cloud:logout'),
    discover: org => ipcRenderer.invoke('agrippa:cloud:discover', org),
    agentSignIn: dashboardUrl => ipcRenderer.invoke('agrippa:cloud:agent-sign-in', dashboardUrl)
  },
  profile: {
    get: () => ipcRenderer.invoke('agrippa:profile:get'),
    remember: name => ipcRenderer.invoke('agrippa:profile:remember', name),
    set: name => ipcRenderer.invoke('agrippa:profile:set', name)
  },
  api: request => ipcRenderer.invoke('agrippa:api', request),
  notify: payload => ipcRenderer.invoke('agrippa:notify', payload),
  requestMicrophoneAccess: () => ipcRenderer.invoke('agrippa:requestMicrophoneAccess'),
  readWindowBelow: () => ipcRenderer.invoke('agrippa:window:readBelow'),
  readFileDataUrl: filePath => ipcRenderer.invoke('agrippa:readFileDataUrl', filePath),
  readFileDataUrlForAttach: filePath => ipcRenderer.invoke('agrippa:readFileDataUrlForAttach', filePath),
  dataUrlReadMax: {
    get: () => ipcRenderer.invoke('agrippa:data-url-read-max:get'),
    set: maxMb => ipcRenderer.invoke('agrippa:data-url-read-max:set', maxMb)
  },
  readFileText: filePath => ipcRenderer.invoke('agrippa:readFileText', filePath),
  readPluginSource: (filePath: string) => ipcRenderer.invoke('agrippa:readPluginSource', filePath),
  selectPaths: options => ipcRenderer.invoke('agrippa:selectPaths', options),
  selectSavePath: options => ipcRenderer.invoke('agrippa:selectSavePath', options),
  writeClipboard: text => ipcRenderer.invoke('agrippa:writeClipboard', text),
  readClipboard: () => ipcRenderer.invoke('agrippa:readClipboard'),
  saveGatewayFile: payload => ipcRenderer.invoke('agrippa:saveGatewayFile', payload),
  saveImageFromUrl: url => ipcRenderer.invoke('agrippa:saveImageFromUrl', url),
  contextMenuEdit: command => ipcRenderer.invoke('agrippa:context-menu:edit', command),
  contextMenuCopyImage: () => ipcRenderer.invoke('agrippa:context-menu:copy-image'),
  contextMenuSpellcheck: action => ipcRenderer.invoke('agrippa:context-menu:spellcheck', action),
  contextMenuGuestAddWord: payload => ipcRenderer.invoke('agrippa:context-menu:guest-add-word', payload),
  onContextMenuSpellcheck: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:context-menu-spellcheck', listener)

    return () => ipcRenderer.removeListener('agrippa:context-menu-spellcheck', listener)
  },
  saveImageBuffer: (data, ext, name) => ipcRenderer.invoke('agrippa:saveImageBuffer', { data, ext, name }),
  capturePreview: payload => ipcRenderer.invoke('agrippa:capturePreview', payload),
  savePastedText: text => ipcRenderer.invoke('agrippa:savePastedText', { text }),
  saveClipboardImage: () => ipcRenderer.invoke('agrippa:saveClipboardImage'),
  getPathForFile: file => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },
  normalizePreviewTarget: (target, baseDir) => ipcRenderer.invoke('agrippa:normalizePreviewTarget', target, baseDir),
  watchPreviewFile: url => ipcRenderer.invoke('agrippa:watchPreviewFile', url),
  watchDirectory: dir => ipcRenderer.invoke('agrippa:watchDirectory', dir),
  stopPreviewFileWatch: id => ipcRenderer.invoke('agrippa:stopPreviewFileWatch', id),
  setActiveWork: payload => ipcRenderer.send('agrippa:active-work', payload),
  setTitleBarTheme: payload => ipcRenderer.send('agrippa:titlebar-theme', payload),
  setNativeTheme: mode => ipcRenderer.send('agrippa:native-theme', mode),
  setTranslucency: payload => ipcRenderer.send('agrippa:translucency', payload),
  setKeepAwake: on => ipcRenderer.send('agrippa:keep-awake', on),
  setDisableF12: blocked => ipcRenderer.send('agrippa:devtools:disable-f12', blocked),
  setPreviewShortcutActive: active => ipcRenderer.send('agrippa:previewShortcutActive', Boolean(active)),
  openExternal: url => ipcRenderer.invoke('agrippa:openExternal', url),
  mcpOauth: {
    // One-shot loopback listener for MCP OAuth against remote backends: bind
    // on this machine, hand redirectUri to mcp.servers.oauth.start, then wait
    // for the provider redirect and relay code/state via oauth.callback.
    listen: () => ipcRenderer.invoke('agrippa:mcp-oauth:listen'),
    wait: (id, timeoutMs) => ipcRenderer.invoke('agrippa:mcp-oauth:wait', id, timeoutMs),
    cancel: id => ipcRenderer.invoke('agrippa:mcp-oauth:cancel', id)
  },
  openPreviewInBrowser: url => ipcRenderer.invoke('agrippa:openPreviewInBrowser', url),
  reachPreviewUrl: url => ipcRenderer.invoke('agrippa:preview:reach', url),
  setActiveConnectionRoute: route => ipcRenderer.send('agrippa:connection:active-route', route),
  fetchLinkTitle: url => ipcRenderer.invoke('agrippa:fetchLinkTitle', url),
  resolveFavicon: url => ipcRenderer.invoke('agrippa:resolveFavicon', url),
  sanitizeWorkspaceCwd: cwd => ipcRenderer.invoke('agrippa:workspace:sanitize', cwd),
  settings: {
    getDefaultProjectDir: () => ipcRenderer.invoke('agrippa:setting:defaultProjectDir:get'),
    setDefaultProjectDir: dir => ipcRenderer.invoke('agrippa:setting:defaultProjectDir:set', dir),
    pickDefaultProjectDir: () => ipcRenderer.invoke('agrippa:setting:defaultProjectDir:pick')
  },
  zoom: {
    // Current zoom of this window, as { level, percent }.
    get: () => ipcRenderer.invoke('agrippa:zoom:get'),
    // Synchronous zoom factor (1 = 100%). Coordinate math needs it in the
    // same tick as the event it converts, so no IPC round-trip here.
    factor: () => webFrame.getZoomFactor(),
    setPercent: percent => ipcRenderer.send('agrippa:zoom:set-percent', percent),
    // Fires on every zoom change, including the Ctrl/Cmd +/-/0 shortcuts,
    // so the settings UI can stay in sync with the keyboard.
    onChanged: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:zoom:changed', listener)

      return () => ipcRenderer.removeListener('agrippa:zoom:changed', listener)
    }
  },
  revealLogs: () => ipcRenderer.invoke('agrippa:logs:reveal'),
  getRecentLogs: () => ipcRenderer.invoke('agrippa:logs:recent'),
  // Fire-and-forget: persists a renderer error-boundary catch (with component
  // stack) to desktop.log so crashes survive the window (#79428).
  reportRendererError: report => ipcRenderer.send('agrippa:logs:renderer-error', report),
  readDir: dirPath => ipcRenderer.invoke('agrippa:fs:readDir', dirPath),
  gitRoot: startPath => ipcRenderer.invoke('agrippa:fs:gitRoot', startPath),
  revealPath: targetPath => ipcRenderer.invoke('agrippa:fs:reveal', targetPath),
  openDir: dirPath => ipcRenderer.invoke('agrippa:fs:openDir', dirPath),
  desktopPluginsRoot: () => ipcRenderer.invoke('agrippa:fs:desktopPluginsRoot'),
  reconcileDesktopPlugins: () => ipcRenderer.invoke('agrippa:fs:reconcileDesktopPlugins'),
  logsRoot: () => ipcRenderer.invoke('agrippa:fs:logsRoot'),
  renamePath: (targetPath, newName) => ipcRenderer.invoke('agrippa:fs:rename', targetPath, newName),
  writeTextFile: (filePath, content) => ipcRenderer.invoke('agrippa:fs:writeText', filePath, content),
  trashPath: targetPath => ipcRenderer.invoke('agrippa:fs:trash', targetPath),
  git: {
    worktreeList: repoPath => ipcRenderer.invoke('agrippa:git:worktreeList', repoPath),
    worktreeAdd: (repoPath, options) => ipcRenderer.invoke('agrippa:git:worktreeAdd', repoPath, options),
    worktreeRemove: (repoPath, worktreePath, options) =>
      ipcRenderer.invoke('agrippa:git:worktreeRemove', repoPath, worktreePath, options),
    branchSwitch: (repoPath, branch) => ipcRenderer.invoke('agrippa:git:branchSwitch', repoPath, branch),
    branchList: repoPath => ipcRenderer.invoke('agrippa:git:branchList', repoPath),
    baseBranchList: repoPath => ipcRenderer.invoke('agrippa:git:baseBranchList', repoPath),
    repoStatus: repoPath => ipcRenderer.invoke('agrippa:git:repoStatus', repoPath),
    fileDiff: (repoPath, filePath) => ipcRenderer.invoke('agrippa:git:fileDiff', repoPath, filePath),
    scanRepos: (roots, options) => ipcRenderer.invoke('agrippa:git:scanRepos', roots, options),
    review: {
      list: (repoPath, scope, baseRef) => ipcRenderer.invoke('agrippa:git:review:list', repoPath, scope, baseRef),
      diff: (repoPath, filePath, scope, baseRef, staged) =>
        ipcRenderer.invoke('agrippa:git:review:diff', repoPath, filePath, scope, baseRef, staged),
      stage: (repoPath, filePath) => ipcRenderer.invoke('agrippa:git:review:stage', repoPath, filePath),
      unstage: (repoPath, filePath) => ipcRenderer.invoke('agrippa:git:review:unstage', repoPath, filePath),
      revert: (repoPath, filePath) => ipcRenderer.invoke('agrippa:git:review:revert', repoPath, filePath),
      revParse: (repoPath, ref) => ipcRenderer.invoke('agrippa:git:review:revParse', repoPath, ref),
      commit: (repoPath, message, push) => ipcRenderer.invoke('agrippa:git:review:commit', repoPath, message, push),
      commitContext: repoPath => ipcRenderer.invoke('agrippa:git:review:commitContext', repoPath),
      push: repoPath => ipcRenderer.invoke('agrippa:git:review:push', repoPath),
      shipInfo: repoPath => ipcRenderer.invoke('agrippa:git:review:shipInfo', repoPath),
      prList: (repoPath, branches, numbers) =>
        ipcRenderer.invoke('agrippa:git:review:prList', repoPath, branches, numbers),
      fetchPrComment: (repoPath, url) => ipcRenderer.invoke('agrippa:git:review:fetchPrComment', repoPath, url),
      createPr: repoPath => ipcRenderer.invoke('agrippa:git:review:createPr', repoPath)
    }
  },
  terminal: {
    attach: id => ipcRenderer.invoke('agrippa:terminal:attach', id),
    cwd: id => ipcRenderer.invoke('agrippa:terminal:cwd', id),
    dispose: id => ipcRenderer.invoke('agrippa:terminal:dispose', id),
    resize: (id, size) => ipcRenderer.invoke('agrippa:terminal:resize', id, size),
    start: options => ipcRenderer.invoke('agrippa:terminal:start', options),
    write: (id, data) => ipcRenderer.invoke('agrippa:terminal:write', id, data),
    onData: (id, callback) => {
      const channel = `agrippa:terminal:${id}:data`
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on(channel, listener)

      return () => ipcRenderer.removeListener(channel, listener)
    },
    onExit: (id, callback) => {
      const channel = `agrippa:terminal:${id}:exit`
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on(channel, listener)

      return () => ipcRenderer.removeListener(channel, listener)
    }
  },
  onClosePreviewRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('agrippa:close-preview-requested', listener)

    return () => ipcRenderer.removeListener('agrippa:close-preview-requested', listener)
  },
  onPreviewNav: callback => {
    const listener = (_event, command) => callback(command)
    ipcRenderer.on('agrippa:preview-nav', listener)

    return () => ipcRenderer.removeListener('agrippa:preview-nav', listener)
  },
  onOpenFolderRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('agrippa:open-folder-requested', listener)

    return () => ipcRenderer.removeListener('agrippa:open-folder-requested', listener)
  },
  onOpenUpdatesRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('agrippa:open-updates', listener)

    return () => ipcRenderer.removeListener('agrippa:open-updates', listener)
  },
  onDeepLink: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:deep-link', listener)

    return () => ipcRenderer.removeListener('agrippa:deep-link', listener)
  },
  signalDeepLinkReady: () => ipcRenderer.invoke('agrippa:deep-link-ready'),
  probePluginRepo: payload => ipcRenderer.invoke('agrippa:plugin:probe', payload),
  installDesktopPlugin: payload => ipcRenderer.invoke('agrippa:plugin:installDesktop', payload),
  onWindowStateChanged: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:window-state-changed', listener)

    return () => ipcRenderer.removeListener('agrippa:window-state-changed', listener)
  },
  onFocusSession: callback => {
    const listener = (_event, sessionId) => callback(sessionId)
    ipcRenderer.on('agrippa:focus-session', listener)

    return () => ipcRenderer.removeListener('agrippa:focus-session', listener)
  },
  onNotificationAction: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:notification-action', listener)

    return () => ipcRenderer.removeListener('agrippa:notification-action', listener)
  },
  onNotificationActivate: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:notification-activate', listener)

    return () => ipcRenderer.removeListener('agrippa:notification-activate', listener)
  },
  onPreviewFileChanged: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:preview-file-changed', listener)

    return () => ipcRenderer.removeListener('agrippa:preview-file-changed', listener)
  },
  onBackendExit: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:backend-exit', listener)

    return () => ipcRenderer.removeListener('agrippa:backend-exit', listener)
  },
  // Soft gateway-mode apply finished tearing down the primary backend. Renderer
  // should wipe session lists + re-dial without a window reload.
  onConnectionApplied: callback => {
    const listener = () => callback()
    ipcRenderer.on('agrippa:connection:applied', listener)

    return () => ipcRenderer.removeListener('agrippa:connection:applied', listener)
  },
  onPowerResume: callback => {
    const listener = () => callback()
    ipcRenderer.on('agrippa:power-resume', listener)

    return () => ipcRenderer.removeListener('agrippa:power-resume', listener)
  },
  // AC ↔ battery transitions; renderers slow their backstop polls on battery.
  getOnBattery: () => ipcRenderer.invoke('agrippa:power-battery:get'),
  onBatteryChanged: callback => {
    const listener = (_event, onBattery) => callback(Boolean(onBattery))
    ipcRenderer.on('agrippa:power-battery', listener)

    return () => ipcRenderer.removeListener('agrippa:power-battery', listener)
  },
  onBootProgress: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:boot-progress', listener)

    return () => ipcRenderer.removeListener('agrippa:boot-progress', listener)
  },
  // First-launch bootstrap progress -- emitted by the install.ps1 stage
  // runner in main.ts (apps/desktop/electron/bootstrap-runner.ts).
  // Renderer's install overlay subscribes to live events and queries the
  // current snapshot via getBootstrapState() to recover after a devtools
  // reload mid-bootstrap.
  getBootstrapState: () => ipcRenderer.invoke('agrippa:bootstrap:get'),
  continueBootstrapLocal: () => ipcRenderer.invoke('agrippa:bootstrap:continue-local'),
  recycleBackend: profile => ipcRenderer.invoke('agrippa:backend:recycle', profile),
  resetBootstrap: () => ipcRenderer.invoke('agrippa:bootstrap:reset'),
  repairBootstrap: () => ipcRenderer.invoke('agrippa:bootstrap:repair'),
  cancelBootstrap: () => ipcRenderer.invoke('agrippa:bootstrap:cancel'),
  onBootstrapEvent: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('agrippa:bootstrap:event', listener)

    return () => ipcRenderer.removeListener('agrippa:bootstrap:event', listener)
  },
  getVersion: () => ipcRenderer.invoke('agrippa:version'),
  relaunchApp: () => ipcRenderer.invoke('agrippa:app:relaunch'),
  getMachineProfile: () => ipcRenderer.invoke('agrippa:machine:profile'),
  getRemoteDisplayReason: () => ipcRenderer.invoke('agrippa:get-remote-display-reason'),
  uninstall: {
    summary: () => ipcRenderer.invoke('agrippa:uninstall:summary'),
    run: mode => ipcRenderer.invoke('agrippa:uninstall:run', { mode })
  },
  updates: {
    check: opts => ipcRenderer.invoke('agrippa:updates:check', opts),
    apply: opts => ipcRenderer.invoke('agrippa:updates:apply', opts),
    getBranch: () => ipcRenderer.invoke('agrippa:updates:branch:get'),
    setBranch: name => ipcRenderer.invoke('agrippa:updates:branch:set', name),
    onProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('agrippa:updates:progress', listener)

      return () => ipcRenderer.removeListener('agrippa:updates:progress', listener)
    }
  },
  themes: {
    fetchMarketplace: id => ipcRenderer.invoke('agrippa:vscode-theme:fetch', id),
    searchMarketplace: query => ipcRenderer.invoke('agrippa:vscode-theme:search', query)
  },
  // Find-in-page (Ctrl/Cmd+F): delegates to Electron's
  // webContents.findInPage on the IPC sender's window so a Cmd+F pressed
  // in a secondary session window searches THAT window, not the primary.
  // `onFoundInPage` returns the unsubscribe fn; the renderer wires it via
  // `initFindInPageListener` in store/find-in-page.ts and tears it down
  // when the FindBar unmounts.
  findInPage: (query, options) => ipcRenderer.invoke('agrippa:find-in-page', query, options),
  stopFindInPage: () => ipcRenderer.invoke('agrippa:stop-find-in-page'),
  onFoundInPage: callback => {
    const listener = (_event, result) => callback(result)
    ipcRenderer.on('agrippa:found-in-page', listener)

    return () => ipcRenderer.removeListener('agrippa:found-in-page', listener)
  },
  // Main-process `before-input-event` forwards Ctrl/Cmd+F here so renderer
  // can open the FindBar even when the GTK compositor has already grabbed
  // the chord at the windowing layer (#81727).
  onOpenFindBarRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('agrippa:open-find-bar', listener)

    return () => ipcRenderer.removeListener('agrippa:open-find-bar', listener)
  }
})
