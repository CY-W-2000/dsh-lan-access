/**
 * dsh-lan-access — Client half, settings page v4.
 *
 * v4 adds the chat-window expiry presets (state.chat.expiresAt / expired) and
 * the workspace selector (state.chat.selectedWorkspaceId / workspace /
 * defaultWorkspace / workspaces). Both live on the chat-only card and use the
 * same one-field POST / polling / read-only plumbing as v3.
 *
 * Settings → 局域网访问 / LAN access. Every control applies immediately:
 * there is no Save button. The only interruptions are two blocking security
 * warnings for the risky opt-outs (passwordless LAN share, token-free chat);
 * the other interactions POST directly. Each interaction POSTs only the
 * fields it owns and adopts the state returned by the Host half on the same
 * origin:
 *
 *   GET  /dsh-lan/api/state                    -> { ok:true, state }
 *   POST /dsh-lan/api/update  (JSON partial)   -> { ok:true, state }
 *                                               | { ok:false, error:{code,message} }
 *
 * Partial POST bodies implemented per control:
 *   网络端口 switch        { portEnabled: boolean }   start/stop the localhost listener
 *   局域网分享 switch      { lanShared: boolean }     rebind the listener to 0.0.0.0
 *   网络端口 input         { port: number }           applied on blur / Enter
 *   密码模式 密码保护      { passwordless: false }    only when a password exists
 *   密码模式 不设置密码    { passwordless: true }     after the blocking security warning
 *   访问密码 apply button  { password: string }       explicit "set/change password" button
 *   访问密码 clear button  { password: '' }           clears the stored password
 *   过期时间 chips         { expiresAt: number|null } 10 min / 20 min / 1 h / 1 day / never
 *   过期时间 input         { expiresAt: number|null } custom value, applied on change (debounced)
 *   仅对话窗口 switch      { chatEnabled: boolean }   start/stop the chat-only listener
 *   对话端口 input         { chatPort: number }       applied on blur / Enter
 *   轮换 Token button      { rotateChatToken: true }
 *   需要访问 Token on      { chatTokenRequired: true }
 *   需要访问 Token off     { chatTokenRequired: false } after the blocking security warning
 *   对话窗口 生效时间 chips  { chatExpiresAt: number|null } 10 min / 20 min / 1 h / 1 day / never
 *   对话窗口 生效时间 input  { chatExpiresAt: number|null } custom value, applied on change (debounced)
 *   工作区 select          { chatWorkspaceId: string|null } '' selects the default workspace
 *
 * Omitted fields mean "unchanged" on the Host side. After every POST the
 * returned state is adopted. GET state is polled every ~5s for live status
 * (and right after each action). The page never throws during render; a
 * throwing slot entry would blank the settings shell.
 *
 * Plain-JS module-table consumer: only `require('react')` is used, no build
 * step and no Harness package imports. All styles are rendered as a <style>
 * child of the page element (dslla- prefix, only --dsw-alias-* theme tokens
 * and color-mix() tints), so unmounting the page removes them with it.
 */

window.__ModuleLoader__.load({
  id: 'dsh-lan-access',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const STATE_URL = '/dsh-lan/api/state';
    const UPDATE_URL = '/dsh-lan/api/update';
    const POLL_MS = 5000;
    const FOLLOW_UP_POLL_MS = 500;
    const REQUEST_TIMEOUT_MS = 15000;
    const FLASH_MS = 2200;
    const COPY_MS = 1600;
    const EXPIRY_DEBOUNCE_MS = 650;
    const EXPIRY_PRESET_TOLERANCE = 0.2;
    const PASSWORD_MIN_LENGTH = 4;
    const PORT_MIN = 1;
    const PORT_MAX = 65535;

    /** Quick expiry chips: durations POSTed immediately from the click time. */
    const EXPIRY_PRESETS = [
      { key: 'expiry10m', ms: 10 * 60 * 1000 },
      { key: 'expiry20m', ms: 20 * 60 * 1000 },
      { key: 'expiry1h', ms: 60 * 60 * 1000 },
      { key: 'expiry1d', ms: 24 * 60 * 60 * 1000 },
    ];

    /**
     * Content for the two blocking security warnings. These are the only two
     * risky toggles in the page; everything else applies without a dialog.
     */
    const DIALOG_CONTENT = {
      passwordless: {
        titleKey: 'warnPasswordlessTitle',
        descKey: 'warnPasswordlessDesc',
        riskKeys: [
          'warnPasswordlessRiskAccess',
          'warnPasswordlessRiskFiles',
          'warnPasswordlessRiskCommands',
          'warnPasswordlessRiskQuota',
        ],
        scopeKey: 'warnPasswordlessScope',
        confirmKey: 'warnPasswordlessConfirm',
      },
      chatToken: {
        titleKey: 'warnChatTokenTitle',
        descKey: 'warnChatTokenDesc',
        riskKeys: [
          'warnChatTokenRiskConversations',
          'warnChatTokenRiskTools',
          'warnChatTokenRiskHistory',
        ],
        scopeKey: 'warnChatTokenScope',
        confirmKey: 'warnChatTokenConfirm',
      },
    };

    /* ------------------------------------------------------------------ */
    /* Locale dictionaries (zh + en must carry exactly the same key set).  */
    /* ------------------------------------------------------------------ */

    const DICT_ZH = {
      nav: '局域网访问',
      title: '局域网访问',
      intro: '把 Harness 开放到本机或局域网，并为其他 Agent 提供一个只有对话的窗口。所有开关和输入都即时生效，无需保存。',
      readOnlyNotice: '只读模式：此页面是通过局域网网关打开的，无法在这里修改设置。请在本机打开 Harness 进行修改。',

      networkTitle: '网络端口',
      networkPort: '网络端口',
      networkPortDesc: '在本机 127.0.0.1 上监听 Harness，仅本机可以访问，不需要密码。',
      networkPortHint: '网络端口只绑定回环地址；要让局域网内的设备访问，请打开下面的“局域网分享”。',
      status: '状态',
      statusListening: '正在监听',
      statusEnabledNotListening: '已启用，但未在监听',
      statusDisabled: '已关闭',
      activePort: '活动端口',
      bindLoopback: '仅本机（127.0.0.1）',
      bindAny: '局域网（0.0.0.0）',
      localUrlLabel: '本机地址',
      localUrlNone: '开启网络端口后，这里会显示本机访问地址',
      port: '端口',
      portDesc: '监听端口（1–65535）。修改后立即重新启动监听。',
      portPlaceholder: '8090',
      lastError: '最近错误',

      lanTitle: '局域网分享',
      lanSwitch: '局域网分享',
      lanDesc: '把同一个端口绑定到 0.0.0.0，让局域网内的其他设备也能打开 Harness。默认需要访问密码，也可以选择不设密码（不推荐）。',
      lanSharedOn: '已共享',
      lanUrlsTitle: '局域网地址',
      lanUrlsEmpty: '未检测到可用的局域网地址',
      lanUrlsOff: '开启局域网分享后，这里会显示局域网访问地址。',
      passwordTitle: '访问密码',
      passwordSet: '已设置密码',
      passwordNotSet: '未设置密码',
      passwordDesc: '局域网设备登录 Harness 时使用的密码，不会在此显示。',
      passwordModeLabel: '密码保护方式',
      modePassword: '密码保护',
      modePasswordless: '不设置密码',
      passwordlessTag: '无需密码',
      passwordlessHint: '不设置密码时，任何能连到该端口的设备都可以直接进入 DSH，无需验证。',
      passwordlessBanner: '当前没有密码保护：同一网络内任何能访问该端口的设备都能直接进入 DSH，读写文件、执行命令并消耗账号额度。仅限完全可信的局域网使用。',
      passwordlessNeedsPassword: '当前还没有可用的密码。请先设置访问密码，再切换回密码保护。',
      setPassword: '设置密码',
      changePassword: '修改密码',
      cancel: '取消',
      newPasswordLabel: '新密码',
      confirmPasswordLabel: '确认密码',
      passwordApply: '应用密码',
      passwordMismatch: '两次输入的密码不一致。',
      passwordShort: '密码至少需要 4 个字符。',
      passwordRequired: '密码不能为空。',
      clearPassword: '清除密码',
      clearPasswordHint: '清除后，局域网设备将无法再登录。',
      expiryTitle: '过期时间',
      expiryDesc: '到期后局域网分享立即失效（仅对局域网分享生效）。留空表示永不过期。',
      expiryPlaceholder: '留空 = 永不过期',
      expiryHint: '修改后立即生效。',
      expiryQuickLabel: '快捷过期时间',
      expiry10m: '10分钟',
      expiry20m: '20分钟',
      expiry1h: '1小时',
      expiry1d: '1天',
      expiryCustom: '自定义',
      expiryCustomLabel: '自定义过期时间',
      neverExpires: '永不过期',
      expired: '已过期',
      remainDh: '剩余 {d} 天 {h} 小时 {m} 分',
      remainHms: '剩余 {h} 小时 {m} 分 {s} 秒',
      remainMs: '剩余 {m} 分 {s} 秒',

      chatTitle: '仅对话窗口',
      chatSwitch: '仅对话窗口',
      chatDesc: '在独立端口上提供一个只能对话的窗口，其他 Agent 可以通过 Token 连接进来。',
      chatPort: '对话端口',
      chatPortDesc: '仅对话窗口监听的端口（1–65535）。修改后立即重启该窗口。',
      chatUrlsTitle: '局域网地址',
      chatUrlsOff: '开启仅对话窗口后，这里会显示可用地址。',
      chatUrlsEmpty: '未检测到可用的局域网地址',
      chatTokenTitle: '连接 Token',
      chatTokenDesc: '其他 Agent 使用这个 Token 连接到对话窗口。',
      chatTokenHidden: 'Token 仅在宿主页面可见。',
      chatTokenRequired: '需要访问 Token',
      chatTokenRequiredDesc: '开启时，其他 Agent 必须携带 Token 才能连接对话窗口。',
      chatTokenRequiredHint: '已关闭：任何能访问该端口的设备都能直接对话，无需 Token。',
      chatNoTokenTag: '无需 Token',
      chatTokenlessDesc: '当前不需要 Token；下方连接指示已省略 Authorization 头。',
      chatTokenlessNote: '任何能访问该端口的设备都可以直接使用对话窗口。重新打开“需要访问 Token”即可恢复保护。',
      chatTokenlessBanner: '当前无需 Token：任何能访问该对话端口的设备都可以创建对话、消耗模型额度，并触发主机工具或审批请求。仅限完全可信的网络使用。',
      chatTokenlessInstructionNote: '连接指示已省略 Authorization 头，因为当前无需 Token。',
      chatRotateDisabledHint: '无需 Token 时无法轮换 Token。',
      reveal: '显示',
      hide: '隐藏',
      copyToken: '复制 Token',
      rotateToken: '轮换 Token',
      rotateHint: '轮换后旧链接立即失效。',
      instructionTitle: '连接指示',
      instructionDesc: '把这段指示发给其他 Agent，它们就能连接到这个对话窗口。',
      instructionHidden: '连接指示仅在宿主页面可见。',
      copyInstruction: '复制连接指示',
      openChat: '打开对话窗口',
      sessionCount: '会话数',
      sessionCountDesc: '仅对话窗口中当前打开的会话数量。',
      chatExpiryTitle: '生效时间',
      chatExpiryDesc: '仅对话窗口到期后，访问会被拒绝（只影响仅对话窗口）。留空表示永不过期。',
      chatExpiryQuickLabel: '快捷生效时间',
      chatExpiryPlaceholder: '留空 = 永不过期',
      chatExpiryHint: '修改后立即生效。',
      chatExpiredBanner: '对话窗口已过期，访问会被拒绝，请调整生效时间或选择永不过期',
      workspaceTitle: '默认工作区',
      workspaceSelectTitle: '工作区',
      workspaceSelectDesc: '选择新会话创建的位置。已有会话不会被接管。',
      workspaceEffective: '实际目标：{title}',
      workspaceTargetMissing: '未找到可用的目标工作区，仅对话窗口可能无法创建会话。',
      workspaceUntitled: '未命名工作区',
      chatAgentNote: '其他 Agent 通过上方“复制连接指示”获得的说明接入；Token 和连接指示只在宿主页面显示。',

      copy: '复制',
      copied: '已复制',
      copyFailed: '复制失败',
      applying: '应用中…',
      applied: '已应用',
      applyFailed: '操作失败',
      unknownError: '未知错误',
      loading: '正在读取当前状态…',
      loadFailed: '读取状态失败',
      retry: '重试',
      refresh: '刷新',
      autoRefresh: '每 5 秒自动刷新',
      lastUpdated: '更新于 {time}',
      staleWarning: '状态刷新失败，显示的是上次读取的数据。',
      firewallHint: '局域网设备访问时，可能需要在主机防火墙中放行该端口。',

      errPort: '端口必须是 1 到 65535 之间的整数。',
      errExpiry: '请输入有效的日期时间。',
      errExpiryPassed: '过期时间必须晚于当前时间。',
      errReadOnly: '只读模式：无法在此页面修改设置。',
      errPasswordRequired: '请先设置访问密码，再开启局域网分享。',
      errPortInUse: '端口被占用或无法监听，请换一个端口。',
      errPortConflict: '网络端口与对话端口不能相同，请修改其中一个。',
      errInvalidPassword: '密码无效。',
      errInvalidWorkspace: '所选工作区不存在或当前不可用，请重新选择。',
      errNetwork: '无法连接到服务器。',
      errTimeout: '请求超时，请重试。',

      warnPasswordlessTitle: '确定要关闭密码保护吗？',
      warnPasswordlessDesc: '不设置密码后，任何能连到该端口的设备打开 DSH 时都不需要验证，并会和你在同一批会话中操作。',
      warnPasswordlessRiskAccess: '直接进入 DSH，查看并使用你的全部会话',
      warnPasswordlessRiskFiles: '读写工作区文件、上传或下载数据',
      warnPasswordlessRiskCommands: '执行命令、调用工具并触发审批请求',
      warnPasswordlessRiskQuota: '消耗你的账号额度、模型额度和网络流量',
      warnPasswordlessScope: '只有在完全可信的局域网（例如家中仅自己使用的网络）中才建议关闭密码保护。',
      warnPasswordlessConfirm: '仍然不设密码',
      warnChatTokenTitle: '确定要关闭访问 Token 吗？',
      warnChatTokenDesc: '关闭后，任何能访问该对话端口的设备都可以直接打开仅对话窗口并开始对话。',
      warnChatTokenRiskConversations: '创建对话并消耗模型额度',
      warnChatTokenRiskTools: '触发主机工具与审批请求',
      warnChatTokenRiskHistory: '读取该窗口中其他人的对话内容',
      warnChatTokenScope: '只有在完全可信的网络（例如仅自己使用的内网）中才建议关闭访问 Token。',
      warnChatTokenConfirm: '仍然关闭 Token',
    };

    const DICT_EN = {
      nav: 'LAN access',
      title: 'LAN access',
      intro: 'Open Harness to this machine or your local network, and give other agents a chat-only window. Every switch and input applies immediately — no Save needed.',
      readOnlyNotice: 'Read-only: this page was opened through the LAN gateway, so settings cannot be changed here. Open Harness on the host machine to edit them.',

      networkTitle: 'Network port',
      networkPort: 'Network port',
      networkPortDesc: 'Listen on 127.0.0.1 so this machine can open Harness. No password is needed.',
      networkPortHint: 'The network port binds loopback only. To let LAN devices in, turn on LAN sharing below.',
      status: 'Status',
      statusListening: 'Listening',
      statusEnabledNotListening: 'Enabled but not listening',
      statusDisabled: 'Turned off',
      activePort: 'Active port',
      bindLoopback: 'Local only (127.0.0.1)',
      bindAny: 'LAN (0.0.0.0)',
      localUrlLabel: 'Local address',
      localUrlNone: 'Turn on the network port to see the local address',
      port: 'Port',
      portDesc: 'Listening port (1–65535). Changing it restarts the listener immediately.',
      portPlaceholder: '8090',
      lastError: 'Last error',

      lanTitle: 'LAN sharing',
      lanSwitch: 'LAN sharing',
      lanDesc: 'Bind the same port to 0.0.0.0 so other devices on your local network can open Harness. An access password is required by default; you can also run without one (not recommended).',
      lanSharedOn: 'Shared',
      lanUrlsTitle: 'LAN addresses',
      lanUrlsEmpty: 'No LAN address detected',
      lanUrlsOff: 'LAN addresses appear here once LAN sharing is on.',
      passwordTitle: 'Access password',
      passwordSet: 'Password is set',
      passwordNotSet: 'No password set',
      passwordDesc: 'The password LAN devices use to sign in to Harness. It is never shown here.',
      passwordModeLabel: 'Password protection mode',
      modePassword: 'Password protected',
      modePasswordless: 'No password',
      passwordlessTag: 'No password',
      passwordlessHint: 'With no password, any device that can reach this port opens DSH directly with no verification.',
      passwordlessBanner: 'No password protection: any device on this network that can reach this port can open DSH directly — read and write files, run commands, and use account quota. Use this only on a fully trusted LAN.',
      passwordlessNeedsPassword: 'No password is set yet. Set an access password below first, then switch back to password protection.',
      setPassword: 'Set password',
      changePassword: 'Change password',
      cancel: 'Cancel',
      newPasswordLabel: 'New password',
      confirmPasswordLabel: 'Confirm password',
      passwordApply: 'Apply password',
      passwordMismatch: 'The passwords do not match.',
      passwordShort: 'The password must be at least 4 characters.',
      passwordRequired: 'The password cannot be empty.',
      clearPassword: 'Clear password',
      clearPasswordHint: 'LAN devices will no longer be able to sign in after clearing it.',
      expiryTitle: 'Expiry',
      expiryDesc: 'LAN sharing stops at this time (it only applies to LAN sharing). Leave blank to never expire.',
      expiryPlaceholder: 'Blank = never expires',
      expiryHint: 'Applies immediately.',
      expiryQuickLabel: 'Expiry presets',
      expiry10m: '10 min',
      expiry20m: '20 min',
      expiry1h: '1 hour',
      expiry1d: '1 day',
      expiryCustom: 'Custom',
      expiryCustomLabel: 'Custom expiry time',
      neverExpires: 'Never expires',
      expired: 'Expired',
      remainDh: '{d}d {h}h {m}m remaining',
      remainHms: '{h}h {m}m {s}s remaining',
      remainMs: '{m}m {s}s remaining',

      chatTitle: 'Chat-only window',
      chatSwitch: 'Chat-only window',
      chatDesc: 'Serve a chat-only window on its own port. Other agents connect to it with a token.',
      chatPort: 'Chat port',
      chatPortDesc: 'Port the chat-only window listens on (1–65535). Changing it restarts that window immediately.',
      chatUrlsTitle: 'LAN addresses',
      chatUrlsOff: 'Addresses appear here once the chat-only window is on.',
      chatUrlsEmpty: 'No LAN address detected',
      chatTokenTitle: 'Connection token',
      chatTokenDesc: 'Other agents use this token to connect to the chat-only window.',
      chatTokenHidden: 'The token is only visible on the host machine.',
      chatTokenRequired: 'Access token required',
      chatTokenRequiredDesc: 'When on, other agents must present the token to connect to the chat window.',
      chatTokenRequiredHint: 'Off: any device that can reach this port can chat without a token.',
      chatNoTokenTag: 'No token needed',
      chatTokenlessDesc: 'No token is required; the connection instruction below omits the Authorization header.',
      chatTokenlessNote: 'Any device that can reach this port can use the chat window. Turn "Access token required" back on to restore protection.',
      chatTokenlessBanner: 'No token required: any device that can reach the chat port can start conversations, consume model quota, and trigger host tools or approval prompts. Use this only on a fully trusted network.',
      chatTokenlessInstructionNote: 'The connection instruction omits the Authorization header because no token is required.',
      chatRotateDisabledHint: 'Rotating is unavailable while no token is required.',
      reveal: 'Show',
      hide: 'Hide',
      copyToken: 'Copy token',
      rotateToken: 'Rotate token',
      rotateHint: 'Old links stop working after rotating.',
      instructionTitle: 'Connection instruction',
      instructionDesc: 'Send this instruction to other agents so they can connect to the chat-only window.',
      instructionHidden: 'The connection instruction is only visible on the host machine.',
      copyInstruction: 'Copy instruction',
      openChat: 'Open chat-only window',
      sessionCount: 'Sessions',
      sessionCountDesc: 'Number of sessions currently open in the chat-only window.',
      chatExpiryTitle: 'Expiry',
      chatExpiryDesc: 'The chat-only window is rejected after this time (this only affects the chat window). Leave blank to never expire.',
      chatExpiryQuickLabel: 'Expiry presets',
      chatExpiryPlaceholder: 'Blank = never expires',
      chatExpiryHint: 'Applies immediately.',
      chatExpiredBanner: 'The chat-only window has expired and access is rejected. Adjust the expiry time or choose never expires.',
      workspaceTitle: 'Default workspace',
      workspaceSelectTitle: 'Workspace',
      workspaceSelectDesc: 'Choose where new conversations are created. Existing sessions are never taken over.',
      workspaceEffective: 'Effective target: {title}',
      workspaceTargetMissing: 'No usable target workspace found; the chat-only window may not be able to start conversations.',
      workspaceUntitled: 'Untitled workspace',
      chatAgentNote: 'Other agents connect with the instruction copied above. The token and instruction are only shown on the host machine.',

      copy: 'Copy',
      copied: 'Copied',
      copyFailed: 'Copy failed',
      applying: 'Applying…',
      applied: 'Applied',
      applyFailed: 'Action failed',
      unknownError: 'Unknown error',
      loading: 'Loading current status…',
      loadFailed: 'Could not load status',
      retry: 'Retry',
      refresh: 'Refresh',
      autoRefresh: 'Refreshes every 5 seconds',
      lastUpdated: 'Updated at {time}',
      staleWarning: 'Status refresh failed; showing the last data read.',
      firewallHint: 'LAN devices may need this port allowed in the host firewall.',

      errPort: 'Port must be an integer between 1 and 65535.',
      errExpiry: 'Enter a valid date and time.',
      errExpiryPassed: 'The expiry time must be in the future.',
      errReadOnly: 'Read-only: settings cannot be changed on this page.',
      errPasswordRequired: 'Set an access password before turning on LAN sharing.',
      errPortInUse: 'The port is busy or cannot be bound. Choose another port.',
      errPortConflict: 'The network port and chat port must differ. Change one of them.',
      errInvalidPassword: 'The password is invalid.',
      errInvalidWorkspace: 'The selected workspace does not exist or is unavailable. Choose another one.',
      errNetwork: 'Could not reach the server.',
      errTimeout: 'The request timed out. Try again.',

      warnPasswordlessTitle: 'Turn off password protection?',
      warnPasswordlessDesc: 'Without a password, any device that can reach this port opens DSH with no verification and works in the same sessions as you.',
      warnPasswordlessRiskAccess: 'Open DSH directly and see all of your sessions',
      warnPasswordlessRiskFiles: 'Read and write workspace files and transfer data',
      warnPasswordlessRiskCommands: 'Run commands, call tools, and answer approval prompts',
      warnPasswordlessRiskQuota: 'Use your account, model quota, and network bandwidth',
      warnPasswordlessScope: 'Only turn off password protection on a LAN you fully trust, such as a home network used only by you.',
      warnPasswordlessConfirm: 'Continue without a password',
      warnChatTokenTitle: 'Turn off the access token?',
      warnChatTokenDesc: 'Without a token, any device that can reach the chat port can open the chat-only window and start conversations.',
      warnChatTokenRiskConversations: 'Start conversations and consume model quota',
      warnChatTokenRiskTools: 'Trigger host tools and approval prompts',
      warnChatTokenRiskHistory: 'Read other conversations in that window',
      warnChatTokenScope: 'Only turn off the access token on a network you fully trust, such as a private network used only by you.',
      warnChatTokenConfirm: 'Continue without a token',
    };

    /* ------------------------------------------------------------------ */
    /* Styles. Only --dsw-alias-* theme tokens and color-mix() tints of    */
    /* those tokens are used. Every class carries the dslla- prefix.       */
    /* ------------------------------------------------------------------ */

    const STYLES = `
.dslla-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  max-width: 760px;
  box-sizing: border-box;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dslla-head { display: flex; flex-direction: column; gap: 4px; padding: 0 2px; }
.dslla-title { margin: 0; font-size: 15px; line-height: 24px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dslla-intro { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dslla-card {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}
.dslla-card-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 14px 18px 4px;
}
.dslla-card-title { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dslla-flash {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-success-primary);
}
.dslla-rows { display: flex; flex-direction: column; }
.dslla-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 20px;
  padding: 12px 18px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dslla-rows > .dslla-row:first-child { border-top: none; }
.dslla-card-note {
  padding: 10px 18px 14px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.dslla-row-text { display: flex; flex-direction: column; gap: 2px; flex: 1 1 240px; min-width: 0; }
.dslla-row-title { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dslla-row-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dslla-row-control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
}
.dslla-field-error { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.dslla-field-hint { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dslla-subrow {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 18px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 55%, transparent);
}
.dslla-fields { display: flex; flex-wrap: wrap; gap: 12px; }
.dslla-field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 200px; max-width: 300px; min-width: 0; }
.dslla-field-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dslla-input {
  box-sizing: border-box;
  width: 100%;
  height: 30px;
  padding: 4px 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
}
.dslla-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-color: var(--dsw-alias-brand-primary); }
.dslla-input:disabled { opacity: 0.55; cursor: not-allowed; }
.dslla-input-num { width: 120px; }
.dslla-input-date { width: 210px; }
.dslla-select { width: 280px; max-width: 100%; padding-right: 24px; cursor: pointer; }
.dslla-select:disabled { cursor: not-allowed; }
.dslla-inline { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px; justify-content: flex-end; min-width: 0; }
.dslla-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; min-width: 0; max-width: 100%; }
.dslla-password-control { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; min-width: 0; }
.dslla-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.dslla-tag-ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.dslla-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
}
.dslla-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
.dslla-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dslla-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.dslla-btn-sm { height: 24px; padding: 0 8px; font-size: 11px; line-height: 16px; }
.dslla-btn-active {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.dslla-btn-link { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); }
.dslla-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
  width: 36px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.dslla-switch[aria-checked="true"] { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-brand-primary); }
.dslla-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dslla-switch:disabled { opacity: 0.5; cursor: not-allowed; }
.dslla-switch-thumb {
  position: absolute;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--dsw-alias-label-secondary);
  transition: transform 0.15s ease, background 0.15s ease;
}
.dslla-switch[aria-checked="true"] .dslla-switch-thumb { transform: translateX(16px); background: var(--dsw-alias-bg-base); }
.dslla-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); }
.dslla-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary); }
.dslla-dot-ok { background: var(--dsw-alias-state-success-primary); }
.dslla-dot-warn { background: var(--dsw-alias-state-warn-primary); }
.dslla-pending { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dslla-spinner {
  width: 12px;
  height: 12px;
  flex: none;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--dsw-alias-label-secondary) 35%, transparent);
  border-top-color: var(--dsw-alias-brand-primary);
  animation: dslla-spin 0.7s linear infinite;
}
.dslla-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
.dslla-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: var(--dsw-alias-label-primary); }
.dslla-token { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); word-break: break-all; }
.dslla-token-row { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 8px; min-width: 0; }
.dslla-url-list { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; min-width: 0; max-width: 100%; }
.dslla-url { display: flex; align-items: center; gap: 8px; min-width: 0; max-width: 100%; }
.dslla-url-link {
  color: var(--dsw-alias-brand-primary);
  text-decoration: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dslla-url-link:hover { text-decoration: underline; }
.dslla-url-link:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dslla-pre {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 168px;
  overflow: auto;
}
.dslla-expiry-sub { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dslla-expiry-warn { color: var(--dsw-alias-state-warn-primary); }
.dslla-workspace-title { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); }
.dslla-workspace-path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); word-break: break-all; text-align: right; }
.dslla-footer { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 0 2px; }
.dslla-footer-note { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dslla-banner {
  padding: 10px 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.dslla-banner-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-2));
}
.dslla-banner-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-state-error-primary);
}
.dslla-card-banner { padding: 10px 18px 0; }
.dslla-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.dslla-seg {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
}
.dslla-seg:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.dslla-seg:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dslla-seg:disabled { opacity: 0.5; cursor: not-allowed; }
.dslla-seg[aria-checked="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.dslla-chips { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 6px; min-width: 0; }
.dslla-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
}
.dslla-chip:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); }
.dslla-chip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dslla-chip:disabled { opacity: 0.5; cursor: not-allowed; }
.dslla-chip[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.dslla-btn-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-state-error-primary);
}
.dslla-btn-danger:hover:not(:disabled) { border-color: var(--dsw-alias-state-error-primary); }
.dslla-dialog {
  width: 100%;
  max-width: 480px;
  max-height: calc(100vh - 32px);
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
}
.dslla-dialog[open] {
  position: fixed;
  inset: 0;
  margin: auto;
  height: fit-content;
  z-index: 2147483000;
}
.dslla-dialog::backdrop {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 42%, transparent);
}
.dslla-modal {
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  max-height: calc(100vh - 32px);
  overflow: auto;
  padding: 18px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 16px 40px color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent);
}
.dslla-modal-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--dsw-alias-state-error-primary); }
.dslla-modal-head { display: flex; flex-direction: column; gap: 6px; }
.dslla-modal-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dslla-modal-risks {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.dslla-modal-scope { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dslla-modal-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding-top: 4px; }
.dslla-load-body { display: flex; flex-direction: column; gap: 10px; padding: 0 18px 16px; }
.dslla-loading { padding: 16px 18px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
@keyframes dslla-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .dslla-switch, .dslla-switch-thumb, .dslla-spinner { transition: none; animation: none; }
}
`;

    /* ------------------------------------------------------------------ */
    /* Small pure helpers (no network, no React).                          */
    /* ------------------------------------------------------------------ */

    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function isNonEmptyString(value) {
      return typeof value === 'string' && value !== '';
    }

    function messageOf(error) {
      if (error !== null && typeof error === 'object' && typeof error.message === 'string' && error.message !== '') {
        return error.message;
      }
      return String(error);
    }

    function hostErrorMessage(data) {
      if (isObject(data) && isObject(data.error) && typeof data.error.message === 'string' && data.error.message !== '') {
        return data.error.message;
      }
      return '';
    }

    function describeFailure(response, data) {
      const hostMessage = hostErrorMessage(data);
      if (hostMessage !== '') return hostMessage;
      const status = response !== null && typeof response.status === 'number' ? response.status : 0;
      const statusText = response !== null && typeof response.statusText === 'string' ? response.statusText : '';
      const suffix = statusText !== '' ? ' ' + statusText : '';
      return status > 0 ? 'HTTP ' + status + suffix : 'network error';
    }

    async function readJson(response) {
      try {
        return await response.json();
      } catch (error) {
        return null;
      }
    }

    function pad2(value) {
      return value < 10 ? '0' + value : String(value);
    }

    /** epoch ms -> local `YYYY-MM-DDTHH:mm` (minute precision) for datetime-local. */
    function toLocalInput(epochMs) {
      if (typeof epochMs !== 'number' || !isFinite(epochMs)) return '';
      const date = new Date(epochMs);
      if (isNaN(date.getTime())) return '';
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + 'T' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }

    /** datetime-local string -> epoch ms, or null for empty/invalid. */
    function fromLocalInput(value) {
      if (typeof value !== 'string' || value.trim() === '') return null;
      const time = new Date(value).getTime();
      return isFinite(time) ? time : null;
    }

    /** Local HH:mm:ss for the "updated at" footer. */
    function formatClock(epochMs) {
      if (typeof epochMs !== 'number' || !isFinite(epochMs)) return '';
      const date = new Date(epochMs);
      if (isNaN(date.getTime())) return '';
      return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
    }

    /** Countdown copy for a future epoch value; null once it has passed. */
    function countdownText(epochMs, t) {
      const diff = epochMs - Date.now();
      if (diff <= 0) return null;
      const totalSeconds = Math.floor(diff / 1000);
      const days = Math.floor(totalSeconds / 86400);
      const hours = Math.floor((totalSeconds % 86400) / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      if (days > 0) return t('remainDh', { d: days, h: hours, m: minutes });
      if (hours > 0) return t('remainHms', { h: hours, m: minutes, s: seconds });
      return t('remainMs', { m: minutes, s: seconds });
    }

    /**
     * Which expiry chip matches the current state: 'never' for null, a preset
     * key when the remaining time is within ±20% of that duration, otherwise
     * 'custom' (the datetime-local input is the editing surface).
     */
    function expiryPresetKey(expiresAt, now) {
      if (expiresAt === null || expiresAt === undefined) return 'never';
      if (typeof expiresAt !== 'number' || !isFinite(expiresAt)) return 'custom';
      const reference = typeof now === 'number' && isFinite(now) ? now : Date.now();
      const remaining = expiresAt - reference;
      for (let index = 0; index < EXPIRY_PRESETS.length; index += 1) {
        const preset = EXPIRY_PRESETS[index];
        if (Math.abs(remaining - preset.ms) <= preset.ms * EXPIRY_PRESET_TOLERANCE) return preset.key;
      }
      return 'custom';
    }

    /** The documented `http(s)://<lan-ip>:<chatPort>/?token=...` window URL. */
    function chatWindowUrl(chat) {
      if (!isObject(chat)) return null;
      if (chat.listening !== true) return null;
      const token = isNonEmptyString(chat.token) ? chat.token : null;
      if (token === null) return null;
      const urls = Array.isArray(chat.urls) ? chat.urls.filter(isNonEmptyString) : [];
      if (urls.length === 0) return null;
      const base = urls[0];
      const root = base.charAt(base.length - 1) === '/' ? base : base + '/';
      const separator = root.indexOf('?') >= 0 ? '&' : '?';
      return root + separator + 'token=' + encodeURIComponent(token);
    }

    function isValidPort(value) {
      return typeof value === 'number' && isFinite(value) && Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX;
    }

    /** A rejected request: carries the Host error code so the page can localize it. */
    function apiFailure(response, data) {
      const status = response !== null && typeof response.status === 'number' ? response.status : 0;
      let code = 'http-error';
      let message = '';
      if (isObject(data) && isObject(data.error)) {
        if (isNonEmptyString(data.error.code)) code = data.error.code;
        if (isNonEmptyString(data.error.message)) message = data.error.message;
      }
      if (message === '') message = describeFailure(response, data);
      const error = new Error(message);
      error.code = code;
      error.status = status;
      return error;
    }

    /** Localized inline error copy for one failed POST/GET. */
    function errorText(error, t) {
      if (error !== null && typeof error === 'object') {
        const code = isNonEmptyString(error.code) ? error.code : '';
        if (code === 'read-only' || error.status === 403) return t('errReadOnly');
        if (code === 'password-required') return t('errPasswordRequired');
        if (code === 'invalid-port') return t('errPort');
        if (code === 'expiry-passed') return t('errExpiryPassed');
        if (code === 'invalid-expiry') return t('errExpiry');
        if (code === 'listen-failed' || code === 'port-in-use' || code === 'eaddrinuse') return t('errPortInUse');
        if (code === 'port-conflict') return t('errPortConflict');
        if (code === 'invalid-password') return t('errInvalidPassword');
        if (code === 'invalid-workspace') return t('errInvalidWorkspace');
        if (code === 'network') return t('errNetwork');
        if (code === 'timeout') return t('errTimeout');
        const message = isNonEmptyString(error.message) ? error.message : '';
        if (message !== '') return message;
      }
      const text = messageOf(error);
      return text !== '' ? text : t('applyFailed');
    }

    /* ------------------------------------------------------------------ */
    /* Same-origin API helpers.                                           */
    /* ------------------------------------------------------------------ */

    async function requestJson(url, options) {
      let controller = null;
      let timer = null;
      if (typeof AbortController === 'function') {
        controller = new AbortController();
        timer = setTimeout(function abortRequest() {
          try {
            controller.abort();
          } catch (error) {
            // Already settled.
          }
        }, REQUEST_TIMEOUT_MS);
      }
      let response;
      try {
        response = await fetch(url, Object.assign({
          credentials: 'include',
          cache: 'no-store',
          headers: { accept: 'application/json' },
          signal: controller !== null ? controller.signal : undefined,
        }, options));
      } catch (error) {
        if (timer !== null) clearTimeout(timer);
        const aborted = error !== null && typeof error === 'object' && error.name === 'AbortError';
        const failure = new Error(messageOf(error));
        failure.code = aborted ? 'timeout' : 'network';
        failure.status = 0;
        throw failure;
      }
      if (timer !== null) clearTimeout(timer);
      const data = await readJson(response);
      if (!response.ok || !isObject(data) || data.ok !== true) throw apiFailure(response, data);
      if (!isObject(data.state)) {
        throw apiFailure(response, { ok: false, error: { code: 'invalid-response', message: 'invalid response: missing state' } });
      }
      return data.state;
    }

    /** GET the whole v2 state document. Resolves with `state` or throws. */
    function fetchState() {
      return requestJson(STATE_URL, { method: 'GET' });
    }

    /** POST one partial update. Resolves with the new `state` or throws. */
    function postUpdate(payload) {
      return requestJson(UPDATE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
    }

    /* ------------------------------------------------------------------ */
    /* Clipboard with a legacy fallback (a LAN page is not a secure       */
    /* context, so navigator.clipboard may be missing entirely).          */
    /* ------------------------------------------------------------------ */

    function legacyCopy(text) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(area);
        return copied === true;
      } catch (error) {
        return false;
      }
    }

    function copyText(text) {
      return new Promise(function runCopy(resolve) {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(function done() { resolve(true); }, function failed() { resolve(legacyCopy(text)); });
            return;
          }
        } catch (error) {
          // Fall through to the legacy path.
        }
        resolve(legacyCopy(text));
      });
    }

    /* ------------------------------------------------------------------ */
    /* Presentational building blocks (all pure; no state).                */
    /* ------------------------------------------------------------------ */

    function Spinner(props) {
      return h('span', { className: 'dslla-pending' },
        h('span', { className: 'dslla-spinner', 'aria-hidden': 'true' }),
        h('span', { className: 'dslla-sr-only' }, props.label));
    }

    function Button(props) {
      let className = 'dslla-btn';
      if (props.small === true) className += ' dslla-btn-sm';
      if (props.variant === 'active') className += ' dslla-btn-active';
      if (props.variant === 'link') className += ' dslla-btn-link';
      if (props.variant === 'danger') className += ' dslla-btn-danger';
      return h('button', {
        type: 'button',
        ref: props.buttonRef,
        className: className,
        disabled: props.disabled === true,
        onClick: props.onClick,
        'aria-label': isNonEmptyString(props.label) ? props.label : undefined,
        title: isNonEmptyString(props.title) ? props.title : undefined,
        'data-dslla-modal-confirm': props.modalConfirm === true ? 'true' : undefined,
      }, props.children);
    }

    function Tag(props) {
      return h('span', { className: 'dslla-tag' + (props.tone === 'ok' ? ' dslla-tag-ok' : '') }, props.children);
    }

    function StatusLine(props) {
      return h('span', { className: 'dslla-status' },
        h('span', { className: 'dslla-dot' + (isNonEmptyString(props.dotClass) ? ' ' + props.dotClass : ''), 'aria-hidden': 'true' }),
        h('span', null, props.label));
    }

    function SwitchControl(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked === true,
        'aria-label': props.label,
        className: 'dslla-switch',
        disabled: props.disabled === true,
        onClick: function onSwitchClick() { props.onToggle(!(props.checked === true)); },
      }, h('span', { className: 'dslla-switch-thumb', 'aria-hidden': 'true' }));
    }

    function Row(props) {
      const error = isNonEmptyString(props.error) ? props.error : null;
      return h('div', { className: 'dslla-row' },
        h('div', { className: 'dslla-row-text' },
          h('div', { className: 'dslla-row-title' }, props.title),
          props.desc ? h('div', { className: 'dslla-row-desc' }, props.desc) : null,
          props.hint && error === null ? h('div', { className: 'dslla-field-hint' }, props.hint) : null,
          error !== null ? h('div', { className: 'dslla-field-error', role: 'alert' }, error) : null),
        h('div', {
          className: 'dslla-row-control',
          'aria-busy': props.busy === true ? 'true' : undefined,
        },
        props.busy === true ? h(Spinner, { label: props.busyLabel || '' }) : null,
        props.children));
    }

    function Card(props) {
      const banners = Array.isArray(props.banners)
        ? props.banners.filter(function keepBanner(banner) { return banner !== null && banner !== undefined && banner !== false; })
        : (props.banner ? [props.banner] : []);
      return h('section', { className: 'dslla-card', 'aria-label': props.title },
        h('div', { className: 'dslla-card-head' },
          h('div', { className: 'dslla-card-title' }, props.title),
          isNonEmptyString(props.flash) ? h('span', { className: 'dslla-flash', role: 'status' }, '✓ ' + props.flash) : null),
        banners.length > 0
          ? banners.map(function renderBanner(banner, index) {
            return h('div', { className: 'dslla-card-banner', key: 'banner-' + String(index) }, banner);
          })
          : null,
        h('div', { className: 'dslla-rows' }, props.children),
        props.note ? h('div', { className: 'dslla-card-note' }, props.note) : null);
    }

    /**
     * Blocking security warning for the two risky opt-outs. Renders nothing
     * when no valid content is supplied. The <dialog> is opened modally
     * (top layer, inert background, Esc cancels), confirm is focused, the
     * page scroll is locked while it is open, and focus returns to the
     * previously focused control on close.
     */
    function SecurityDialog(props) {
      const t = typeof props.t === 'function' ? props.t : function keyOnly(key) { return key; };
      const content = isObject(props.content) ? props.content : null;
      const dialogRef = React.useRef(null);
      const confirmRef = React.useRef(null);
      const cancelRef = React.useRef(typeof props.onCancel === 'function' ? props.onCancel : function noopCancel() {});
      const confirmActionRef = React.useRef(typeof props.onConfirm === 'function' ? props.onConfirm : function noopConfirm() {});
      cancelRef.current = typeof props.onCancel === 'function' ? props.onCancel : function noopCancel() {};
      confirmActionRef.current = typeof props.onConfirm === 'function' ? props.onConfirm : function noopConfirm() {};

      React.useEffect(function dialogLifecycle() {
        const dialog = dialogRef.current;
        const doc = typeof document !== 'undefined' ? document : null;
        let previousFocus = null;
        let previousBodyOverflow = null;
        let previousRootOverflow = null;
        try {
          if (doc !== null) {
            previousFocus = doc.activeElement;
            if (doc.body) {
              previousBodyOverflow = doc.body.style.overflow;
              doc.body.style.overflow = 'hidden';
            }
            if (doc.documentElement) {
              previousRootOverflow = doc.documentElement.style.overflow;
              doc.documentElement.style.overflow = 'hidden';
            }
          }
        } catch (error) {
          // A locked scroll is an enhancement; never break the dialog for it.
        }
        let cancelListener = null;
        if (dialog !== null) {
          if (typeof dialog.showModal === 'function') {
            try {
              dialog.showModal();
            } catch (error) {
              try { dialog.setAttribute('open', ''); } catch (ignored) { /* non-modal fallback */ }
            }
          } else {
            try { dialog.setAttribute('open', ''); } catch (ignored) { /* non-modal fallback */ }
          }
          cancelListener = function onNativeCancel(event) {
            if (event !== null && event !== undefined && typeof event.preventDefault === 'function') event.preventDefault();
            cancelRef.current();
          };
          try { dialog.addEventListener('cancel', cancelListener); } catch (ignored) { cancelListener = null; }
        }
        const confirmButton = confirmRef.current;
        if (confirmButton !== null && typeof confirmButton.focus === 'function') {
          try { confirmButton.focus(); } catch (ignored) { /* focus is an enhancement */ }
        }
        return function cleanupDialog() {
          if (dialog !== null) {
            if (cancelListener !== null) {
              try { dialog.removeEventListener('cancel', cancelListener); } catch (ignored) { /* already gone */ }
            }
            try {
              if (dialog.open === true && typeof dialog.close === 'function') dialog.close();
            } catch (ignored) { /* already closed */ }
          }
          try {
            if (doc !== null && doc.body && previousBodyOverflow !== null) doc.body.style.overflow = previousBodyOverflow;
            if (doc !== null && doc.documentElement && previousRootOverflow !== null) doc.documentElement.style.overflow = previousRootOverflow;
          } catch (ignored) { /* scroll lock is an enhancement */ }
          try {
            if (previousFocus !== null && previousFocus !== undefined && previousFocus.isConnected !== false && typeof previousFocus.focus === 'function') {
              previousFocus.focus();
            }
          } catch (ignored) { /* focus restore is an enhancement */ }
        };
      }, []);

      if (content === null) return null;
      const titleId = 'dslla-dialog-title';
      const descId = 'dslla-dialog-desc';
      const riskKeys = Array.isArray(content.riskKeys) ? content.riskKeys : [];
      return h('dialog', {
        ref: dialogRef,
        className: 'dslla-dialog',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'aria-describedby': descId,
        onClick: function onDialogClick(event) {
          if (event !== null && event !== undefined && event.target === event.currentTarget) cancelRef.current();
        },
      },
        h('div', { className: 'dslla-modal' },
          h('div', { className: 'dslla-modal-head' },
            h('div', { className: 'dslla-modal-title', id: titleId }, t(content.titleKey)),
            h('div', { className: 'dslla-modal-desc', id: descId }, t(content.descKey))),
          riskKeys.length > 0
            ? h('ul', { className: 'dslla-modal-risks' }, riskKeys.map(function renderRisk(key, index) {
              return h('li', { key: String(index) }, t(key));
            }))
            : null,
          isNonEmptyString(content.scopeKey)
            ? h('div', { className: 'dslla-modal-scope' }, t(content.scopeKey))
            : null,
          h('div', { className: 'dslla-modal-actions' },
            h(Button, {
              onClick: function onCancelClick() { cancelRef.current(); },
              label: t('cancel'),
            }, t('cancel')),
            h(Button, {
              variant: 'danger',
              buttonRef: confirmRef,
              modalConfirm: true,
              onClick: function onConfirmClick() { confirmActionRef.current(); },
              label: t(content.confirmKey),
            }, t(content.confirmKey)))));
    }

    function Field(props) {
      const error = isNonEmptyString(props.error) ? props.error : null;
      return h('label', { className: 'dslla-field', htmlFor: props.id },
        h('span', { className: 'dslla-field-label' }, props.label),
        h('input', {
          id: props.id,
          type: props.type,
          className: 'dslla-input',
          value: props.value,
          disabled: props.disabled === true,
          autoComplete: props.autoComplete,
          spellCheck: false,
          'aria-label': props.label,
          onChange: props.onChange,
          onBlur: props.onBlur,
          onKeyDown: props.onKeyDown,
        }),
        error !== null ? h('span', { className: 'dslla-field-error', role: 'alert' }, error) : null,
        props.hint ? h('span', { className: 'dslla-field-hint' }, props.hint) : null);
    }

    function UrlList(props) {
      return h('div', { className: 'dslla-url-list' },
        props.urls.map(function renderUrl(url, index) {
          const id = props.idPrefix + String(index);
          const copyState = props.copied !== null && props.copied.id === id ? props.copied : null;
          const label = copyState !== null ? (copyState.ok === true ? props.t('copied') : props.t('copyFailed')) : props.t('copy');
          return h('div', { className: 'dslla-url', key: id },
            h('a', { className: 'dslla-url-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, url),
            h(Button, {
              small: true,
              disabled: props.disabled === true,
              onClick: function onCopyUrl() { props.onCopy(id, url); },
              label: props.t('copy') + ' ' + url,
              variant: copyState !== null && copyState.ok === true ? 'active' : undefined,
            }, label));
        }));
    }

    /* ------------------------------------------------------------------ */
    /* Cards.                                                             */
    /* ------------------------------------------------------------------ */

    function NetworkCard(props) {
      const t = props.t;
      const net = props.net;
      const disabled = props.disabled === true;
      const pendingKey = props.pendingKey;
      const errorFor = props.errorFor;
      const actions = props.actions;

      const portEnabled = net !== null && net.portEnabled === true;
      const listening = net !== null && net.listening === true;
      const bind = net !== null && isNonEmptyString(net.bind) ? net.bind : null;
      const activePort = net !== null && typeof net.activePort === 'number' && isFinite(net.activePort) ? net.activePort : null;
      const localUrl = net !== null && isNonEmptyString(net.localUrl) ? net.localUrl : null;
      const lastError = net !== null && isNonEmptyString(net.lastError) ? net.lastError : null;

      let statusKey = 'statusDisabled';
      let dotClass = '';
      if (listening) {
        statusKey = 'statusListening';
        dotClass = 'dslla-dot-ok';
      } else if (portEnabled) {
        statusKey = 'statusEnabledNotListening';
        dotClass = 'dslla-dot-warn';
      }
      const bindText = bind === '0.0.0.0' ? t('bindAny') : (bind === '127.0.0.1' ? t('bindLoopback') : '—');
      const localCopy = props.copied !== null && props.copied.id === 'local-url' ? props.copied : null;
      const localCopyLabel = localCopy !== null ? (localCopy.ok === true ? t('copied') : t('copyFailed')) : t('copy');

      return h(Card, { title: t('networkTitle'), flash: props.flash, note: t('networkPortHint') },
        h(Row, {
          title: t('networkPort'),
          desc: t('networkPortDesc'),
          error: errorFor('portEnabled'),
          busy: props.busy && pendingKey === 'portEnabled',
          busyLabel: t('applying'),
        }, h(SwitchControl, {
          label: t('networkPort'),
          checked: portEnabled,
          disabled: disabled,
          onToggle: actions.togglePortEnabled,
        })),
        h(Row, {
          title: t('status'),
          desc: activePort !== null ? t('activePort') + ' ' + String(activePort) : null,
        }, h('div', { className: 'dslla-stack' },
          h(StatusLine, { dotClass: dotClass, label: t(statusKey) }),
          h(Tag, null, bindText))),
        h(Row, {
          title: t('localUrlLabel'),
          desc: localUrl === null ? t('localUrlNone') : null,
        }, localUrl === null ? null : h('div', { className: 'dslla-inline' },
          h('a', { className: 'dslla-url-link', href: localUrl, target: '_blank', rel: 'noopener noreferrer' }, localUrl),
          h(Button, {
            small: true,
            disabled: disabled,
            onClick: function onCopyLocal() { actions.copy('local-url', localUrl); },
            label: t('copy') + ' ' + localUrl,
            variant: localCopy !== null && localCopy.ok === true ? 'active' : undefined,
          }, localCopyLabel))),
        h(Row, {
          title: t('port'),
          desc: t('portDesc'),
          error: errorFor('port'),
          busy: props.busy && pendingKey === 'port',
          busyLabel: t('applying'),
        }, h('input', {
          id: 'dslla-port',
          type: 'number',
          min: PORT_MIN,
          max: PORT_MAX,
          step: 1,
          inputMode: 'numeric',
          className: 'dslla-input dslla-input-num',
          value: props.portValue,
          disabled: disabled,
          spellCheck: false,
          placeholder: t('portPlaceholder'),
          'aria-label': t('port'),
          onChange: actions.changePort,
          onBlur: actions.blurPort,
          onKeyDown: actions.keyPort,
        })),
        lastError === null ? null : h(Row, { title: t('lastError') },
          h('span', { className: 'dslla-field-error', role: 'alert' }, lastError)));
    }

    function LanCard(props) {
      const t = props.t;
      const net = props.net;
      const disabled = props.disabled === true;
      const pendingKey = props.pendingKey;
      const errorFor = props.errorFor;
      const actions = props.actions;

      const lanShared = net !== null && net.lanShared === true;
      const listening = net !== null && net.listening === true;
      const urls = net !== null && Array.isArray(net.lanUrls) ? net.lanUrls.filter(isNonEmptyString) : [];
      const passwordSet = net !== null && net.passwordSet === true;
      const passwordless = net !== null && net.passwordless === true;
      const expiresAt = net !== null && typeof net.expiresAt === 'number' && isFinite(net.expiresAt) ? net.expiresAt : null;
      const expired = expiresAt !== null && ((net !== null && net.expired === true) || expiresAt <= props.now);
      const remaining = expiresAt === null || expired ? null : countdownText(expiresAt, t);
      const lastError = net !== null && isNonEmptyString(net.lastError) ? net.lastError : null;

      let statusKey = 'statusDisabled';
      let dotClass = '';
      if (lanShared) {
        if (listening) {
          statusKey = 'lanSharedOn';
          dotClass = 'dslla-dot-ok';
        } else {
          statusKey = 'statusEnabledNotListening';
          dotClass = 'dslla-dot-warn';
        }
      }
      const bindText = net !== null && net.bind === '0.0.0.0' ? t('bindAny') : '—';
      let expiryCopy = t('neverExpires');
      if (expiresAt !== null) {
        if (expired) expiryCopy = t('expired');
        else if (remaining !== null) expiryCopy = remaining;
        else expiryCopy = toLocalInput(expiresAt);
      }
      const activeExpiry = expiryPresetKey(expiresAt, props.now);
      const showCustomExpiry = activeExpiry === 'custom' || props.expiryCustomOpen === true;

      const urlsRow = h(Row, {
        title: t('lanUrlsTitle'),
        desc: !lanShared ? t('lanUrlsOff') : (urls.length === 0 ? t('lanUrlsEmpty') : null),
      }, lanShared && urls.length > 0 ? h(UrlList, {
        urls: urls,
        idPrefix: 'lan-url-',
        copied: props.copied,
        t: t,
        disabled: disabled,
        onCopy: actions.copy,
      }) : null);

      const passwordRow = h(Row, {
        title: t('passwordTitle'),
        desc: t('passwordDesc'),
        hint: passwordless ? t('passwordlessHint') : null,
        error: errorFor('password') !== null ? errorFor('password') : errorFor('passwordless'),
        busy: props.busy && (pendingKey === 'password' || pendingKey === 'passwordless') && props.passwordOpen !== true,
        busyLabel: t('applying'),
      }, h('div', { className: 'dslla-password-control' },
        h('div', { className: 'dslla-segmented', role: 'radiogroup', 'aria-label': t('passwordModeLabel') },
          h('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': passwordless !== true,
            className: 'dslla-seg',
            disabled: disabled,
            onClick: actions.choosePasswordProtected,
          }, t('modePassword')),
          h('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': passwordless === true,
            className: 'dslla-seg',
            disabled: disabled,
            onClick: actions.choosePasswordless,
          }, t('modePasswordless'))),
        passwordless
          ? h(Tag, null, t('passwordlessTag'))
          : h(Tag, { tone: passwordSet ? 'ok' : undefined }, passwordSet ? t('passwordSet') : t('passwordNotSet')),
        passwordless ? null : h(Button, {
          disabled: disabled,
          onClick: actions.togglePasswordEditor,
          label: passwordSet ? t('changePassword') : t('setPassword'),
        }, passwordSet ? t('changePassword') : t('setPassword')),
        passwordless || !passwordSet ? null : h(Button, {
          disabled: disabled,
          onClick: actions.clearPassword,
          label: t('clearPassword'),
          title: t('clearPasswordHint'),
        }, t('clearPassword'))));

      // The editor stays hidden in normal passwordless mode; it opens on
      // demand only from the "密码保护" choice when no password exists yet.
      const passwordEditor = props.passwordOpen === true
        ? h('div', { className: 'dslla-subrow' },
          h('div', { className: 'dslla-fields' },
            h(Field, {
              id: 'dslla-new-password',
              type: 'password',
              label: t('newPasswordLabel'),
              value: props.passwordDraft,
              disabled: disabled,
              autoComplete: 'new-password',
              error: errorFor('passwordNew'),
              onChange: actions.changePassword,
              onKeyDown: actions.keyPassword,
            }),
            h(Field, {
              id: 'dslla-confirm-password',
              type: 'password',
              label: t('confirmPasswordLabel'),
              value: props.confirmDraft,
              disabled: disabled,
              autoComplete: 'new-password',
              error: errorFor('confirm'),
              onChange: actions.changeConfirm,
              onKeyDown: actions.keyPassword,
            })),
          h('div', { className: 'dslla-password-control' },
            h(Button, { disabled: disabled, onClick: actions.applyPassword, label: t('passwordApply') }, t('passwordApply')),
            h(Button, { disabled: disabled, onClick: actions.cancelPassword, label: t('cancel') }, t('cancel'))))
        : null;

      const expiryPresetChips = EXPIRY_PRESETS.map(function renderExpiryPreset(preset) {
        return h('button', {
          key: preset.key,
          type: 'button',
          className: 'dslla-chip',
          'aria-pressed': activeExpiry === preset.key && props.expiryCustomOpen !== true ? 'true' : 'false',
          disabled: disabled,
          onClick: function chooseExpiryPreset() { actions.selectExpiryPreset(preset.ms); },
        }, t(preset.key));
      });

      const customChipActive = props.expiryCustomOpen === true || activeExpiry === 'custom';
      const neverChipActive = activeExpiry === 'never' && props.expiryCustomOpen !== true;

      const expiryRow = h(Row, {
        title: t('expiryTitle'),
        desc: t('expiryDesc'),
        hint: showCustomExpiry ? t('expiryHint') : null,
        error: errorFor('expiresAt'),
        busy: props.busy && pendingKey === 'expiresAt',
        busyLabel: t('applying'),
      }, h('div', { className: 'dslla-stack' },
        h('div', { className: 'dslla-chips', role: 'group', 'aria-label': t('expiryQuickLabel') },
          expiryPresetChips,
          h('button', {
            key: 'custom',
            type: 'button',
            className: 'dslla-chip',
            'aria-pressed': customChipActive ? 'true' : 'false',
            disabled: disabled,
            onClick: actions.selectExpiryCustom,
          }, t('expiryCustom')),
          h('button', {
            key: 'never',
            type: 'button',
            className: 'dslla-chip',
            'aria-pressed': neverChipActive ? 'true' : 'false',
            disabled: disabled,
            onClick: actions.selectExpiryNever,
          }, t('neverExpires'))),
        showCustomExpiry
          ? h('div', { className: 'dslla-inline' },
            h('input', {
              id: 'dslla-expires',
              type: 'datetime-local',
              className: 'dslla-input dslla-input-date',
              value: props.expiryValue,
              disabled: disabled,
              spellCheck: false,
              'aria-label': t('expiryCustomLabel'),
              onChange: actions.changeExpiry,
              onBlur: actions.blurExpiry,
              onKeyDown: actions.keyExpiry,
            }),
            h('span', {
              className: 'dslla-expiry-sub' + (expired ? ' dslla-expiry-warn' : ''),
            }, expiryCopy))
          : h('span', {
            className: 'dslla-expiry-sub' + (expired ? ' dslla-expiry-warn' : ''),
          }, expiryCopy),
        showCustomExpiry && expiresAt === null ? h('span', { className: 'dslla-field-hint' }, t('expiryPlaceholder')) : null));

      return h(Card, {
        title: t('lanTitle'),
        flash: props.flash,
        note: t('firewallHint'),
        banner: passwordless && lanShared
          ? h('div', { className: 'dslla-banner dslla-banner-warn', role: 'status' }, t('passwordlessBanner'))
          : null,
      },
        h(Row, {
          title: t('lanSwitch'),
          desc: t('lanDesc'),
          error: errorFor('lanShared'),
          busy: props.busy && pendingKey === 'lanShared',
          busyLabel: t('applying'),
        }, h(SwitchControl, {
          label: t('lanSwitch'),
          checked: lanShared,
          disabled: disabled,
          onToggle: actions.toggleLanShared,
        })),
        h(Row, { title: t('status') }, h('div', { className: 'dslla-stack' },
          h(StatusLine, { dotClass: dotClass, label: t(statusKey) }),
          h(Tag, null, bindText))),
        urlsRow,
        passwordRow,
        passwordEditor,
        expiryRow,
        lastError === null ? null : h(Row, { title: t('lastError') },
          h('span', { className: 'dslla-field-error', role: 'alert' }, lastError)));
    }

    function ChatCard(props) {
      const t = props.t;
      const chat = props.chat;
      const host = props.host;
      const disabled = props.disabled === true;
      const readOnly = props.readOnly === true;
      const pendingKey = props.pendingKey;
      const errorFor = props.errorFor;
      const actions = props.actions;

      const enabled = chat !== null && chat.enabled === true;
      const listening = chat !== null && chat.listening === true;
      const urls = chat !== null && Array.isArray(chat.urls) ? chat.urls.filter(isNonEmptyString) : [];
      const token = chat !== null && isNonEmptyString(chat.token) ? chat.token : null;
      // Default on: an old Host that does not report the field is treated as
      // token-protected, which is the safe interpretation.
      const tokenRequired = chat === null || chat.tokenRequired !== false;
      const instruction = chat !== null && isNonEmptyString(chat.instruction) ? chat.instruction : null;
      const sessionCount = chat !== null && typeof chat.sessionCount === 'number' && isFinite(chat.sessionCount)
        ? Math.max(0, Math.floor(chat.sessionCount))
        : 0;
      const activePort = chat !== null && typeof chat.activePort === 'number' && isFinite(chat.activePort) ? chat.activePort : null;
      const lastError = chat !== null && isNonEmptyString(chat.lastError) ? chat.lastError : null;

      // Chat-window expiry. Same quick presets, active-chip detection and
      // custom-input timing as the LAN-share expiry row above.
      const expiresAt = chat !== null && typeof chat.expiresAt === 'number' && isFinite(chat.expiresAt) ? chat.expiresAt : null;
      const now = typeof props.now === 'number' && isFinite(props.now) ? props.now : Date.now();
      const expired = expiresAt !== null && ((chat !== null && chat.expired === true) || expiresAt <= now);
      const remaining = expiresAt === null || expired ? null : countdownText(expiresAt, t);
      const activeExpiry = expiryPresetKey(expiresAt, now);
      const showCustomExpiry = activeExpiry === 'custom' || props.chatExpiryCustomOpen === true;
      let expiryCopy = t('neverExpires');
      if (expiresAt !== null) {
        if (expired) expiryCopy = t('expired');
        else if (remaining !== null) expiryCopy = remaining;
        else expiryCopy = toLocalInput(expiresAt);
      }

      let statusKey = 'statusDisabled';
      let dotClass = '';
      if (enabled) {
        if (listening) {
          statusKey = 'statusListening';
          dotClass = 'dslla-dot-ok';
        } else {
          statusKey = 'statusEnabledNotListening';
          dotClass = 'dslla-dot-warn';
        }
      }
      let openUrl = chatWindowUrl(chat);
      if (openUrl === null && tokenRequired === false && listening && urls.length > 0) openUrl = urls[0];

      const urlsRow = h(Row, {
        title: t('chatUrlsTitle'),
        desc: !enabled ? t('chatUrlsOff') : (urls.length === 0 ? t('chatUrlsEmpty') : null),
      }, h('div', { className: 'dslla-stack' },
        enabled && urls.length > 0 ? h(UrlList, {
          urls: urls,
          idPrefix: 'chat-url-',
          copied: props.copied,
          t: t,
          disabled: disabled,
          onCopy: actions.copy,
        }) : null,
        openUrl !== null ? h('a', {
          className: 'dslla-btn dslla-btn-link',
          href: openUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, t('openChat')) : null));

      const tokenCopy = props.copied !== null && props.copied.id === 'chat-token' ? props.copied : null;
      const tokenCopyLabel = tokenCopy !== null ? (tokenCopy.ok === true ? t('copied') : t('copyFailed')) : t('copyToken');
      const tokenRow = h(Row, {
        title: t('chatTokenTitle'),
        desc: tokenRequired ? t('chatTokenDesc') : t('chatTokenlessDesc'),
        hint: tokenRequired
          ? (token === null ? (readOnly ? t('chatTokenHidden') : null) : t('rotateHint'))
          : t('chatTokenlessNote'),
        error: errorFor('rotateToken'),
        busy: props.busy && pendingKey === 'rotateToken',
        busyLabel: t('applying'),
      }, h('div', { className: 'dslla-token-row' },
        tokenRequired
          ? h('span', { className: 'dslla-token' }, token === null ? '—' : (props.revealToken === true ? token : '••••••••••••'))
          : h(Tag, null, t('chatNoTokenTag')),
        tokenRequired ? h(Button, {
          small: true,
          disabled: disabled,
          onClick: actions.toggleReveal,
          label: props.revealToken === true ? t('hide') : t('reveal'),
        }, props.revealToken === true ? t('hide') : t('reveal')) : null,
        tokenRequired && token !== null ? h(Button, {
          small: true,
          disabled: disabled,
          onClick: function onCopyToken() { actions.copy('chat-token', token); },
          label: t('copyToken'),
          variant: tokenCopy !== null && tokenCopy.ok === true ? 'active' : undefined,
        }, tokenCopyLabel) : null,
        h(Button, {
          small: true,
          disabled: disabled || tokenRequired !== true,
          onClick: actions.rotateToken,
          label: t('rotateToken'),
          title: tokenRequired === true ? undefined : t('chatRotateDisabledHint'),
        }, t('rotateToken'))));

      const instructionCopy = props.copied !== null && props.copied.id === 'chat-instruction' ? props.copied : null;
      const instructionCopyLabel = instructionCopy !== null
        ? (instructionCopy.ok === true ? t('copied') : t('copyFailed'))
        : t('copyInstruction');
      const instructionRow = h(Row, {
        title: t('instructionTitle'),
        desc: t('instructionDesc'),
        hint: tokenRequired ? null : t('chatTokenlessInstructionNote'),
      }, h('div', { className: 'dslla-stack' },
        h(Button, {
          disabled: disabled || instruction === null,
          onClick: function onCopyInstruction() { actions.copy('chat-instruction', instruction); },
          label: t('copyInstruction'),
          variant: instructionCopy !== null && instructionCopy.ok === true ? 'active' : undefined,
        }, instructionCopyLabel),
        instruction === null ? (readOnly ? h('span', { className: 'dslla-field-hint' }, t('instructionHidden')) : null) : null));
      const instructionPreview = instruction === null ? null
        : h('div', { className: 'dslla-subrow' }, h('pre', { className: 'dslla-pre' }, instruction));

      // Workspace selector: value '' means "default workspace". The effective
      // target comes from the Host; fall back to the listed entry (and then to
      // the default workspace) so several Host revisions render correctly.
      const defaultWorkspace = chat !== null && isObject(chat.defaultWorkspace)
        ? chat.defaultWorkspace
        : (host !== null && isObject(host.defaultWorkspace) ? host.defaultWorkspace : null);
      const workspaceItems = chat !== null && Array.isArray(chat.workspaces)
        ? chat.workspaces.filter(function keepWorkspace(item) { return isObject(item) && isNonEmptyString(item.id); })
        : [];
      const selectedWorkspaceId = chat !== null && isNonEmptyString(chat.selectedWorkspaceId) ? chat.selectedWorkspaceId : '';
      const effectiveWorkspace = chat !== null && isObject(chat.workspace)
        ? chat.workspace
        : (selectedWorkspaceId !== ''
          ? (workspaceItems.find(function matchWorkspace(item) { return item.id === selectedWorkspaceId; }) || null)
          : defaultWorkspace);
      const workspaceLabel = function labelFor(workspace) {
        if (!isObject(workspace)) return t('workspaceUntitled');
        const path = isNonEmptyString(workspace.path) ? workspace.path : '';
        const title = isNonEmptyString(workspace.title) ? workspace.title : (path !== '' ? path : t('workspaceUntitled'));
        if (path === '' || path === title) return title;
        return title + ' — ' + path;
      };
      const effectiveTitle = effectiveWorkspace === null ? '' : (isNonEmptyString(effectiveWorkspace.title)
        ? effectiveWorkspace.title
        : (isNonEmptyString(effectiveWorkspace.path) ? effectiveWorkspace.path : t('workspaceUntitled')));
      const effectivePath = effectiveWorkspace !== null && isNonEmptyString(effectiveWorkspace.path) ? effectiveWorkspace.path : null;

      const workspaceRow = h(Row, {
        title: t('workspaceSelectTitle'),
        desc: t('workspaceSelectDesc'),
        error: errorFor('chatWorkspaceId'),
        busy: props.busy && pendingKey === 'chatWorkspaceId',
        busyLabel: t('applying'),
      }, h('div', { className: 'dslla-stack' },
        h('select', {
          id: 'dslla-chat-workspace',
          className: 'dslla-input dslla-select',
          value: selectedWorkspaceId,
          disabled: disabled,
          'aria-label': t('workspaceSelectTitle'),
          onChange: actions.changeChatWorkspace,
        },
          h('option', { value: '' }, t('workspaceTitle')),
          workspaceItems.map(function renderWorkspaceOption(workspace) {
            return h('option', { key: workspace.id, value: workspace.id }, workspaceLabel(workspace));
          })),
        effectiveWorkspace === null
          ? h('span', { className: 'dslla-field-hint' }, t('workspaceTargetMissing'))
          : h('div', { className: 'dslla-stack' },
            h('span', { className: 'dslla-workspace-title' }, t('workspaceEffective', { title: effectiveTitle })),
            effectivePath === null ? null : h('span', { className: 'dslla-workspace-path' }, effectivePath))));

      // Chat-window expiry: the exact same quick-chip design as the LAN-share
      // expiry row. Preset clicks insert Date.now() + duration immediately and
      // never expire POSTs null; the custom datetime-local input debounces.
      const expiryPresetChips = EXPIRY_PRESETS.map(function renderChatExpiryPreset(preset) {
        return h('button', {
          key: preset.key,
          type: 'button',
          className: 'dslla-chip',
          'aria-pressed': activeExpiry === preset.key && props.chatExpiryCustomOpen !== true ? 'true' : 'false',
          disabled: disabled,
          onClick: function chooseChatExpiryPreset() { actions.selectChatExpiryPreset(preset.ms); },
        }, t(preset.key));
      });
      const customExpiryChipActive = props.chatExpiryCustomOpen === true || activeExpiry === 'custom';
      const neverExpiryChipActive = activeExpiry === 'never' && props.chatExpiryCustomOpen !== true;

      const expiryRow = h(Row, {
        title: t('chatExpiryTitle'),
        desc: t('chatExpiryDesc'),
        hint: showCustomExpiry ? t('chatExpiryHint') : null,
        error: errorFor('chatExpiresAt'),
        busy: props.busy && pendingKey === 'chatExpiresAt',
        busyLabel: t('applying'),
      }, h('div', { className: 'dslla-stack' },
        h('div', { className: 'dslla-chips', role: 'group', 'aria-label': t('chatExpiryQuickLabel') },
          expiryPresetChips,
          h('button', {
            key: 'custom',
            type: 'button',
            className: 'dslla-chip',
            'aria-pressed': customExpiryChipActive ? 'true' : 'false',
            disabled: disabled,
            onClick: actions.selectChatExpiryCustom,
          }, t('expiryCustom')),
          h('button', {
            key: 'never',
            type: 'button',
            className: 'dslla-chip',
            'aria-pressed': neverExpiryChipActive ? 'true' : 'false',
            disabled: disabled,
            onClick: actions.selectChatExpiryNever,
          }, t('neverExpires'))),
        showCustomExpiry
          ? h('div', { className: 'dslla-inline' },
            h('input', {
              id: 'dslla-chat-expires',
              type: 'datetime-local',
              className: 'dslla-input dslla-input-date',
              value: props.chatExpiryValue,
              disabled: disabled,
              spellCheck: false,
              'aria-label': t('expiryCustomLabel'),
              onChange: actions.changeChatExpiry,
              onBlur: actions.blurChatExpiry,
              onKeyDown: actions.keyChatExpiry,
            }),
            h('span', {
              className: 'dslla-expiry-sub' + (expired ? ' dslla-expiry-warn' : ''),
            }, expiryCopy))
          : h('span', {
            className: 'dslla-expiry-sub' + (expired ? ' dslla-expiry-warn' : ''),
          }, expiryCopy),
        showCustomExpiry && expiresAt === null ? h('span', { className: 'dslla-field-hint' }, t('chatExpiryPlaceholder')) : null));

      return h(Card, {
        title: t('chatTitle'),
        flash: props.flash,
        note: t('chatAgentNote'),
        banners: [
          expired
            ? h('div', { className: 'dslla-banner dslla-banner-warn', role: 'status', key: 'expired' }, t('chatExpiredBanner'))
            : null,
          tokenRequired === false
            ? h('div', { className: 'dslla-banner dslla-banner-warn', role: 'status', key: 'tokenless' }, t('chatTokenlessBanner'))
            : null,
        ],
      },
        h(Row, {
          title: t('chatSwitch'),
          desc: t('chatDesc'),
          error: errorFor('chatEnabled'),
          busy: props.busy && pendingKey === 'chatEnabled',
          busyLabel: t('applying'),
        }, h(SwitchControl, {
          label: t('chatSwitch'),
          checked: enabled,
          disabled: disabled,
          onToggle: actions.toggleChatEnabled,
        })),
        h(Row, {
          title: t('status'),
          desc: activePort !== null ? t('activePort') + ' ' + String(activePort) : null,
        }, h(StatusLine, { dotClass: dotClass, label: t(statusKey) })),
        h(Row, {
          title: t('chatPort'),
          desc: t('chatPortDesc'),
          error: errorFor('chatPort'),
          busy: props.busy && pendingKey === 'chatPort',
          busyLabel: t('applying'),
        }, h('input', {
          id: 'dslla-chat-port',
          type: 'number',
          min: PORT_MIN,
          max: PORT_MAX,
          step: 1,
          inputMode: 'numeric',
          className: 'dslla-input dslla-input-num',
          value: props.chatPortValue,
          disabled: disabled,
          spellCheck: false,
          placeholder: t('portPlaceholder'),
          'aria-label': t('chatPort'),
          onChange: actions.changeChatPort,
          onBlur: actions.blurChatPort,
          onKeyDown: actions.keyChatPort,
        })),
        h(Row, {
          title: t('chatTokenRequired'),
          desc: t('chatTokenRequiredDesc'),
          hint: tokenRequired ? null : t('chatTokenRequiredHint'),
          error: errorFor('tokenRequired'),
          busy: props.busy && pendingKey === 'tokenRequired',
          busyLabel: t('applying'),
        }, h(SwitchControl, {
          label: t('chatTokenRequired'),
          checked: tokenRequired,
          disabled: disabled,
          onToggle: actions.toggleChatTokenRequired,
        })),
        expiryRow,
        urlsRow,
        tokenRow,
        instructionRow,
        instructionPreview,
        h(Row, {
          title: t('sessionCount'),
          desc: t('sessionCountDesc'),
        }, h(Tag, null, String(sessionCount))),
        workspaceRow,
        lastError === null ? null : h(Row, { title: t('lastError') },
          h('span', { className: 'dslla-field-error', role: 'alert' }, lastError)));
    }

    /* ------------------------------------------------------------------ */
    /* The settings page component.                                       */
    /* ------------------------------------------------------------------ */

    function Page(rawProps) {
      const props = isObject(rawProps) ? rawProps : {};
      const t = typeof props.t === 'function' ? props.t : function keyOnly(key) { return key; };
      const locale = props.locale;

      const [view, setView] = React.useState({ status: 'loading', error: null });
      const [state, setState] = React.useState(null);
      const [pending, setPending] = React.useState(null);
      const [errors, setErrors] = React.useState({});
      const [flash, setFlash] = React.useState(null);
      const [copied, setCopied] = React.useState(null);
      const [pollError, setPollError] = React.useState(null);
      const [now, setNow] = React.useState(function initialNow() { return Date.now(); });
      const [portDraft, setPortDraft] = React.useState(null);
      const [chatPortDraft, setChatPortDraft] = React.useState(null);
      const [expiryDraft, setExpiryDraft] = React.useState(null);
      const [passwordDraft, setPasswordDraft] = React.useState('');
      const [confirmDraft, setConfirmDraft] = React.useState('');
      const [passwordOpen, setPasswordOpen] = React.useState(false);
      const [revealToken, setRevealToken] = React.useState(false);
      const [localeTick, setLocaleTick] = React.useState(0);
      const [dialog, setDialog] = React.useState(null);
      const [expiryCustomOpen, setExpiryCustomOpen] = React.useState(false);
      const [chatExpiryDraft, setChatExpiryDraft] = React.useState(null);
      const [chatExpiryCustomOpen, setChatExpiryCustomOpen] = React.useState(false);

      const mountedRef = React.useRef(true);
      const stateRef = React.useRef(null);
      const pendingRef = React.useRef(null);
      const flashTimerRef = React.useRef(null);
      const copyTimerRef = React.useRef(null);
      const followUpTimerRef = React.useRef(null);
      const expiryTimerRef = React.useRef(null);
      const chatExpiryTimerRef = React.useRef(null);

      const net = state !== null && isObject(state.network) ? state.network : null;
      const chat = state !== null && isObject(state.chat) ? state.chat : null;
      const host = state !== null && isObject(state.host) ? state.host : null;
      const readOnly = state !== null && state.readOnly === true;
      const expiresAtValue = net !== null && typeof net.expiresAt === 'number' && isFinite(net.expiresAt) ? net.expiresAt : null;
      const chatExpiresAtValue = chat !== null && typeof chat.expiresAt === 'number' && isFinite(chat.expiresAt) ? chat.expiresAt : null;

      // Re-render copy on language change (the bound t reads the live locale).
      React.useEffect(function subscribeLocale() {
        if (locale === null || locale === undefined || typeof locale.subscribe !== 'function') return undefined;
        let unsubscribe;
        try {
          unsubscribe = locale.subscribe(function onLocaleChange() {
            setLocaleTick(function bump(value) { return value + 1; });
          });
        } catch (error) {
          return undefined;
        }
        return typeof unsubscribe === 'function' ? unsubscribe : undefined;
      }, [locale]);

      React.useEffect(function trackMounted() {
        mountedRef.current = true;
        return function unmount() { mountedRef.current = false; };
      }, []);

      React.useEffect(function cleanupTimers() {
        return function cleanup() {
          if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
          if (followUpTimerRef.current !== null) clearTimeout(followUpTimerRef.current);
          if (expiryTimerRef.current !== null) clearTimeout(expiryTimerRef.current);
          if (chatExpiryTimerRef.current !== null) clearTimeout(chatExpiryTimerRef.current);
        };
      }, []);

      // Countdown ticker while either expiry (LAN share or chat window) is set.
      React.useEffect(function tickCountdown() {
        if (expiresAtValue === null && chatExpiresAtValue === null) return undefined;
        setNow(Date.now());
        const timer = setInterval(function tick() {
          if (mountedRef.current) setNow(Date.now());
        }, 1000);
        return function cleanup() { clearInterval(timer); };
      }, [expiresAtValue, chatExpiresAtValue]);

      /**
       * Adopt one state document. Soft adoption (poll) keeps edits the user is
       * currently typing; hard adoption (after a POST) resets all drafts.
       */
      const adoptState = React.useCallback(function adoptState(next, soft) {
        const previous = stateRef.current;
        stateRef.current = next;
        setState(next);
        if (soft !== true) {
          setPortDraft(null);
          setChatPortDraft(null);
          setExpiryDraft(null);
          setPasswordDraft('');
          setConfirmDraft('');
          setPasswordOpen(false);
          setRevealToken(false);
          setExpiryCustomOpen(false);
          setChatExpiryDraft(null);
          setChatExpiryCustomOpen(false);
          return;
        }
        const previousNet = isObject(previous) && isObject(previous.network) ? previous.network : null;
        const previousChat = isObject(previous) && isObject(previous.chat) ? previous.chat : null;
        const previousPort = previousNet !== null && previousNet.port !== undefined && previousNet.port !== null ? String(previousNet.port) : '';
        const previousChatPort = previousChat !== null && previousChat.port !== undefined && previousChat.port !== null ? String(previousChat.port) : '';
        const previousExpiry = previousNet !== null ? toLocalInput(previousNet.expiresAt) : '';
        const previousChatExpiry = previousChat !== null ? toLocalInput(previousChat.expiresAt) : '';
        setPortDraft(function settlePort(draft) {
          if (draft === null) return null;
          return String(draft) === previousPort ? null : draft;
        });
        setChatPortDraft(function settleChatPort(draft) {
          if (draft === null) return null;
          return String(draft) === previousChatPort ? null : draft;
        });
        setExpiryDraft(function settleExpiry(draft) {
          if (draft === null) return null;
          return draft === previousExpiry ? null : draft;
        });
        setChatExpiryDraft(function settleChatExpiry(draft) {
          if (draft === null) return null;
          return draft === previousChatExpiry ? null : draft;
        });
      }, []);

      const load = React.useCallback(function load(showLoading) {
        if (showLoading === true && stateRef.current === null) {
          setView({ status: 'loading', error: null });
        }
        fetchState().then(function onState(next) {
          if (!mountedRef.current) return;
          adoptState(next, true);
          setView({ status: 'ready', error: null });
          setPollError(null);
        }, function onFailure(error) {
          if (!mountedRef.current) return;
          const message = messageOf(error);
          if (stateRef.current === null) setView({ status: 'error', error: message });
          else setPollError(message);
        });
      }, [adoptState]);

      React.useEffect(function loadOnce() {
        load(true);
      }, [load]);

      // Live status: refresh every ~5s (skipped while the tab is hidden).
      React.useEffect(function pollLoop() {
        const timer = setInterval(function tick() {
          if (typeof document !== 'undefined' && document.hidden === true) return;
          load(false);
        }, POLL_MS);
        return function cleanup() { clearInterval(timer); };
      }, [load]);

      function setErrorFor(key, message) {
        setErrors(function merge(previous) {
          if (previous[key] === message) return previous;
          const next = Object.assign({}, previous);
          next[key] = message;
          return next;
        });
      }

      function clearControlErrors(keys) {
        setErrors(function merge(previous) {
          let changed = false;
          for (let index = 0; index < keys.length; index += 1) {
            if (previous[keys[index]] !== undefined) {
              changed = true;
              break;
            }
          }
          if (!changed) return previous;
          const next = {};
          const remaining = Object.keys(previous);
          for (let index = 0; index < remaining.length; index += 1) {
            const key = remaining[index];
            if (keys.indexOf(key) < 0) next[key] = previous[key];
          }
          return next;
        });
      }

      function showFlash(card) {
        if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
        setFlash({ card: card, text: t('applied') });
        flashTimerRef.current = setTimeout(function clearFlash() {
          flashTimerRef.current = null;
          if (mountedRef.current) setFlash(null);
        }, FLASH_MS);
      }

      /** POST one partial body, adopt the returned state, report errors inline. */
      function applyPatch(patch, controlKey, card) {
        if (pendingRef.current !== null) return;
        if (stateRef.current !== null && stateRef.current.readOnly === true) return;
        pendingRef.current = { key: controlKey, card: card };
        setPending({ key: controlKey, card: card });
        clearControlErrors([controlKey]);
        postUpdate(patch).then(function onUpdated(next) {
          if (!mountedRef.current) return;
          pendingRef.current = null;
          setPending(null);
          adoptState(next, false);
          showFlash(card);
          if (followUpTimerRef.current !== null) clearTimeout(followUpTimerRef.current);
          followUpTimerRef.current = setTimeout(function followUp() {
            followUpTimerRef.current = null;
            load(false);
          }, FOLLOW_UP_POLL_MS);
        }, function onFailed(error) {
          if (!mountedRef.current) return;
          pendingRef.current = null;
          setPending(null);
          setErrorFor(controlKey, errorText(error, t));
          if (isObject(error) && error.code === 'password-required') {
            setPasswordOpen(true);
          }
          if (isObject(error) && (error.code === 'read-only' || error.status === 403)) {
            load(false);
          }
        });
      }

      function copyToClipboard(id, text) {
        if (stateRef.current !== null && stateRef.current.readOnly === true) return;
        if (!isNonEmptyString(text)) return;
        copyText(text).then(function onCopied(ok) {
          if (!mountedRef.current) return;
          setCopied({ id: id, ok: ok === true });
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(function clearCopied() {
            copyTimerRef.current = null;
            if (mountedRef.current) setCopied(null);
          }, COPY_MS);
        });
      }

      function commitPort(rawText) {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentNet = current !== null && isObject(current.network) ? current.network : null;
        const text = rawText === null || rawText === undefined ? '' : String(rawText).trim();
        const value = Number(text);
        if (text === '' || !isFinite(value) || !Number.isInteger(value) || value < PORT_MIN || value > PORT_MAX) {
          setErrorFor('port', t('errPort'));
          return;
        }
        if (currentNet !== null && typeof currentNet.port === 'number' && currentNet.port === value) {
          setPortDraft(null);
          return;
        }
        applyPatch({ port: value }, 'port', 'network');
      }

      function commitChatPort(rawText) {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentChat = current !== null && isObject(current.chat) ? current.chat : null;
        const text = rawText === null || rawText === undefined ? '' : String(rawText).trim();
        const value = Number(text);
        if (text === '' || !isFinite(value) || !Number.isInteger(value) || value < PORT_MIN || value > PORT_MAX) {
          setErrorFor('chatPort', t('errPort'));
          return;
        }
        if (currentChat !== null && typeof currentChat.port === 'number' && currentChat.port === value) {
          setChatPortDraft(null);
          return;
        }
        applyPatch({ chatPort: value }, 'chatPort', 'chat');
      }

      function commitExpiry(rawText) {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentNet = current !== null && isObject(current.network) ? current.network : null;
        const currentValue = currentNet !== null && typeof currentNet.expiresAt === 'number' && isFinite(currentNet.expiresAt) ? currentNet.expiresAt : null;
        const text = rawText === null || rawText === undefined ? '' : String(rawText).trim();
        if (text === '') {
          if (currentValue === null) {
            setExpiryDraft(null);
            return;
          }
          applyPatch({ expiresAt: null }, 'expiresAt', 'lan');
          return;
        }
        const epoch = fromLocalInput(text);
        if (epoch === null) {
          setErrorFor('expiresAt', t('errExpiry'));
          return;
        }
        if (currentValue !== null && toLocalInput(currentValue) === text) {
          setExpiryDraft(null);
          return;
        }
        applyPatch({ expiresAt: epoch }, 'expiresAt', 'lan');
      }

      /** Commit the chat-window custom expiry input (one-field chatExpiresAt POST). */
      function commitChatExpiry(rawText) {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentChat = current !== null && isObject(current.chat) ? current.chat : null;
        const currentValue = currentChat !== null && typeof currentChat.expiresAt === 'number' && isFinite(currentChat.expiresAt) ? currentChat.expiresAt : null;
        const text = rawText === null || rawText === undefined ? '' : String(rawText).trim();
        if (text === '') {
          if (currentValue === null) {
            setChatExpiryDraft(null);
            return;
          }
          applyPatch({ chatExpiresAt: null }, 'chatExpiresAt', 'chat');
          return;
        }
        const epoch = fromLocalInput(text);
        if (epoch === null) {
          setErrorFor('chatExpiresAt', t('errExpiry'));
          return;
        }
        if (currentValue !== null && toLocalInput(currentValue) === text) {
          setChatExpiryDraft(null);
          return;
        }
        applyPatch({ chatExpiresAt: epoch }, 'chatExpiresAt', 'chat');
      }

      /** Commit the workspace selector (one-field chatWorkspaceId POST; '' = default). */
      function commitChatWorkspace(rawValue) {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentChat = current !== null && isObject(current.chat) ? current.chat : null;
        const currentValue = currentChat !== null && isNonEmptyString(currentChat.selectedWorkspaceId) ? currentChat.selectedWorkspaceId : '';
        const value = rawValue === null || rawValue === undefined ? '' : String(rawValue);
        if (value === currentValue) return;
        clearControlErrors(['chatWorkspaceId']);
        applyPatch({ chatWorkspaceId: value === '' ? null : value }, 'chatWorkspaceId', 'chat');
      }

      function applyPassword() {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        if (passwordDraft.length === 0) {
          setErrorFor('passwordNew', t('passwordRequired'));
          return;
        }
        if (passwordDraft.length < PASSWORD_MIN_LENGTH) {
          setErrorFor('passwordNew', t('passwordShort'));
          return;
        }
        if (confirmDraft !== passwordDraft) {
          setErrorFor('confirm', t('passwordMismatch'));
          return;
        }
        clearControlErrors(['password', 'passwordNew', 'confirm']);
        applyPatch({ password: passwordDraft }, 'password', 'lan');
      }

      function cancelPasswordEditor() {
        setPasswordOpen(false);
        setPasswordDraft('');
        setConfirmDraft('');
        clearControlErrors(['password', 'passwordNew', 'confirm']);
      }

      function currentNetwork() {
        const current = stateRef.current;
        return current !== null && isObject(current.network) ? current.network : null;
      }

      /** Switch to the passwordless mode: always gated by the blocking warning. */
      function choosePasswordless() {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentNet = currentNetwork();
        if (currentNet !== null && currentNet.passwordless === true) return;
        clearControlErrors(['password', 'passwordless']);
        setDialog({ kind: 'passwordless' });
      }

      /** Switch back to password protection; requires an existing password. */
      function choosePasswordProtected() {
        if (pendingRef.current !== null) return;
        const current = stateRef.current;
        if (current !== null && current.readOnly === true) return;
        const currentNet = currentNetwork();
        const passwordless = currentNet !== null && currentNet.passwordless === true;
        const passwordSet = currentNet !== null && currentNet.passwordSet === true;
        if (!passwordless) return;
        if (passwordSet) {
          applyPatch({ passwordless: false }, 'passwordless', 'lan');
          return;
        }
        clearControlErrors(['passwordNew', 'confirm']);
        setPasswordOpen(true);
        setErrorFor('password', t('passwordlessNeedsPassword'));
      }

      /** The two risky opt-outs only commit after their warning is confirmed. */
      function confirmDialog() {
        const current = dialog;
        setDialog(null);
        if (!isObject(current)) return;
        if (current.kind === 'passwordless') {
          applyPatch({ passwordless: true }, 'passwordless', 'lan');
          return;
        }
        if (current.kind === 'chatToken') {
          applyPatch({ chatTokenRequired: false }, 'tokenRequired', 'chat');
        }
      }

      function cancelDialog() {
        setDialog(null);
      }

      const actions = {
        togglePortEnabled: function togglePortEnabled(next) {
          applyPatch({ portEnabled: next === true }, 'portEnabled', 'network');
        },
        changePort: function changePort(event) {
          setPortDraft(event.currentTarget.value);
          clearControlErrors(['port']);
        },
        blurPort: function blurPort() {
          if (portDraft === null || pendingRef.current !== null) return;
          commitPort(portDraft);
        },
        keyPort: function keyPort(event) {
          if (event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (portDraft === null || pendingRef.current !== null) return;
            commitPort(portDraft);
          } else if (event.key === 'Escape') {
            setPortDraft(null);
            clearControlErrors(['port']);
          }
        },
        toggleLanShared: function toggleLanShared(next) {
          applyPatch({ lanShared: next === true }, 'lanShared', 'lan');
        },
        choosePasswordless: choosePasswordless,
        choosePasswordProtected: choosePasswordProtected,
        togglePasswordEditor: function togglePasswordEditor() {
          setPasswordOpen(function flip(open) { return !open; });
        },
        changePassword: function changePassword(event) {
          setPasswordDraft(event.currentTarget.value);
          clearControlErrors(['passwordNew']);
        },
        changeConfirm: function changeConfirm(event) {
          setConfirmDraft(event.currentTarget.value);
          clearControlErrors(['confirm']);
        },
        keyPassword: function keyPassword(event) {
          if (event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            applyPassword();
          } else if (event.key === 'Escape') {
            cancelPasswordEditor();
          }
        },
        applyPassword: applyPassword,
        cancelPassword: cancelPasswordEditor,
        clearPassword: function clearPassword() {
          clearControlErrors(['password', 'confirm']);
          applyPatch({ password: '' }, 'password', 'lan');
        },
        changeExpiry: function changeExpiry(event) {
          const value = event.currentTarget.value;
          setExpiryDraft(value);
          clearControlErrors(['expiresAt']);
          if (expiryTimerRef.current !== null) clearTimeout(expiryTimerRef.current);
          expiryTimerRef.current = setTimeout(function commitAfterEdit() {
            expiryTimerRef.current = null;
            commitExpiry(value);
          }, EXPIRY_DEBOUNCE_MS);
        },
        blurExpiry: function blurExpiry() {
          if (expiryDraft === null) return;
          if (expiryTimerRef.current !== null) {
            clearTimeout(expiryTimerRef.current);
            expiryTimerRef.current = null;
          }
          commitExpiry(expiryDraft);
        },
        keyExpiry: function keyExpiry(event) {
          if (event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (expiryTimerRef.current !== null) {
              clearTimeout(expiryTimerRef.current);
              expiryTimerRef.current = null;
            }
            if (expiryDraft !== null) commitExpiry(expiryDraft);
          } else if (event.key === 'Escape') {
            if (expiryTimerRef.current !== null) {
              clearTimeout(expiryTimerRef.current);
              expiryTimerRef.current = null;
            }
            setExpiryDraft(null);
            clearControlErrors(['expiresAt']);
          }
        },
        selectExpiryPreset: function selectExpiryPreset(presetMs) {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          if (typeof presetMs !== 'number' || !isFinite(presetMs) || presetMs <= 0) return;
          if (expiryTimerRef.current !== null) {
            clearTimeout(expiryTimerRef.current);
            expiryTimerRef.current = null;
          }
          setExpiryCustomOpen(false);
          clearControlErrors(['expiresAt']);
          applyPatch({ expiresAt: Date.now() + presetMs }, 'expiresAt', 'lan');
        },
        selectExpiryNever: function selectExpiryNever() {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          if (expiryTimerRef.current !== null) {
            clearTimeout(expiryTimerRef.current);
            expiryTimerRef.current = null;
          }
          setExpiryCustomOpen(false);
          clearControlErrors(['expiresAt']);
          applyPatch({ expiresAt: null }, 'expiresAt', 'lan');
        },
        selectExpiryCustom: function selectExpiryCustom() {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          setExpiryCustomOpen(true);
        },
        changeChatExpiry: function changeChatExpiry(event) {
          const value = event.currentTarget.value;
          setChatExpiryDraft(value);
          clearControlErrors(['chatExpiresAt']);
          if (chatExpiryTimerRef.current !== null) clearTimeout(chatExpiryTimerRef.current);
          chatExpiryTimerRef.current = setTimeout(function commitAfterChatEdit() {
            chatExpiryTimerRef.current = null;
            commitChatExpiry(value);
          }, EXPIRY_DEBOUNCE_MS);
        },
        blurChatExpiry: function blurChatExpiry() {
          if (chatExpiryDraft === null) return;
          if (chatExpiryTimerRef.current !== null) {
            clearTimeout(chatExpiryTimerRef.current);
            chatExpiryTimerRef.current = null;
          }
          commitChatExpiry(chatExpiryDraft);
        },
        keyChatExpiry: function keyChatExpiry(event) {
          if (event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (chatExpiryTimerRef.current !== null) {
              clearTimeout(chatExpiryTimerRef.current);
              chatExpiryTimerRef.current = null;
            }
            if (chatExpiryDraft !== null) commitChatExpiry(chatExpiryDraft);
          } else if (event.key === 'Escape') {
            if (chatExpiryTimerRef.current !== null) {
              clearTimeout(chatExpiryTimerRef.current);
              chatExpiryTimerRef.current = null;
            }
            setChatExpiryDraft(null);
            clearControlErrors(['chatExpiresAt']);
          }
        },
        selectChatExpiryPreset: function selectChatExpiryPreset(presetMs) {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          if (typeof presetMs !== 'number' || !isFinite(presetMs) || presetMs <= 0) return;
          if (chatExpiryTimerRef.current !== null) {
            clearTimeout(chatExpiryTimerRef.current);
            chatExpiryTimerRef.current = null;
          }
          setChatExpiryCustomOpen(false);
          clearControlErrors(['chatExpiresAt']);
          applyPatch({ chatExpiresAt: Date.now() + presetMs }, 'chatExpiresAt', 'chat');
        },
        selectChatExpiryNever: function selectChatExpiryNever() {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          if (chatExpiryTimerRef.current !== null) {
            clearTimeout(chatExpiryTimerRef.current);
            chatExpiryTimerRef.current = null;
          }
          setChatExpiryCustomOpen(false);
          clearControlErrors(['chatExpiresAt']);
          applyPatch({ chatExpiresAt: null }, 'chatExpiresAt', 'chat');
        },
        selectChatExpiryCustom: function selectChatExpiryCustom() {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          setChatExpiryCustomOpen(true);
        },
        changeChatWorkspace: function changeChatWorkspace(event) {
          const value = event !== null && event !== undefined && event.currentTarget !== undefined && event.currentTarget !== null
            ? event.currentTarget.value
            : '';
          commitChatWorkspace(value);
        },
        toggleChatEnabled: function toggleChatEnabled(next) {
          applyPatch({ chatEnabled: next === true }, 'chatEnabled', 'chat');
        },
        toggleChatTokenRequired: function toggleChatTokenRequired(next) {
          if (pendingRef.current !== null) return;
          const current = stateRef.current;
          if (current !== null && current.readOnly === true) return;
          if (next !== true) {
            clearControlErrors(['tokenRequired']);
            setDialog({ kind: 'chatToken' });
            return;
          }
          applyPatch({ chatTokenRequired: true }, 'tokenRequired', 'chat');
        },
        changeChatPort: function changeChatPort(event) {
          setChatPortDraft(event.currentTarget.value);
          clearControlErrors(['chatPort']);
        },
        blurChatPort: function blurChatPort() {
          if (chatPortDraft === null || pendingRef.current !== null) return;
          commitChatPort(chatPortDraft);
        },
        keyChatPort: function keyChatPort(event) {
          if (event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (chatPortDraft === null || pendingRef.current !== null) return;
            commitChatPort(chatPortDraft);
          } else if (event.key === 'Escape') {
            setChatPortDraft(null);
            clearControlErrors(['chatPort']);
          }
        },
        rotateToken: function rotateToken() {
          applyPatch({ rotateChatToken: true }, 'rotateToken', 'chat');
        },
        toggleReveal: function toggleReveal() {
          setRevealToken(function flip(shown) { return !shown; });
        },
        copy: copyToClipboard,
        refresh: function refresh() {
          load(true);
        },
        retry: function retry() {
          load(true);
        },
      };

      const busy = pending !== null;
      const pendingKey = pending !== null && isNonEmptyString(pending.key) ? pending.key : null;
      const disabled = readOnly || busy;
      const portValue = portDraft !== null ? portDraft : (net !== null && typeof net.port === 'number' ? String(net.port) : '');
      const chatPortValue = chatPortDraft !== null ? chatPortDraft : (chat !== null && typeof chat.port === 'number' ? String(chat.port) : '');
      const expiryValue = expiryDraft !== null ? expiryDraft : toLocalInput(expiresAtValue);
      const chatExpiryValue = chatExpiryDraft !== null ? chatExpiryDraft : toLocalInput(chatExpiresAtValue);
      const errorFor = function errorFor(key) {
        const value = errors[key];
        return isNonEmptyString(value) ? value : null;
      };
      const flashFor = function flashFor(card) {
        return flash !== null && flash.card === card && isNonEmptyString(flash.text) ? flash.text : null;
      };
      const commonCardProps = {
        t: t,
        busy: busy,
        disabled: disabled,
        readOnly: readOnly,
        pendingKey: pendingKey,
        errorFor: errorFor,
        copied: copied,
        actions: actions,
      };

      try {
        // Reading the tick keeps this render subscribed to locale changes.
        void localeTick;

        const children = [];
        children.push(h('style', { key: 'style' }, STYLES));
        children.push(h('header', { className: 'dslla-head', key: 'head' },
          h('h2', { className: 'dslla-title' }, t('title')),
          h('p', { className: 'dslla-intro' }, t('intro'))));

        if (readOnly) {
          children.push(h('div', { className: 'dslla-banner dslla-banner-warn', role: 'status', key: 'readonly' }, t('readOnlyNotice')));
        }
        if (pollError !== null && state !== null) {
          children.push(h('div', { className: 'dslla-banner dslla-banner-warn', role: 'status', key: 'stale' }, t('staleWarning')));
        }

        if (view.status === 'loading') {
          children.push(h('div', { className: 'dslla-card', key: 'loading' },
            h('div', { className: 'dslla-loading', role: 'status' }, t('loading'))));
        } else if (view.status === 'error') {
          children.push(h('div', { className: 'dslla-card', key: 'load-error' },
            h('div', { className: 'dslla-card-head' },
              h('div', { className: 'dslla-card-title' }, t('loadFailed'))),
            h('div', { className: 'dslla-load-body' },
              h('div', { className: 'dslla-banner dslla-banner-error', role: 'alert' }, isNonEmptyString(view.error) ? view.error : t('unknownError')),
              h('div', null, h(Button, { onClick: actions.retry, label: t('retry') }, t('retry'))))));
        } else if (state !== null) {
          children.push(h(NetworkCard, Object.assign({}, commonCardProps, {
            key: 'network-card',
            net: net,
            portValue: portValue,
            flash: flashFor('network'),
          })));
          children.push(h(LanCard, Object.assign({}, commonCardProps, {
            key: 'lan-card',
            net: net,
            expiryValue: expiryValue,
            now: now,
            expiryCustomOpen: expiryCustomOpen,
            passwordOpen: passwordOpen,
            passwordDraft: passwordDraft,
            confirmDraft: confirmDraft,
            flash: flashFor('lan'),
          })));
          children.push(h(ChatCard, Object.assign({}, commonCardProps, {
            key: 'chat-card',
            chat: chat,
            host: host,
            chatPortValue: chatPortValue,
            chatExpiryValue: chatExpiryValue,
            chatExpiryCustomOpen: chatExpiryCustomOpen,
            now: now,
            revealToken: revealToken,
            flash: flashFor('chat'),
          })));
        }

        children.push(h('div', { className: 'dslla-footer', key: 'footer' },
          h(Button, { disabled: disabled, onClick: actions.refresh, label: t('refresh') }, t('refresh')),
          h('span', { className: 'dslla-footer-note' }, t('autoRefresh')),
          state !== null && typeof state.asOf === 'number' && isFinite(state.asOf)
            ? h('span', { className: 'dslla-footer-note' }, t('lastUpdated', { time: formatClock(state.asOf) }))
            : null));

        if (dialog !== null && isObject(dialog) && typeof dialog.kind === 'string'
          && Object.prototype.hasOwnProperty.call(DIALOG_CONTENT, dialog.kind)) {
          children.push(h(SecurityDialog, {
            key: 'dialog',
            t: t,
            content: DIALOG_CONTENT[dialog.kind],
            onCancel: cancelDialog,
            onConfirm: confirmDialog,
          }));
        }

        return h('div', { className: 'dslla-page' }, children);
      } catch (error) {
        // Never blank the settings shell: degrade to an inline alert.
        return h('div', { className: 'dslla-page' },
          h('style', null, STYLES),
          h('div', { className: 'dslla-banner dslla-banner-error', role: 'alert' },
            'LAN access: ' + messageOf(error)));
      }
    }

    /* ------------------------------------------------------------------ */
    /* Plugin export.                                                     */
    /* ------------------------------------------------------------------ */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('lanAccess');
        ctx.effect(function registerZh() {
          return ctx.locale.register('lanAccess', 'zh', DICT_ZH);
        }, 'dsh-lan-access: zh dictionary');
        ctx.effect(function registerEn() {
          return ctx.locale.register('lanAccess', 'en', DICT_EN);
        }, 'dsh-lan-access: en dictionary');

        ctx.slots.inject('settings.section', function registerSection() {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'lan-access',
            order: 60,
            label: function sectionLabel() { return t('nav'); },
            inject: function sectionInjected() {
              return { t: t, locale: ctx.locale };
            },
          }, Page);
        });
      },
    };
  },
});
