window.__ModuleLoader__.load({
  id: '@local/dsh-lan-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const PANEL_ID = 'lan-sync';
    const NS = 'lan-sync';
    const API_BASE = '/dsh-lan-sync';
    const POLL_MS = 5000;
    const LOG_LIMIT = 100;
    const ITEM_LIMIT = 30;
    const AUTO_PRESETS = [0, 5, 15, 30, 60];

    const zh = {
      panel: '局域网同步',
      title: 'SSH 备份',
      subtitle: '通过 SSH 把本机会话与工作区文件备份到自建服务器，并在设备之间安全同步。',
      headerMeta: '本机：{name} · 频道：{channel} · 服务器：{target}',
      refresh: '刷新',
      refreshing: '刷新中…',
      refreshHint: '刷新状态并测试服务器连接；有未保存的修改时会先保存。',
      retry: '重试',
      cancel: '取消',
      working: '处理中…',
      dismiss: '关闭提示',
      busyBanner: '正在执行备份任务，部分操作暂时不可用。',
      loading: '正在读取备份状态…',
      cannotLoadTitle: '无法加载备份状态',
      unsaved: '有未保存的修改',
      staleWarning: '状态刷新失败，当前显示的是上次获取的状态。',
      errRouteMissing: '无法连接备份服务：后端路由不可用。请确认插件已安装并启用，然后重试。',
      errUnauthorized: '未授权或会话已过期，请刷新页面后重试。',
      errServiceUnavailable: '备份服务暂时不可用，请稍后重试。',
      errNetwork: '网络请求失败，无法连接 DSH 服务。',
      errBusy: '有备份任务正在执行，请稍后再试。',
      errUnknown: '请求失败，请稍后重试。',
      errBadStatus: '备份服务返回了无法识别的状态。',
      formInvalid: '请先修正标红的设置项。',
      never: '从未',
      lastError: '最近错误',
      sectionSsh: 'SSH 服务器',
      sectionSshHint: '填写 SSH 目标、密钥路径与服务器上的备份目录。插件只使用私钥路径，不读取或显示私钥内容。',
      sshTargetLabel: 'SSH 目标',
      sshTargetPlaceholder: '例如 ch 或 user@host',
      sshTargetHint: 'SSH 配置中的别名，或 user@host。使用别名时请先在 ssh_config 中配好密钥。',
      sshPortLabel: '端口',
      sshPortHint: '默认 22。',
      sshKeyPathLabel: '私钥路径',
      sshKeyPathPlaceholder: '~/.ssh/id_ed25519_dsh_hub',
      sshKeyPathHint: '本机私钥文件路径（支持 ~），只发送路径，不读取内容。',
      remoteRootLabel: '服务器备份目录',
      remoteRootPlaceholder: '~/.dsh-lan-sync-hub',
      remoteRootHint: '服务器上的备份根目录（支持 ~）；清理只会影响这里的频道数据。',
      channelLabel: '频道',
      channelPlaceholder: 'default',
      channelHint: '1–64 位字母、数字、点、下划线或连字符。两台设备应使用同一个频道备份同一个逻辑工作区。',
      channelInvalid: '频道只能包含字母、数字、点、下划线或连字符，长度 1–64。',
      targetRequired: '请填写 SSH 目标。',
      portInvalid: '端口必须是 1–65535 之间的整数。',
      keyPathRequired: '请填写私钥路径。',
      remoteRootRequired: '请填写服务器备份目录。',
      save: '保存设置',
      saving: '保存中…',
      saveOk: '设置已保存。',
      saveFailed: '保存失败：{message}',
      test: '测试连接',
      testing: '测试中…',
      testHint: '测试连接会先保存未保存的修改，再通过 SSH 检查服务器、安装或更新服务器助手，并读取备份状态。',
      testOk: '连接成功：{host}',
      testFailed: '测试失败：{message}',
      testNotRun: '尚未测试连接',
      testNotRunHint: '点击“测试连接”检查 SSH、Python 与服务器助手。',
      testOutdated: '设置已修改，保存并测试后更新连接信息。',
      connHost: '服务器主机',
      connPython: 'Python',
      connHelper: '助手版本',
      connCheckedAt: '最近检查',
      connError: '连接错误',
      serverHelperUnknown: '未知',
      sectionWorkspace: '本机工作区',
      sectionWorkspaceHint: '选择要备份的 DSH 工作区，并决定是否同时备份工作区文件。',
      workspaceLabel: '工作区',
      workspacePlaceholder: '请选择工作区',
      workspaceEmpty: '没有可用的本地工作区。',
      workspacePath: '本地路径',
      workspaceMissing: '{id}（本地未找到）',
      workspaceNote: '一个频道对应一个逻辑工作区；两台设备应使用相同的频道，各自选择本机对应的工作区，不要把不同工作区混在同一个频道里。',
      workspaceSaveNote: '工作区、文件同步与自动同步设置会和 SSH 设置一起保存；修改后请点击“保存设置”。',
      syncFiles: '同时备份工作区文件',
      syncFilesHint: '关闭后只备份会话；本机已有的文件记录会保留在服务端，不会因为关闭而被建议清理。',
      autoSyncLabel: '自动备份',
      autoSyncOff: '关闭',
      autoSyncEvery: '每 {minutes} 分钟',
      autoSyncCustom: '每 {minutes} 分钟（当前值）',
      autoSyncHint: '按间隔在后台执行一次 SSH 备份；关闭后仅手动备份。',
      clientIdentity: '本机标识',
      clientName: '名称',
      clientId: '标识',
      clientPlatform: '平台',
      clientIdentityHint: '标识由本机自动生成并保持稳定，用于在服务端区分各客户端；两台设备应各自拥有不同的标识。',
      platformWindows: 'Windows',
      platformMac: 'macOS',
      platformLinux: 'Linux',
      platformUnknown: '其他',
      clientFallbackName: '未命名设备',
      sectionServer: '服务端备份',
      sectionServerHint: '查看服务器上已登记的客户端、备份总量与可清理建议。这里的服务端状态来自最近一次测试、同步或清理，轮询不会触发 SSH。',
      serverRefresh: '刷新状态',
      serverStateConnected: '已连接',
      serverStateError: '连接异常',
      serverStateIdle: '尚未测试',
      serverNotChecked: '尚未读取服务端状态',
      serverNotCheckedHint: '点击“测试连接”或“刷新状态”读取服务端备份信息。',
      serverErrorHint: '无法读取服务端状态：{message}',
      serverCheckedAt: '检查时间',
      serverHelperVersion: '助手版本',
      serverChannel: '频道',
      clientsTitle: '已登记的客户端',
      clientsEmpty: '服务器上还没有客户端记录；完成首次同步后会出现。',
      clientSelf: '本机',
      clientLastUpdated: '最近备份：{time}',
      clientCounts: '会话 {sessions} · 文件 {files}',
      clientWorkspace: '工作区：{workspace}',
      totalsTitle: '备份总量',
      totalSessions: '会话',
      totalFiles: '文件',
      totalSessionVersions: '会话版本',
      totalFileVersions: '文件版本',
      totalObjects: '对象',
      totalBytes: '占用空间',
      serverRetentionNote: '服务器会保留所有版本与记录，直到所有已登记客户端都不再保留某个会话或文件；服务端记录只会在你明确确认后清理，不会自动删除。',
      suggestionsTitle: '清理建议',
      cleanupWaitingTitle: '等待两个客户端',
      cleanupWaitingHint: '至少需要两个客户端登记备份记录，才能判断哪些服务端记录已经无人保留。当前已登记 {count} 个。',
      cleanupNoneTitle: '没有可清理的记录',
      cleanupNoneHint: '当前每个服务端会话和文件仍被至少一个客户端保留。',
      cleanupSessionsTitle: '会话',
      cleanupFilesTitle: '文件',
      cleanupSessionUnnamed: '未命名会话',
      cleanupMeta: '{size} · {versions} 个版本',
      cleanupVersionLine: '{sha} · {size} · {time}',
      cleanupButton: '清理服务端记录',
      cleanupConfirmTitle: '确认清理服务端记录？',
      cleanupConfirmText: '将永久删除服务端上的 {sessions} 条会话记录与 {files} 条文件记录，以及不再被任何客户端保留的对象。客户端本地记录不受影响。',
      cleanupConfirmHint: '这些记录已不被任何客户端保留；清理后无法从服务器恢复。',
      cleanupConfirmBtn: '确认清理',
      cleanupOk: '已清理服务端记录：会话 {sessions} 条、文件 {files} 条，删除对象 {objects} 个（{bytes}）。',
      cleanupFailed: '清理失败：{message}',
      cleanupNeedsSave: '有未保存的修改，请先保存设置再清理。',
      detailMore: '另有 {count} 项未展示',
      kindSession: '会话',
      kindFile: '文件',
      kindOther: '项目',
      ambiguousVersions: '{count} 个服务端版本',
      ambiguousCount: '共 {count} 项未列出详情',
      kindAttachment: '附件',
      missingAttachmentsTitle: '会话附件缺失',
      missingAttachmentsHint: '以下附件不在服务端，引用它们的会话可能无法继续；会话记录本身未被修改。',
      missingAttachmentSessions: '相关会话：{sessions}',
      resultAttachments: '附件：拉取 {fetched} · 上传 {uploaded} · 本地已有 {present}',
      reasonAttachmentNotOnServer: '服务端尚无此附件',
      reasonAttachmentFetchFailed: '下载失败',
      reasonAttachmentWriteFailed: '写入失败',
      reasonAttachmentMissingObject: '服务端缺少对象',
      reasonAttachmentHashMismatch: '校验和不一致',
      reasonAttachmentSizeMismatch: '大小不一致',
      reasonAttachmentUnreadable: '无法读取',
      reasonAttachmentInvalidObject: '附件对象无效',
      reasonAttachmentSymlink: '附件路径是符号链接，已跳过',
      reasonAttachmentNotRegular: '附件不是普通文件，已跳过',
      reasonAttachmentCheckFailed: '无法检查本地附件',
      reasonAttachmentUnsupported: '当前 DSH 版本不支持附件同步',
      reasonInvalidSession: '会话无效或无法读取，已跳过',
      reasonUnreadable: '无法读取',
      reasonMalformed: '会话日志格式异常',
      reasonSymlink: '符号链接已跳过',
      reasonNotRegularFile: '不是普通文件，已跳过',
      reasonUnsupported: '不支持的文件类型',
      reasonTooLarge: '文件过大，已跳过',
      reasonNotMaterialized: '内容尚未落盘，已跳过',
      reasonMaxFiles: '超过文件数量上限，已跳过',
      reasonTombstoned: '本机已删除过，未自动拉取',
      reasonOrphan: '服务端孤立记录，已跳过',
      reasonNotInCatalog: '服务端目录中不存在，已跳过',
      reasonUnavailable: '当前不可用',
      reasonImportFailed: '导入失败',
      reasonPullFailed: '拉取失败',
      reasonHeld: '暂时无法读取，保留上次记录',
      sectionSync: '同步',
      syncHint: '立即执行一次 SSH 备份：上传本机新增的会话与文件，并拉取服务端上唯一且本机缺失的记录；存在多个版本或客户端内容不一致的记录不会自动拉取，也不会覆盖或删除本机记录。',
      syncNow: '立即同步',
      syncing: '同步中…',
      syncNeedsConfig: '请先填写并保存 SSH 与工作区设置，再执行同步。',
      syncNeedsSave: '有未保存的修改，请先保存设置再同步。',
      lastSyncAt: '最近同步：{time}',
      syncOk: '同步完成。',
      syncPartial: '同步完成，但有错误，请查看下方结果详情。',
      syncMissingAttachments: '同步完成，但有 {count} 个会话附件缺失，相关会话可能无法继续。',
      syncFailed: '同步失败：{message}',
      resultTitle: '最近一次同步',
      resultNone: '还没有同步记录。点击“立即同步”开始第一次备份。',
      resultOk: '成功',
      resultPartial: '部分完成',
      resultWarning: '有警告',
      resultFailed: '失败',
      resultTrigger: '触发方式',
      resultChannel: '频道',
      triggerManual: '手动',
      triggerAuto: '自动',
      statPulledSessions: '拉取会话',
      statPulledFiles: '拉取文件',
      statPushedSessions: '推送会话',
      statPushedFiles: '推送文件',
      statUploadedObjects: '上传对象',
      ambiguousTitle: '内容不一致，未自动拉取',
      ambiguousNone: '没有内容不一致的记录。',
      ambiguousHint: '同一会话或文件在不同客户端或服务端存在不同版本时不会自动拉取，以免覆盖本机记录；所有版本仍保留在服务器上。',
      skippedTitle: '本机跳过',
      skippedNone: '没有被跳过的记录。',
      skippedHint: '无效或无法读取的本机会话/文件不会被当作删除，也不会产生清理建议。',
      errorsTitle: '错误',
      logTitle: '运行日志',
      logEmpty: '还没有日志。',
      logTruncated: '仅显示最近 {count} 条日志。',
    };

    const en = {
      panel: 'LAN Sync',
      title: 'SSH Backup',
      subtitle: 'Back up conversations and workspace files from this device to your own server over SSH, and sync them safely between devices.',
      headerMeta: 'Device: {name} · Channel: {channel} · Server: {target}',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      refreshHint: 'Refresh status and test the server connection; unsaved changes are saved first.',
      retry: 'Retry',
      cancel: 'Cancel',
      working: 'Working…',
      dismiss: 'Dismiss',
      busyBanner: 'A backup task is running; some actions are temporarily unavailable.',
      loading: 'Loading backup status…',
      cannotLoadTitle: 'Unable to load backup status',
      unsaved: 'Unsaved changes',
      staleWarning: 'Status refresh failed; showing the last known status.',
      errRouteMissing: 'Cannot reach the backup service: the backend route is unavailable. Make sure the plugin is installed and enabled, then retry.',
      errUnauthorized: 'Not authorized or the session expired. Refresh the page and try again.',
      errServiceUnavailable: 'The backup service is temporarily unavailable. Try again later.',
      errNetwork: 'Network request failed; cannot reach the DSH service.',
      errBusy: 'A backup task is running; try again shortly.',
      errUnknown: 'Request failed; try again later.',
      errBadStatus: 'The backup service returned an unrecognized status.',
      formInvalid: 'Fix the highlighted settings first.',
      never: 'Never',
      lastError: 'Last error',
      sectionSsh: 'SSH server',
      sectionSshHint: 'Set the SSH target, key path, and backup root on the server. The plugin uses only the key path; it never reads or displays private key contents.',
      sshTargetLabel: 'SSH target',
      sshTargetPlaceholder: 'e.g. ch or user@host',
      sshTargetHint: 'An SSH config alias or user@host. For an alias, configure the key in ssh_config first.',
      sshPortLabel: 'Port',
      sshPortHint: 'Defaults to 22.',
      sshKeyPathLabel: 'Private key path',
      sshKeyPathPlaceholder: '~/.ssh/id_ed25519_dsh_hub',
      sshKeyPathHint: 'Local private key file path (supports ~); only the path is sent, never its contents.',
      remoteRootLabel: 'Remote backup root',
      remoteRootPlaceholder: '~/.dsh-lan-sync-hub',
      remoteRootHint: 'Backup root on the server (supports ~); cleanup only affects channel data under this root.',
      channelLabel: 'Channel',
      channelPlaceholder: 'default',
      channelHint: '1–64 letters, digits, dots, underscores, or hyphens. Both devices should use the same channel for the same logical workspace.',
      channelInvalid: 'Channel must be 1–64 characters: letters, digits, dots, underscores, or hyphens.',
      targetRequired: 'Enter an SSH target.',
      portInvalid: 'Port must be a whole number between 1 and 65535.',
      keyPathRequired: 'Enter a private key path.',
      remoteRootRequired: 'Enter a remote backup root.',
      save: 'Save settings',
      saving: 'Saving…',
      saveOk: 'Settings saved.',
      saveFailed: 'Save failed: {message}',
      test: 'Test connection',
      testing: 'Testing…',
      testHint: 'Testing saves unsaved changes first, then checks the server over SSH, installs or updates the server helper, and reads backup state.',
      testOk: 'Connection OK: {host}',
      testFailed: 'Test failed: {message}',
      testNotRun: 'Not tested yet',
      testNotRunHint: 'Click "Test connection" to check SSH, Python, and the server helper.',
      testOutdated: 'Settings changed; save and test to refresh connection info.',
      connHost: 'Server host',
      connPython: 'Python',
      connHelper: 'Helper version',
      connCheckedAt: 'Last checked',
      connError: 'Connection error',
      serverHelperUnknown: 'Unknown',
      sectionWorkspace: 'Local workspace',
      sectionWorkspaceHint: 'Choose the DSH workspace to back up and whether workspace files are included with conversations.',
      workspaceLabel: 'Workspace',
      workspacePlaceholder: 'Select a workspace',
      workspaceEmpty: 'No local workspaces available.',
      workspacePath: 'Local path',
      workspaceMissing: '{id} (not found locally)',
      workspaceNote: 'One channel maps to one logical workspace. Both devices should use the same channel and select their local counterpart; never mix different workspaces in one channel.',
      workspaceSaveNote: 'Workspace, file sync, and auto-backup settings are saved together with the SSH settings; click "Save settings" after editing.',
      syncFiles: 'Back up workspace files too',
      syncFilesHint: 'When off, only conversations are backed up. Existing file records stay on the server and are not suggested for cleanup because of this switch.',
      autoSyncLabel: 'Automatic backup',
      autoSyncOff: 'Off',
      autoSyncEvery: 'Every {minutes} minutes',
      autoSyncCustom: 'Every {minutes} minutes (current)',
      autoSyncHint: 'Runs an SSH backup in the background at this interval; when off, backups are manual only.',
      clientIdentity: 'Device identity',
      clientName: 'Name',
      clientId: 'ID',
      clientPlatform: 'Platform',
      clientIdentityHint: 'The ID is generated locally and stays stable so the server can tell clients apart; each device should have its own ID.',
      platformWindows: 'Windows',
      platformMac: 'macOS',
      platformLinux: 'Linux',
      platformUnknown: 'Other',
      clientFallbackName: 'Unnamed device',
      sectionServer: 'Server backup',
      sectionServerHint: 'See registered clients, backup totals, and cleanup suggestions on the server. Server state comes from the latest test, sync, or cleanup; polling does not trigger SSH.',
      serverRefresh: 'Refresh',
      serverStateConnected: 'Connected',
      serverStateError: 'Connection error',
      serverStateIdle: 'Not tested',
      serverNotChecked: 'Server state not read yet',
      serverNotCheckedHint: 'Click "Test connection" or "Refresh" to read server backup state.',
      serverErrorHint: 'Cannot read server state: {message}',
      serverCheckedAt: 'Checked at',
      serverHelperVersion: 'Helper version',
      serverChannel: 'Channel',
      clientsTitle: 'Registered clients',
      clientsEmpty: 'No client records on the server yet; they appear after the first sync.',
      clientSelf: 'This device',
      clientLastUpdated: 'Last backup: {time}',
      clientCounts: 'Conversations {sessions} · Files {files}',
      clientWorkspace: 'Workspace: {workspace}',
      totalsTitle: 'Backup totals',
      totalSessions: 'Conversations',
      totalFiles: 'Files',
      totalSessionVersions: 'Conversation versions',
      totalFileVersions: 'File versions',
      totalObjects: 'Objects',
      totalBytes: 'Size',
      serverRetentionNote: 'The server keeps all versions and records until no registered client retains a conversation or file; server records are removed only after you explicitly confirm cleanup, never automatically.',
      suggestionsTitle: 'Cleanup suggestions',
      cleanupWaitingTitle: 'Waiting for two clients',
      cleanupWaitingHint: 'At least two clients must register backups before we can tell which server records nobody retains. Currently {count} registered.',
      cleanupNoneTitle: 'Nothing to clean up',
      cleanupNoneHint: 'Every server conversation and file is still retained by at least one client.',
      cleanupSessionsTitle: 'Conversations',
      cleanupFilesTitle: 'Files',
      cleanupSessionUnnamed: 'Untitled conversation',
      cleanupMeta: '{size} · {versions} versions',
      cleanupVersionLine: '{sha} · {size} · {time}',
      cleanupButton: 'Clean up server records',
      cleanupConfirmTitle: 'Clean up server records?',
      cleanupConfirmText: 'This permanently removes {sessions} conversation record(s) and {files} file record(s) from the server, plus objects no client retains anymore. Local client records are not affected.',
      cleanupConfirmHint: 'No client retains these records anymore; they cannot be restored from the server after cleanup.',
      cleanupConfirmBtn: 'Confirm cleanup',
      cleanupOk: 'Removed {sessions} conversation record(s) and {files} file record(s) from the server, deleting {objects} object(s) ({bytes}).',
      cleanupFailed: 'Cleanup failed: {message}',
      cleanupNeedsSave: 'You have unsaved changes; save settings before cleaning up.',
      detailMore: '{count} more not shown',
      kindSession: 'Conversation',
      kindFile: 'File',
      kindOther: 'Item',
      ambiguousVersions: '{count} server versions',
      ambiguousCount: '{count} item(s) without details',
      kindAttachment: 'Attachment',
      missingAttachmentsTitle: 'Missing conversation attachments',
      missingAttachmentsHint: 'These attachments are not available on the server; conversations referencing them may not continue. Conversation records were not modified.',
      missingAttachmentSessions: 'Sessions: {sessions}',
      resultAttachments: 'Attachments: fetched {fetched} · uploaded {uploaded} · present {present}',
      reasonAttachmentNotOnServer: 'Not on the server yet',
      reasonAttachmentFetchFailed: 'Download failed',
      reasonAttachmentWriteFailed: 'Write failed',
      reasonAttachmentMissingObject: 'Server object missing',
      reasonAttachmentHashMismatch: 'Checksum mismatch',
      reasonAttachmentSizeMismatch: 'Size mismatch',
      reasonAttachmentUnreadable: 'Unreadable',
      reasonAttachmentInvalidObject: 'Invalid attachment object',
      reasonAttachmentSymlink: 'Attachment path is a symbolic link; skipped',
      reasonAttachmentNotRegular: 'Attachment is not a regular file; skipped',
      reasonAttachmentCheckFailed: 'Could not check the local attachment',
      reasonAttachmentUnsupported: 'This DSH version does not support attachment sync',
      reasonInvalidSession: 'Invalid or unreadable conversation; skipped',
      reasonUnreadable: 'Unreadable',
      reasonMalformed: 'Malformed conversation log',
      reasonSymlink: 'Symbolic link; skipped',
      reasonNotRegularFile: 'Not a regular file; skipped',
      reasonUnsupported: 'Unsupported file type',
      reasonTooLarge: 'File too large; skipped',
      reasonNotMaterialized: 'Content not materialized yet; skipped',
      reasonMaxFiles: 'File count limit reached; skipped',
      reasonTombstoned: 'Deleted locally before; not pulled automatically',
      reasonOrphan: 'Orphaned server record; skipped',
      reasonNotInCatalog: 'Not present in the server catalog; skipped',
      reasonUnavailable: 'Currently unavailable',
      reasonImportFailed: 'Import failed',
      reasonPullFailed: 'Pull failed',
      reasonHeld: 'Unreadable for now; previous record retained',
      sectionSync: 'Sync',
      syncHint: 'Run an SSH backup now: upload new local conversations and files, and pull records that exist in exactly one server version and are missing locally. Records with multiple versions or divergent client content are not pulled automatically, and local records are never overwritten or deleted.',
      syncNow: 'Sync now',
      syncing: 'Syncing…',
      syncNeedsConfig: 'Fill in and save the SSH and workspace settings before syncing.',
      syncNeedsSave: 'You have unsaved changes; save settings before syncing.',
      lastSyncAt: 'Last sync: {time}',
      syncOk: 'Sync complete.',
      syncPartial: 'Sync completed with errors; see the result details below.',
      syncMissingAttachments: 'Sync complete, but {count} conversation attachment(s) are missing; affected conversations may not continue.',
      syncFailed: 'Sync failed: {message}',
      resultTitle: 'Last sync',
      resultNone: 'No sync has run yet. Click "Sync now" to start the first backup.',
      resultOk: 'OK',
      resultPartial: 'Completed with errors',
      resultWarning: 'Completed with warnings',
      resultFailed: 'Failed',
      resultTrigger: 'Trigger',
      resultChannel: 'Channel',
      triggerManual: 'Manual',
      triggerAuto: 'Automatic',
      statPulledSessions: 'Pulled conversations',
      statPulledFiles: 'Pulled files',
      statPushedSessions: 'Pushed conversations',
      statPushedFiles: 'Pushed files',
      statUploadedObjects: 'Uploaded objects',
      ambiguousTitle: 'Divergent content not pulled',
      ambiguousNone: 'No records with divergent content.',
      ambiguousHint: 'When the same conversation or file has different versions across clients or the server, it is not pulled automatically to avoid overwriting local data; all versions stay on the server.',
      skippedTitle: 'Skipped locally',
      skippedNone: 'Nothing was skipped.',
      skippedHint: 'Invalid or unreadable local conversations/files are not treated as deletions and do not create cleanup suggestions.',
      errorsTitle: 'Errors',
      logTitle: 'Activity log',
      logEmpty: 'No log entries yet.',
      logTruncated: 'Showing the most recent {count} entries.',
    };

    const REASON_KEYS = {
      invalid: 'reasonInvalidSession',
      'invalid-session': 'reasonInvalidSession',
      unreadable: 'reasonUnreadable',
      malformed: 'reasonMalformed',
      symlink: 'reasonSymlink',
      'not-materialized': 'reasonNotMaterialized',
      'not-regular-file': 'reasonNotRegularFile',
      'unsupported-file': 'reasonUnsupported',
      'too-large': 'reasonTooLarge',
      'max-files': 'reasonMaxFiles',
      'tombstoned': 'reasonTombstoned',
      orphan: 'reasonOrphan',
      'not-in-catalog': 'reasonNotInCatalog',
      unavailable: 'reasonUnavailable',
      'import-failed': 'reasonImportFailed',
      'pull-failed': 'reasonPullFailed',
      held: 'reasonHeld',
    };
    // Host `missingAttachments[].reason` values (additive attachment protocol).
    // Unknown values are shown verbatim.
    const ATTACHMENT_REASON_KEYS = {
      'not-on-server': 'reasonAttachmentNotOnServer',
      'fetch-failed': 'reasonAttachmentFetchFailed',
      'write-failed': 'reasonAttachmentWriteFailed',
      'missing-object': 'reasonAttachmentMissingObject',
      'hash-mismatch': 'reasonAttachmentHashMismatch',
      'size-mismatch': 'reasonAttachmentSizeMismatch',
      unreadable: 'reasonAttachmentUnreadable',
      'invalid-object': 'reasonAttachmentInvalidObject',
      'invalid-sha': 'reasonAttachmentInvalidObject',
      missing: 'reasonAttachmentNotOnServer',
      symlink: 'reasonAttachmentSymlink',
      'not-regular-file': 'reasonAttachmentNotRegular',
      'check-failed': 'reasonAttachmentCheckFailed',
      unsupported: 'reasonAttachmentUnsupported',
      unavailable: 'reasonUnavailable',
    };
    const KIND_KEYS = { session: 'kindSession', file: 'kindFile' };
    const TRIGGER_KEYS = { manual: 'triggerManual', auto: 'triggerAuto' };
    const PLATFORM_KEYS = {
      win32: 'platformWindows',
      windows: 'platformWindows',
      darwin: 'platformMac',
      mac: 'platformMac',
      macos: 'platformMac',
      linux: 'platformLinux',
    };

    const fallbackT = (key) => key;

    function shortSha(value) {
      if (typeof value !== 'string' || value === '') return '';
      return value.length > 10 ? `${value.slice(0, 10)}…` : value;
    }

    function formatTime(value) {
      if (!value) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      try {
        return date.toLocaleString();
      } catch {
        return date.toISOString();
      }
    }

    function formatClock(value) {
      if (!value) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    // Error fields on the HTTP API may be plain strings or {code, message}
    // objects (as with the transport's SshTransportError). Normalize both.
    function errorText(value) {
      if (value === null || value === undefined) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (typeof value === 'object') {
        if (typeof value.message === 'string' && value.message !== '') return value.message;
        if (value.error !== undefined && value.error !== value) {
          const nested = errorText(value.error);
          if (nested !== '') return nested;
        }
        if (typeof value.code === 'string' && value.code !== '') return value.code;
      }
      return '';
    }

    function formatBytes(value) {
      const number = Number(value);
      if (!Number.isFinite(number) || number <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let size = number;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
      }
      const rounded = index === 0 ? Math.round(size) : Math.round(size * 10) / 10;
      return `${rounded} ${units[index]}`;
    }

    // Counts on the HTTP API may be numbers, arrays, or record maps.
    function countOf(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
      if (Array.isArray(value)) return value.length;
      if (value && typeof value === 'object') {
        if (typeof value.count === 'number' && Number.isFinite(value.count)) return Math.max(0, Math.round(value.count));
        if (Array.isArray(value.items)) return value.items.length;
        return Object.keys(value).length;
      }
      return 0;
    }

    function listOf(value) {
      return Array.isArray(value) ? value : [];
    }

    function numberValue(value, fallback = 0) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (Array.isArray(value)) return value.length;
      return fallback;
    }

    function validChannel(value) {
      return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
    }

    function fromSettings(settings) {
      const source = settings && typeof settings === 'object' ? settings : {};
      const auto = Number(source.autoSyncMinutes);
      const port = Number(source.sshPort);
      return {
        sshTarget: typeof source.sshTarget === 'string' ? source.sshTarget : 'ch',
        sshPort: String(Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22),
        sshKeyPath: typeof source.sshKeyPath === 'string' ? source.sshKeyPath : '~/.ssh/id_ed25519_dsh_hub',
        remoteRoot: typeof source.remoteRoot === 'string' ? source.remoteRoot : '~/.dsh-lan-sync-hub',
        channel: typeof source.channel === 'string' ? source.channel : 'default',
        workspaceId: typeof source.workspaceId === 'string' ? source.workspaceId : '',
        syncFiles: source.syncFiles !== false,
        autoSyncMinutes: Number.isFinite(auto) && auto >= 0 && auto <= 1440 ? Math.round(auto) : 15,
      };
    }

    // Validate the editable form and normalize it into the /settings payload.
    function validateSettingsForm(form) {
      const source = form && typeof form === 'object' ? form : {};
      const errors = {};
      const sshTarget = typeof source.sshTarget === 'string' ? source.sshTarget.trim() : '';
      if (sshTarget === '') errors.sshTarget = 'targetRequired';
      const portText = typeof source.sshPort === 'number'
        ? String(source.sshPort)
        : typeof source.sshPort === 'string'
          ? source.sshPort.trim()
          : '';
      const port = Number(portText);
      if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) errors.sshPort = 'portInvalid';
      const sshKeyPath = typeof source.sshKeyPath === 'string' ? source.sshKeyPath.trim() : '';
      if (sshKeyPath === '') errors.sshKeyPath = 'keyPathRequired';
      const remoteRoot = typeof source.remoteRoot === 'string' ? source.remoteRoot.trim() : '';
      if (remoteRoot === '') errors.remoteRoot = 'remoteRootRequired';
      const channel = typeof source.channel === 'string' ? source.channel.trim() : '';
      if (!validChannel(channel)) errors.channel = 'channelInvalid';
      const autoNumber = Number(source.autoSyncMinutes);
      const autoSyncMinutes = Number.isFinite(autoNumber) && autoNumber >= 0 && autoNumber <= 1440 ? Math.round(autoNumber) : 0;
      return {
        ok: Object.keys(errors).length === 0,
        errors,
        payload: {
          sshTarget,
          sshPort: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22,
          sshKeyPath,
          remoteRoot,
          channel,
          workspaceId: typeof source.workspaceId === 'string' ? source.workspaceId.trim() : '',
          syncFiles: source.syncFiles === true,
          autoSyncMinutes,
        },
      };
    }

    // SSH/channel changes invalidate the cached server state; compare the raw
    // form values (the payload's port is a number, the form's is a string).
    function sshFieldSignature(value) {
      const source = value && typeof value === 'object' ? value : {};
      return [
        typeof source.sshTarget === 'string' ? source.sshTarget : '',
        String(source.sshPort === undefined || source.sshPort === null ? '' : source.sshPort),
        typeof source.sshKeyPath === 'string' ? source.sshKeyPath : '',
        typeof source.remoteRoot === 'string' ? source.remoteRoot : '',
        typeof source.channel === 'string' ? source.channel : '',
      ].join('\u0000');
    }

    function kindLabel(kind, t) {
      if (typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KIND_KEYS, kind)) return t(KIND_KEYS[kind]);
      return t('kindOther');
    }

    function triggerLabel(trigger, t) {
      if (typeof trigger !== 'string' || trigger === '') return '';
      if (Object.prototype.hasOwnProperty.call(TRIGGER_KEYS, trigger)) return t(TRIGGER_KEYS[trigger]);
      return trigger;
    }

    function platformLabel(platform, t) {
      if (typeof platform !== 'string' || platform === '') return t('platformUnknown');
      const normalized = platform.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(PLATFORM_KEYS, normalized)) return t(PLATFORM_KEYS[normalized]);
      return t('platformUnknown');
    }

    function reasonLabel(reason, t) {
      if (reason === null || reason === undefined || reason === '') return '—';
      if (typeof reason === 'object') return errorText(reason) || '—';
      if (typeof reason !== 'string') return String(reason);
      if (Object.prototype.hasOwnProperty.call(REASON_KEYS, reason)) return t(REASON_KEYS[reason]);
      return reason;
    }

    function attachmentReasonLabel(reason, t) {
      if (typeof reason !== 'string' || reason === '') return '';
      if (Object.prototype.hasOwnProperty.call(ATTACHMENT_REASON_KEYS, reason)) return t(ATTACHMENT_REASON_KEYS[reason]);
      return reason;
    }

    function suggestionsOf(server) {
      const suggestions = server && server.suggestions && typeof server.suggestions === 'object' ? server.suggestions : {};
      const sessions = listOf(suggestions.sessions);
      const files = listOf(suggestions.files);
      return {
        ready: suggestions.ready === true,
        sessions,
        files,
        total: sessions.length + files.length,
      };
    }

    // Normalize the sync result so the UI tolerates counts or lists in the
    // pulled/pushed/ambiguous buckets.
    function resultView(result) {
      const source = result && typeof result === 'object' ? result : {};
      const pulled = source.pulled && typeof source.pulled === 'object' ? source.pulled : {};
      const pushed = source.pushed && typeof source.pushed === 'object' ? source.pushed : {};
      const ambiguous = source.ambiguous && typeof source.ambiguous === 'object' ? source.ambiguous : {};
      const errors = listOf(source.errors);
      const error = errorText(source.error);
      const missingAttachments = listOf(source.missingAttachments)
        .map((item) => (typeof item === 'string' ? { sha256: item } : item))
        .filter((item) => item && typeof item === 'object');
      const attachmentsSource = source.attachments && typeof source.attachments === 'object' ? source.attachments : null;
      const attachments = attachmentsSource === null
        ? null
        : {
            fetched: countOf(attachmentsSource.fetched),
            uploaded: countOf(attachmentsSource.uploaded),
            present: countOf(attachmentsSource.present),
          };
      return {
        at: source.at || null,
        trigger: typeof source.trigger === 'string' ? source.trigger : '',
        channel: typeof source.channel === 'string' ? source.channel : '',
        pulledSessions: countOf(pulled.sessions),
        pulledFiles: countOf(pulled.files),
        pushedSessions: countOf(pushed.sessions),
        pushedFiles: countOf(pushed.files),
        uploadedObjects: countOf(source.uploadedObjects),
        ambiguousSessionCount: countOf(ambiguous.sessions),
        ambiguousFileCount: countOf(ambiguous.files),
        ambiguousSessions: listOf(ambiguous.sessions),
        ambiguousFiles: listOf(ambiguous.files),
        skipped: listOf(source.skipped),
        missingAttachments,
        attachments,
        errors,
        error,
        hasErrors: errors.length > 0 || source.ok === false || error !== '',
        failed: source.ok === false,
      };
    }

    async function apiRequest(path, { method = 'GET', body } = {}) {
      const init = {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      };
      if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      let response;
      try {
        response = await fetch(API_BASE + path, init);
      } catch (cause) {
        const error = new Error('');
        error.network = true;
        error.cause = cause;
        throw error;
      }
      let text = '';
      try {
        text = await response.text();
      } catch {
        text = '';
      }
      let data = null;
      if (text !== '') {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      const badResponse = data === null || typeof data !== 'object';
      if (!response.ok || badResponse) {
        const info = !badResponse ? data : {};
        const raw = info.error !== undefined ? info.error : info.message;
        const error = new Error(errorText(raw));
        error.status = response.status;
        const rawCode = raw && typeof raw === 'object' && typeof raw.code === 'string'
          ? raw.code
          : typeof info.code === 'string'
            ? info.code
            : '';
        error.code = rawCode || (badResponse ? 'bad-response' : `http-${response.status}`);
        throw error;
      }
      return data;
    }

    async function fetchStatus() {
      const data = await apiRequest('/status');
      if (!data || data.ok !== true || !data.settings || typeof data.settings !== 'object') {
        const error = new Error('');
        error.code = 'bad-status';
        error.status = 200;
        throw error;
      }
      return data;
    }

    function statusErrorMessage(error, t) {
      if (!error) return t('errUnknown');
      if (error.network) return t('errNetwork');
      if (error.code === 'bad-status') return t('errBadStatus');
      if (error.code === 'bad-response' || error.status === 404 || error.status === 405 || error.status === 501) return t('errRouteMissing');
      if (error.status === 401 || error.status === 403) return t('errUnauthorized');
      if (error.status === 503) {
        return error.message ? `${t('errServiceUnavailable')} ${error.message}` : t('errServiceUnavailable');
      }
      return error.message || t('errUnknown');
    }

    function actionErrorMessage(error, t) {
      if (!error) return t('errUnknown');
      if (error.network) return t('errNetwork');
      if (error.status === 409) return t('errBusy');
      if (error.status === 401 || error.status === 403) return t('errUnauthorized');
      if (error.status === 503) {
        return error.message ? `${t('errServiceUnavailable')} ${error.message}` : t('errServiceUnavailable');
      }
      if (error.status === 404 || error.status === 405 || error.status === 501) return error.message || t('errRouteMissing');
      if (error.message) return error.message;
      return t('errUnknown');
    }

    function kvRow(key, label, value, mono) {
      return h(
        'div',
        { key },
        h('dt', null, label),
        h('dd', { className: mono ? 'ls-mono' : undefined }, value),
      );
    }

    function formField({ key, id, label, error, hint, control }) {
      return h(
        'div',
        { className: 'ls-field', key },
        h('label', { htmlFor: id, className: 'ls-label' }, label),
        control,
        error ? h('p', { className: 'ls-field-error', role: 'alert' }, error) : null,
        hint ? h('p', { className: 'ls-hint' }, hint) : null,
      );
    }

    function clientRowView(entry, index, t) {
      const client = entry && typeof entry === 'object' ? entry : {};
      const name = typeof client.name === 'string' && client.name !== '' ? client.name : t('clientFallbackName');
      const id = typeof client.clientId === 'string' ? client.clientId : '';
      const updated = client.updatedAt ? formatTime(client.updatedAt) : t('never');
      return h(
        'li',
        { className: 'ls-peer', key: `client-${id || index}`, 'data-testid': 'server-client' },
        h(
          'div',
          { className: 'ls-peer-main' },
          h(
            'div',
            { className: 'ls-peer-title' },
            h('span', { className: 'ls-peer-name' }, name),
            client.isSelf === true ? h('span', { className: 'ls-badge brand' }, t('clientSelf')) : null,
            typeof client.platform === 'string' && client.platform !== ''
              ? h('span', { className: 'ls-badge idle' }, platformLabel(client.platform, t))
              : null,
          ),
          typeof client.workspaceTitle === 'string' && client.workspaceTitle !== ''
            ? h('div', { className: 'ls-peer-meta' }, t('clientWorkspace', { workspace: client.workspaceTitle }))
            : null,
          h(
            'div',
            { className: 'ls-peer-meta' },
            h('span', null, t('clientLastUpdated', { time: updated })),
            h('span', null, t('clientCounts', {
              sessions: countOf(client.sessions),
              files: countOf(client.files),
            })),
            id ? h('code', { className: 'ls-peer-id' }, id) : null,
          ),
        ),
      );
    }

    // One cleanup-suggestion entry (session: id/title; file: path).
    function suggestionItemView(entry, index, kind, t) {
      const item = entry && typeof entry === 'object' ? entry : {};
      const isSession = kind === 'session';
      const target = isSession ? item.id : item.path;
      const title = isSession && typeof item.title === 'string' && item.title !== '' ? item.title : '';
      const versions = listOf(item.versions);
      const targetNode = h('code', { className: 'ls-code' }, String(target || '—'));
      return h(
        'li',
        { className: 'ls-list-item warn', key: `suggestion-${kind}-${index}`, 'data-testid': 'cleanup-item' },
        isSession
          ? h('div', { className: 'ls-item-main' }, title || t('cleanupSessionUnnamed'))
          : h('div', { className: 'ls-item-main' }, targetNode),
        isSession ? h('div', { className: 'ls-item-sub' }, targetNode) : null,
        h(
          'div',
          { className: 'ls-item-sub' },
          t('cleanupMeta', { size: formatBytes(item.size), versions: versions.length }),
        ),
        versions.length > 0
          ? h(
              'div',
              { className: 'ls-item-sub ls-mono' },
              versions
                .map((version) =>
                  t('cleanupVersionLine', {
                    sha: shortSha(version && version.sha256),
                    size: formatBytes(version && version.size),
                    time: formatTime(version && version.addedAt),
                  }),
                )
                .join('  ·  '),
            )
          : null,
      );
    }

    function skippedItemView(item, index, t) {
      const isObject = item && typeof item === 'object';
      const kind = isObject && typeof item.kind === 'string' && item.kind !== '' ? item.kind : 'session';
      const target = isObject
        ? kind === 'file'
          ? item.path || item.id || ''
          : item.id || item.path || ''
        : String(item || '');
      const reason = isObject ? reasonLabel(item.reason, t) : '';
      const detail = isObject && typeof item.detail === 'string' ? item.detail : '';
      const message = isObject ? errorText(item.message !== undefined ? item.message : item.error) : '';
      const sub = [reason, detail, message].filter((part) => part && part !== '—').join(' · ');
      return h(
        'li',
        { className: 'ls-list-item', key: `skip-${index}` },
        h(
          'div',
          { className: 'ls-item-main' },
          h('span', { className: 'ls-item-kind' }, kindLabel(kind, t)),
          ' ',
          h('code', { className: 'ls-code' }, String(target || '—')),
        ),
        sub ? h('div', { className: 'ls-item-sub' }, sub) : null,
      );
    }

    function ambiguousItemView(item, index, fallbackKind, t) {
      const isObject = item && typeof item === 'object';
      const kind = isObject && typeof item.kind === 'string' && item.kind !== '' ? item.kind : fallbackKind;
      const target = isObject
        ? kind === 'file'
          ? item.path || item.id || ''
          : item.id || item.path || ''
        : String(item || '');
      const title = isObject && typeof item.title === 'string' ? item.title : '';
      const versions = isObject ? listOf(item.versions) : [];
      const main = title || target || '—';
      return h(
        'li',
        { className: 'ls-list-item warn', key: `ambiguous-${index}` },
        h(
          'div',
          { className: 'ls-item-main' },
          h('span', { className: 'ls-item-kind' }, kindLabel(kind, t)),
          ' ',
          h('code', { className: 'ls-code' }, String(main)),
        ),
        title && target && title !== target
          ? h('div', { className: 'ls-item-sub' }, h('code', { className: 'ls-code' }, String(target)))
          : null,
        versions.length > 0
          ? h('div', { className: 'ls-item-sub' }, t('ambiguousVersions', { count: versions.length }))
          : null,
      );
    }

    function errorItemView(item, index, t) {
      const message = errorText(item) || t('errUnknown');
      const isObject = item && typeof item === 'object';
      let detail = '';
      if (isObject) {
        const kind = typeof item.kind === 'string' && item.kind !== '' ? kindLabel(item.kind, t) : '';
        const target = item.id || item.path || '';
        detail = [kind, target ? String(target) : ''].filter(Boolean).join(' · ');
      }
      return h(
        'li',
        { className: 'ls-list-item warn', key: `error-${index}` },
        h('div', { className: 'ls-item-main' }, message),
        detail ? h('div', { className: 'ls-item-sub' }, detail) : null,
      );
    }

    // One host `missingAttachments` entry: {sha256, size?, reason, sessions}.
    function missingAttachmentView(item, index, t) {
      const entry = item && typeof item === 'object' ? item : {};
      const sha = typeof entry.sha256 === 'string' ? entry.sha256 : '';
      const sizeNumber = entry.size === undefined || entry.size === null ? NaN : Number(entry.size);
      const reason = attachmentReasonLabel(entry.reason, t);
      const sessions = listOf(entry.sessions).filter((id) => typeof id === 'string' && id !== '');
      const meta = [];
      if (Number.isFinite(sizeNumber)) meta.push(formatBytes(sizeNumber));
      if (reason !== '') meta.push(reason);
      if (sessions.length > 0) meta.push(t('missingAttachmentSessions', { sessions: sessions.join(', ') }));
      return h(
        'li',
        { className: 'ls-list-item warn', key: `missing-attachment-${sha || index}`, 'data-testid': 'missing-attachment' },
        h(
          'div',
          { className: 'ls-item-main' },
          h('span', { className: 'ls-item-kind' }, t('kindAttachment')),
          ' ',
          h('code', { className: 'ls-code', title: sha || undefined }, sha !== '' ? shortSha(sha) : '—'),
        ),
        meta.length > 0 ? h('div', { className: 'ls-item-sub' }, meta.join(' · ')) : null,
      );
    }

    function logRowView(entry, index) {
      const time = formatClock(entry && entry.time);
      const rawLevel = String((entry && entry.level) || 'info').toLowerCase();
      const tone = rawLevel === 'error' || rawLevel === 'warn' ? rawLevel : rawLevel === 'success' || rawLevel === 'ok' ? 'ok' : 'info';
      const message = typeof entry === 'string'
        ? entry
        : entry && typeof entry.message === 'string'
          ? entry.message
          : String((entry && entry.message) || '');
      return h(
        'li',
        { className: `ls-log-row ${tone}`, key: `log-${index}` },
        h('span', { className: 'ls-log-time' }, time),
        h('span', { className: 'ls-log-level' }, rawLevel || 'info'),
        h('span', { className: 'ls-log-msg' }, message),
      );
    }

    // -----------------------------------------------------------------------
    // Open-client session-list refresh after a sync (DSH 0.2.x).
    //
    // DSH's Web client keeps its own `ctx.sessions.list` snapshot and reloads
    // it from the host only on reconnect (`handleConnected` -> refreshList) or
    // when some action refreshes it. A session file imported by the SSH hub
    // does not emit `api-session/added` (the host only emits that for live
    // session creation), so an already-open client keeps showing an untitled
    // row (or no row at all) until it re-lists. The LAN Sync client watches its
    // own cached /status route (no SSH) and asks DSH's public client session
    // service to re-list after a sync or a server test. Projection-cache
    // priming on the host supplies the cold title; this only triggers the
    // client refresh and, for newly listed rows whose primed title is still
    // absent, asks the host for their projections (a read-only hydrate).
    // -----------------------------------------------------------------------
    const SESSION_WATCH_MS = 5000;

    function sessionListSnapshot(sessions) {
      try {
        const snapshot = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function'
          ? sessions.list.getSnapshot()
          : null;
        return snapshot && Array.isArray(snapshot.ids) ? snapshot : null;
      } catch {
        return null;
      }
    }

    function createSessionSyncRefresher(sessions) {
      let lastHandledKey = null;
      let inflight = null;

      async function refreshSessions() {
        if (!sessions || typeof sessions.refresh !== 'function') return false;
        const before = sessionListSnapshot(sessions);
        try {
          await sessions.refresh();
        } catch {
          return false;
        }
        // The list snapshot is published from a microtask-batched notifier;
        // yield once so the new rows are visible before diffing.
        await Promise.resolve();
        const after = sessionListSnapshot(sessions);
        if (after && before && typeof sessions.refreshProjections === 'function') {
          const previousIds = new Set(before.ids);
          const added = after.ids.filter((id) => !previousIds.has(id));
          const untitled = added.filter((id) => {
            const row = after.byId ? after.byId[id] : null;
            const title = row && typeof row.title === 'string' ? row.title.trim() : '';
            return title === '';
          });
          await Promise.all(
            untitled.map((id) =>
              Promise.resolve()
                .then(() => sessions.refreshProjections(id))
                .catch(() => undefined),
            ),
          );
        }
        return true;
      }

      function noteSync(result) {
        const pulled = result && result.pulled && typeof result.pulled === 'object'
          ? countOf(result.pulled.sessions)
          : 0;
        if (pulled <= 0) return Promise.resolve(false);
        const key = result && typeof result.at === 'string' && result.at !== '' ? result.at : null;
        if (key !== null && key === lastHandledKey) return Promise.resolve(false);
        const task = (async () => {
          const ok = await refreshSessions();
          if (ok && key !== null) lastHandledKey = key;
          return ok;
        })();
        inflight = task;
        task
          .finally(() => {
            if (inflight === task) inflight = null;
          })
          .catch(() => {});
        return task;
      }

      function refreshNow() {
        if (inflight) return inflight;
        return refreshSessions();
      }

      return { noteSync, refreshNow, refreshSessions, lastHandledKey: () => lastHandledKey };
    }

    function createSessionSyncWatcher(sessions, options = {}) {
      const readStatus = typeof options.readStatus === 'function' ? options.readStatus : () => fetchStatus();
      const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
        ? options.intervalMs
        : SESSION_WATCH_MS;
      const refresher = createSessionSyncRefresher(sessions);
      let seeded = false;
      let lastSyncAt = null;
      let lastCheckedAt = null;
      let inFlight = false;
      let stopped = false;
      let timer = null;

      async function poll() {
        if (stopped || inFlight) return;
        // Seed even while hidden (one read) so a sync that completed before the
        // tab became visible is still detected; afterwards hidden tabs skip.
        if (seeded && typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        inFlight = true;
        try {
          const data = await readStatus();
          if (stopped || !data || typeof data !== 'object') return;
          const result = data.lastResult && typeof data.lastResult === 'object' ? data.lastResult : null;
          const syncAt = typeof data.lastSyncAt === 'string' && data.lastSyncAt !== ''
            ? data.lastSyncAt
            : result && typeof result.at === 'string' && result.at !== ''
              ? result.at
              : null;
          const server = data.server && typeof data.server === 'object' ? data.server : null;
          const checkedAt = server && typeof server.checkedAt === 'string' && server.checkedAt !== ''
            ? server.checkedAt
            : null;
          if (!seeded) {
            seeded = true;
            lastSyncAt = syncAt;
            lastCheckedAt = checkedAt;
            return;
          }
          const syncChanged = syncAt !== null && syncAt !== lastSyncAt;
          const checkedChanged = checkedAt !== null && checkedAt !== lastCheckedAt;
          lastSyncAt = syncAt;
          lastCheckedAt = checkedAt;
          let refreshed = false;
          if (syncChanged) {
            if (result === null) refreshed = await refresher.refreshNow();
            else refreshed = await refresher.noteSync(result);
          }
          if (!refreshed && checkedChanged) {
            // A sync (including a push-only one that warmed restored caches) or
            // a connectivity test re-reads the cached server snapshot; it is a
            // good moment to pick up titles primed while the page was open.
            await refresher.refreshNow();
          }
        } catch {
          // The route is absent while the plugin is disabled/unloaded; ignore.
        } finally {
          inFlight = false;
        }
      }

      function start() {
        if (stopped) return () => {};
        // Seed from the current snapshot; the first poll must not re-list for
        // an old sync that the client already loaded with the page.
        void poll();
        timer = setInterval(() => {
          void poll();
        }, intervalMs);
        return () => {
          stopped = true;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
        };
      }

      return { poll, start, refresher };
    }

    function installSessionSyncRefresh(ctx) {
      if (typeof ctx.inject !== 'function') return;
      ctx.inject(['sessions'], (sessionCtx) => {
        const sessions = sessionCtx.sessions
          ?? (typeof sessionCtx.get === 'function' ? sessionCtx.get('sessions') : undefined);
        if (!sessions || typeof sessions.refresh !== 'function') return;
        const watcher = createSessionSyncWatcher(sessions);
        const startWatcher = () => watcher.start();
        if (typeof sessionCtx.effect === 'function') {
          sessionCtx.effect(startWatcher, 'lan-sync: session list refresh after sync');
        } else {
          startWatcher();
        }
      });
    }

    const CSS = `
      .ls-app {
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        min-height: 0;
        overflow: hidden;
        background: var(--dsw-alias-bg-base, #ffffff);
        color: var(--dsw-alias-label-primary, #1f2328);
        font-size: 13px;
        line-height: 1.55;
        text-align: left;
      }
      .ls-app *, .ls-app *::before, .ls-app *::after { box-sizing: border-box; }
      .ls-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
      .ls-container {
        width: 100%;
        max-width: 1180px;
        margin: 0 auto;
        padding: 22px 24px 56px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .ls-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
        padding-bottom: 12px;
        border-bottom: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
      }
      .ls-header-main { display: flex; align-items: flex-start; gap: 12px; min-width: 0; flex: 1 1 320px; }
      .ls-logo {
        flex: none;
        width: 38px;
        height: 38px;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 11px;
        border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 28%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 12%, var(--dsw-alias-bg-layer-1, #f7f8fa));
        color: var(--dsw-alias-brand-primary, #2f6fed);
      }
      .ls-heading { min-width: 0; }
      .ls-title {
        margin: 0;
        font-size: 19px;
        line-height: 1.3;
        font-weight: 680;
        letter-spacing: -0.01em;
        color: var(--dsw-alias-label-primary, #1f2328);
      }
      .ls-subtitle {
        margin: 3px 0 0;
        font-size: 12.5px;
        line-height: 1.55;
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        max-width: 720px;
      }
      .ls-meta { margin: 4px 0 0; font-size: 11px; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-header-side { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; padding-top: 2px; }
      .ls-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-height: 22px;
        padding: 1px 8px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1, #f7f8fa);
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        font-size: 11px;
        font-weight: 550;
        white-space: nowrap;
        line-height: 1.4;
      }
      .ls-pill.ok {
        color: var(--dsw-alias-state-success-primary, #1a7f37);
        border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 32%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 9%, transparent);
      }
      .ls-pill.err {
        color: var(--dsw-alias-state-error-primary, #cf222e);
        border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 32%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 9%, transparent);
      }
      .ls-pill.warn {
        color: var(--dsw-alias-state-warn-primary, #b26a00);
        border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 32%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 9%, transparent);
      }
      .ls-pill.brand {
        color: var(--dsw-alias-brand-primary, #2f6fed);
        border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 32%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 9%, transparent);
      }
      .ls-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
      .ls-badge {
        display: inline-flex;
        align-items: center;
        min-height: 20px;
        padding: 0 7px;
        border-radius: 6px;
        font-size: 10.5px;
        font-weight: 600;
        line-height: 1.4;
        border: 1px solid transparent;
        white-space: nowrap;
      }
      .ls-badge.ok {
        color: var(--dsw-alias-state-success-primary, #1a7f37);
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 12%, transparent);
        border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 26%, transparent);
      }
      .ls-badge.err {
        color: var(--dsw-alias-state-error-primary, #cf222e);
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 12%, transparent);
        border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 26%, transparent);
      }
      .ls-badge.warn {
        color: var(--dsw-alias-state-warn-primary, #b26a00);
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 12%, transparent);
        border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 26%, transparent);
      }
      .ls-badge.brand {
        color: var(--dsw-alias-brand-primary, #2f6fed);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 11%, transparent);
        border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 24%, transparent);
      }
      .ls-badge.idle {
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        background: var(--dsw-alias-bg-layer-2, #eef0f4);
        border-color: var(--dsw-alias-border-l1, #e3e6eb);
      }
      .ls-grid {
        display: grid;
        grid-template-columns: repeat(12, minmax(0, 1fr));
        gap: 14px;
        align-items: start;
      }
      .ls-span-7 { grid-column: span 7; }
      .ls-span-5 { grid-column: span 5; }
      .ls-span-12 { grid-column: span 12; }
      .ls-card {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 15px 17px 17px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #f7f8fa);
      }
      .ls-card-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      .ls-card-heading { min-width: 0; flex: 1 1 260px; }
      .ls-card-title {
        margin: 0;
        font-size: 14px;
        line-height: 1.4;
        font-weight: 660;
        color: var(--dsw-alias-label-primary, #1f2328);
      }
      .ls-card-hint {
        margin: 3px 0 0;
        font-size: 12px;
        line-height: 1.55;
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        max-width: 760px;
      }
      .ls-card-tools { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .ls-form { display: flex; flex-direction: column; gap: 11px; }
      .ls-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
      .ls-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .ls-label { font-size: 12px; font-weight: 560; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-input, .ls-select {
        width: 100%;
        min-height: 32px;
        padding: 5px 9px;
        border: 1px solid var(--dsw-alias-border-l2, #cfd5dd);
        border-radius: 8px;
        background: var(--dsw-alias-bg-base, #ffffff);
        color: var(--dsw-alias-label-primary, #1f2328);
        font: inherit;
        font-size: 12.5px;
        line-height: 1.5;
        transition: border-color 0.12s ease, box-shadow 0.12s ease;
      }
      .ls-input::placeholder { color: var(--dsw-alias-state-idle-primary, #8b949e); opacity: 0.85; }
      .ls-input:hover:not(:disabled), .ls-select:hover:not(:disabled) {
        border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 42%, var(--dsw-alias-border-l2, #cfd5dd));
      }
      .ls-input:focus, .ls-select:focus {
        outline: none;
        border-color: var(--dsw-alias-brand-primary, #2f6fed);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 16%, transparent);
      }
      .ls-input:disabled, .ls-select:disabled { opacity: 0.6; cursor: not-allowed; }
      .ls-mono-input { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 12px; }
      .ls-hint { margin: 0; font-size: 11.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-field-error { margin: 0; font-size: 11.5px; line-height: 1.55; color: var(--dsw-alias-state-error-primary, #cf222e); }
      .ls-input.ls-input-invalid, .ls-select.ls-input-invalid {
        border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 62%, var(--dsw-alias-border-l2, #cfd5dd));
      }
      .ls-input.ls-input-invalid:focus, .ls-select.ls-input-invalid:focus {
        border-color: var(--dsw-alias-state-error-primary, #cf222e);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 16%, transparent);
      }
      .ls-note {
        margin: 0;
        padding: 8px 10px;
        border-radius: 8px;
        background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #eef0f4) 65%, transparent);
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        font-size: 11.5px;
        line-height: 1.6;
      }
      .ls-note.warn {
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 8%, transparent);
        color: var(--dsw-alias-state-warn-primary, #b26a00);
      }
      .ls-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .ls-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 30px;
        padding: 3px 12px;
        border: 1px solid var(--dsw-alias-border-l2, #cfd5dd);
        border-radius: 8px;
        background: var(--dsw-alias-bg-base, #ffffff);
        color: var(--dsw-alias-label-primary, #1f2328);
        font: inherit;
        font-size: 12px;
        font-weight: 550;
        line-height: 1.4;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
      }
      .ls-btn:hover:not(:disabled) {
        background: var(--dsw-alias-bg-layer-2, #eef0f4);
        border-color: var(--dsw-alias-border-l2, #cfd5dd);
      }
      .ls-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #2f6fed); outline-offset: 2px; }
      .ls-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .ls-btn-primary {
        border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f6fed));
        background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f6fed));
        color: var(--dsw-alias-label-primary-foreground, #ffffff);
        font-weight: 600;
      }
      .ls-btn-primary:hover:not(:disabled) {
        background: var(--dsw-alias-button-primary-hover-fill, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f6fed)));
        border-color: var(--dsw-alias-button-primary-hover-fill, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f6fed)));
      }
      .ls-btn-danger {
        border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 48%, var(--dsw-alias-border-l2, #cfd5dd));
        color: var(--dsw-alias-state-error-primary, #cf222e);
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 6%, var(--dsw-alias-bg-base, #ffffff));
      }
      .ls-btn-danger:hover:not(:disabled) {
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 13%, var(--dsw-alias-bg-base, #ffffff));
      }
      .ls-btn-sm { min-height: 26px; padding: 2px 9px; font-size: 11.5px; border-radius: 7px; }
      .ls-btn-lg { min-height: 36px; padding: 5px 16px; font-size: 13px; border-radius: 9px; }
      .ls-unsaved-inline { font-size: 11px; color: var(--dsw-alias-state-warn-primary, #b26a00); }
      .ls-check { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; min-width: 0; }
      .ls-check input[type="checkbox"] {
        flex: none;
        width: 14px;
        height: 14px;
        margin: 3px 0 0;
        accent-color: var(--dsw-alias-brand-primary, #2f6fed);
        cursor: pointer;
      }
      .ls-check input[type="checkbox"]:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary, #2f6fed);
        outline-offset: 1px;
      }
      .ls-check-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .ls-check-title { font-size: 12.5px; font-weight: 550; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-check-hint { font-size: 11.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-alert {
        padding: 7px 10px;
        border-radius: 8px;
        border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 34%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 7%, transparent);
        color: var(--dsw-alias-state-error-primary, #cf222e);
        font-size: 12px;
        line-height: 1.55;
        word-break: break-word;
        white-space: pre-wrap;
      }
      .ls-kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 14px; margin: 0; }
      .ls-kv dt { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-kv dd { margin: 1px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-primary, #1f2328); word-break: break-all; }
      .ls-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 11.5px; }
      .ls-code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
        font-size: 11.5px;
        padding: 1px 5px;
        border-radius: 5px;
        background: var(--dsw-alias-bg-layer-2, #eef0f4);
        color: var(--dsw-alias-label-primary, #1f2328);
        word-break: break-all;
      }
      .ls-selected-workspace {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 8px 10px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 8px;
        background: var(--dsw-alias-bg-base, #ffffff);
      }
      .ls-selected-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; min-width: 0; }
      .ls-meta-label { font-size: 11px; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-info {
        display: flex;
        flex-direction: column;
        gap: 9px;
        margin: 0;
        padding: 10px 12px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 10px;
        background: var(--dsw-alias-bg-base, #ffffff);
      }
      .ls-info-row { display: grid; grid-template-columns: 104px minmax(0, 1fr); gap: 10px; align-items: start; }
      .ls-info-row dt { font-size: 11.5px; font-weight: 550; line-height: 1.6; color: var(--dsw-alias-label-secondary, #5f6b7a); padding-top: 2px; }
      .ls-info-row dd { margin: 0; min-width: 0; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-info-row dd .ls-hint { margin-top: 2px; }
      .ls-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .ls-confirm {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 38%, var(--dsw-alias-border-l1, #e3e6eb));
        border-radius: 8px;
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 8%, transparent);
      }
      .ls-confirm-main { flex: 1 1 200px; min-width: 0; }
      .ls-confirm-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-confirm-text { margin-top: 1px; font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-confirm-actions { display: flex; flex-wrap: wrap; gap: 6px; }
      .ls-subhead { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .ls-subtitle {
        margin: 0;
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12.5px;
        font-weight: 650;
        line-height: 1.4;
        color: var(--dsw-alias-label-primary, #1f2328);
      }
      .ls-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 9px;
        background: var(--dsw-alias-bg-layer-2, #eef0f4);
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        font-size: 10.5px;
        font-weight: 600;
      }
      .ls-empty {
        padding: 11px 12px;
        border: 1px dashed var(--dsw-alias-border-l2, #cfd5dd);
        border-radius: 9px;
        background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #eef0f4) 35%, transparent);
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        font-size: 12px;
        line-height: 1.6;
      }
      .ls-peers { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 7px; }
      .ls-peer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        padding: 9px 10px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 9px;
        background: var(--dsw-alias-bg-base, #ffffff);
      }
      .ls-peer-main { min-width: 0; flex: 1 1 240px; display: flex; flex-direction: column; gap: 3px; }
      .ls-peer-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
      .ls-peer-name { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f2328); overflow-wrap: anywhere; }
      .ls-peer-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        font-size: 11px;
        line-height: 1.5;
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        min-width: 0;
      }
      .ls-peer-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 10.5px; opacity: 0.85; }
      .ls-result {
        display: flex;
        flex-direction: column;
        gap: 9px;
        padding: 11px 12px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 10px;
        background: var(--dsw-alias-bg-base, #ffffff);
      }
      .ls-result-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
      .ls-result-time { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary, #5f6b7a); white-space: nowrap; }
      .ls-stats {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(104px, 1fr));
        gap: 6px;
      }
      .ls-stat {
        display: flex;
        flex-direction: column;
        gap: 1px;
        padding: 5px 8px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 7px;
        background: var(--dsw-alias-bg-layer-1, #f7f8fa);
        min-width: 0;
      }
      .ls-stat-value { font-size: 14px; font-weight: 650; line-height: 1.3; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-stat-label { font-size: 10.5px; line-height: 1.4; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: start; }
      .ls-split > div { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
      .ls-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; }
      .ls-list-item {
        padding: 3px 0 3px 9px;
        border-left: 2px solid var(--dsw-alias-border-l2, #cfd5dd);
        font-size: 12px;
        line-height: 1.5;
        word-break: break-word;
        min-width: 0;
      }
      .ls-list-item.warn { border-left-color: var(--dsw-alias-state-warn-primary, #b26a00); }
      .ls-item-main { color: var(--dsw-alias-label-primary, #1f2328); overflow-wrap: anywhere; }
      .ls-item-kind { font-size: 10.5px; font-weight: 600; color: var(--dsw-alias-label-secondary, #5f6b7a); text-transform: uppercase; letter-spacing: 0.03em; }
      .ls-item-sub { margin-top: 1px; font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #5f6b7a); overflow-wrap: anywhere; }
      .ls-log {
        list-style: none;
        margin: 0;
        padding: 0;
        max-height: 260px;
        overflow-y: auto;
        overflow-x: hidden;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 9px;
        background: var(--dsw-alias-bg-base, #ffffff);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
        font-size: 11px;
        line-height: 1.65;
      }
      .ls-log-row {
        display: grid;
        grid-template-columns: 62px 44px minmax(0, 1fr);
        gap: 8px;
        align-items: baseline;
        padding: 3px 9px;
        border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1, #e3e6eb) 60%, transparent);
      }
      .ls-log-row:last-child { border-bottom: 0; }
      .ls-log-time { color: var(--dsw-alias-label-secondary, #5f6b7a); white-space: nowrap; }
      .ls-log-level { font-size: 9.5px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--dsw-alias-label-secondary, #5f6b7a); }
      .ls-log-row.error .ls-log-level { color: var(--dsw-alias-state-error-primary, #cf222e); }
      .ls-log-row.warn .ls-log-level { color: var(--dsw-alias-state-warn-primary, #b26a00); }
      .ls-log-row.ok .ls-log-level { color: var(--dsw-alias-state-success-primary, #1a7f37); }
      .ls-log-msg { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-notice {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 8px 10px;
        border: 1px solid var(--dsw-alias-border-l1, #e3e6eb);
        border-radius: 9px;
        background: var(--dsw-alias-bg-layer-2, #eef0f4);
        color: var(--dsw-alias-label-primary, #1f2328);
        font-size: 12px;
        line-height: 1.55;
      }
      .ls-notice.ok {
        border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 34%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 8%, transparent);
      }
      .ls-notice.error {
        border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 34%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 8%, transparent);
        color: var(--dsw-alias-state-error-primary, #cf222e);
      }
      .ls-notice.warn {
        border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 34%, var(--dsw-alias-border-l1, #e3e6eb));
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 8%, transparent);
        color: var(--dsw-alias-state-warn-primary, #b26a00);
      }
      .ls-notice-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
      .ls-notice-close {
        flex: none;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: 15px;
        line-height: 1.2;
        padding: 0 2px;
        cursor: pointer;
        opacity: 0.75;
      }
      .ls-notice-close:hover { opacity: 1; }
      .ls-notice-close:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; border-radius: 3px; }
      .ls-busybar {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 24%, var(--dsw-alias-border-l1, #e3e6eb));
        border-radius: 9px;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 8%, transparent);
        color: var(--dsw-alias-label-primary, #1f2328);
        font-size: 12px;
        line-height: 1.5;
      }
      .ls-spinner {
        display: inline-block;
        width: 13px;
        height: 13px;
        flex: none;
        border: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6fed) 24%, transparent);
        border-top-color: var(--dsw-alias-brand-primary, #2f6fed);
        border-radius: 50%;
        animation: ls-spin 0.85s linear infinite;
        vertical-align: -2px;
      }
      .ls-spinner-sm { width: 10px; height: 10px; border-width: 1.5px; }
      @keyframes ls-spin { to { transform: rotate(360deg); } }
      .ls-state {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 44px 16px;
        color: var(--dsw-alias-label-secondary, #5f6b7a);
        font-size: 13px;
      }
      .ls-error-state {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 9px;
        max-width: 680px;
        margin: 20px auto 0;
        padding: 20px 22px;
        border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 32%, var(--dsw-alias-border-l1, #e3e6eb));
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #f7f8fa);
      }
      .ls-error-title { margin: 0; font-size: 15px; font-weight: 650; color: var(--dsw-alias-label-primary, #1f2328); }
      .ls-error-text { margin: 0; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary, #5f6b7a); word-break: break-word; }
      @media (max-width: 980px) {
        .ls-span-7, .ls-span-5 { grid-column: span 12; }
        .ls-container { padding: 16px 14px 44px; }
      }
      @media (max-width: 680px) {
        .ls-form-grid { grid-template-columns: minmax(0, 1fr); }
        .ls-split { grid-template-columns: minmax(0, 1fr); }
        .ls-info-row { grid-template-columns: minmax(0, 1fr); gap: 2px; }
        .ls-kv { grid-template-columns: minmax(0, 1fr); }
        .ls-title { font-size: 17px; }
        .ls-header { gap: 10px; }
        .ls-log-row { grid-template-columns: 54px 40px minmax(0, 1fr); gap: 6px; padding: 3px 7px; }
        .ls-confirm-actions { width: 100%; }
      }
      @media (prefers-reduced-motion: reduce) {
        .ls-spinner { animation: none; }
        .ls-btn, .ls-input, .ls-select { transition: none; }
      }
    `;

    function PanelIcon({ size = 18 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: false,
        },
        h('rect', { x: 2.4, y: 4.2, width: 9.4, height: 6.4, rx: 1.5 }),
        h('path', { d: 'M5.4 13.2h3.4M7.1 10.6v2.6' }),
        h('rect', { x: 14.4, y: 12.8, width: 7.2, height: 7.9, rx: 1.8 }),
        h('path', { d: 'M13.2 7.4h7.4M18.2 5.2l2.4 2.2-2.4 2.2' }),
        h('path', { d: 'M10.8 16.8H3.4M5.6 14.6L3.4 16.8l2.2 2.2' }),
      );
    }

    function RefreshIcon({ size = 13 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: false,
        },
        h('path', { d: 'M13.2 8a5.2 5.2 0 1 1-1.6-3.7' }),
        h('path', { d: 'M13.4 2.4v3h-3' }),
      );
    }

    function SshBackupPage(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackT;

      const [status, setStatus] = useState(null);
      const [form, setForm] = useState(null);
      const [loading, setLoading] = useState(true);
      const [refreshing, setRefreshing] = useState(false);
      const [loadError, setLoadError] = useState(null);
      const [notice, setNotice] = useState(null);
      const [pending, setPending] = useState(null);
      const [testInfo, setTestInfo] = useState(null);
      const [formErrors, setFormErrors] = useState({});
      const [confirmCleanup, setConfirmCleanup] = useState(false);
      const [dirty, setDirty] = useState(false);

      const mountedRef = useRef(true);
      const dirtyRef = useRef(false);
      const pendingRef = useRef(false);
      const actionEpochRef = useRef(0);
      const statusRef = useRef(null);
      const pollBusyRef = useRef(0);
      const noticeTimerRef = useRef(null);
      const initialTestRef = useRef(false);

      const patchForm = useCallback((patch) => {
        setForm((prev) => (prev ? { ...prev, ...patch } : prev));
        setFormErrors((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const key of Object.keys(patch || {})) {
            if (Object.prototype.hasOwnProperty.call(next, key)) {
              delete next[key];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        dirtyRef.current = true;
        setDirty(true);
        // Suggestions belong to the saved channel; never leave a cleanup
        // confirmation open while the user edits settings.
        setConfirmCleanup(false);
      }, []);

      const showNotice = useCallback((tone, text, options) => {
        const sticky = Boolean(options && options.sticky);
        setNotice({ tone, text });
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current);
          noticeTimerRef.current = null;
        }
        if (!sticky) {
          noticeTimerRef.current = setTimeout(() => {
            noticeTimerRef.current = null;
            if (mountedRef.current) setNotice(null);
          }, 5000);
        }
      }, []);

      const refreshStatus = useCallback(async (options) => {
        const silent = Boolean(options && options.silent);
        if (silent && (pollBusyRef.current > 0 || pendingRef.current)) return null;
        const epoch = actionEpochRef.current;
        pollBusyRef.current += 1;
        if (!silent) setRefreshing(true);
        try {
          const data = await fetchStatus();
          if (!mountedRef.current) return null;
          // A background poll must never apply a snapshot older than an action
          // that started (or finished) while the poll was in flight.
          if (silent && (pendingRef.current || actionEpochRef.current !== epoch)) return null;
          statusRef.current = data;
          setStatus(data);
          setLoadError(null);
          if (!dirtyRef.current) setForm(fromSettings(data.settings));
          return data;
        } catch (error) {
          if (!mountedRef.current) return null;
          if (silent && (pendingRef.current || actionEpochRef.current !== epoch)) return null;
          setLoadError(statusErrorMessage(error, t));
          return null;
        } finally {
          pollBusyRef.current = Math.max(0, pollBusyRef.current - 1);
          if (!silent && mountedRef.current) setRefreshing(false);
        }
      }, [t]);

      const acceptStatus = useCallback((next, options) => {
        if (!next || typeof next !== 'object') return;
        statusRef.current = next;
        setStatus(next);
        setLoadError(null);
        if ((options && options.forceForm) || !dirtyRef.current) {
          dirtyRef.current = false;
          setDirty(false);
          setForm(fromSettings(next.settings));
          setFormErrors({});
        }
      }, []);

      useEffect(() => {
        mountedRef.current = true;
        void refreshStatus({ silent: false }).finally(() => {
          if (mountedRef.current) setLoading(false);
        });
        const timer = setInterval(() => {
          if (pendingRef.current) return;
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          // Poll only the cached status; /test (and therefore SSH) is reserved
          // for mount, explicit refresh, and user actions.
          void refreshStatus({ silent: true });
        }, POLL_MS);
        return () => {
          mountedRef.current = false;
          clearInterval(timer);
          if (noticeTimerRef.current !== null) {
            clearTimeout(noticeTimerRef.current);
            noticeTimerRef.current = null;
          }
        };
      }, [refreshStatus]);

      // Test the SSH connection once the first status is available. This is
      // the only automatic /test call; polling never triggers it.
      useEffect(() => {
        if (initialTestRef.current) return;
        if (!status || !form) return;
        initialTestRef.current = true;
        void testConnection({ initial: true });
        // testConnection is intentionally not a dependency: it is recreated on
        // every render and this effect must run only once per mount.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [status, form]);

      async function saveSettings(options = {}) {
        if (!form || pendingRef.current) return false;
        const currentStatus = statusRef.current;
        if (currentStatus && currentStatus.busy) {
          showNotice('error', t('busyBanner'), { sticky: true });
          return false;
        }
        const validation = validateSettingsForm(form);
        if (!validation.ok) {
          setFormErrors(validation.errors);
          showNotice('error', t('formInvalid'), { sticky: true });
          return false;
        }
        setFormErrors({});
        actionEpochRef.current += 1;
        pendingRef.current = true;
        setPending('save');
        let saved = false;
        let refreshNeeded = false;
        try {
          const data = await apiRequest('/settings', { method: 'POST', body: validation.payload });
          const nextStatus = data && data.status && typeof data.status === 'object' ? data.status : null;
          const previousSettings = currentStatus && currentStatus.settings ? fromSettings(currentStatus.settings) : null;
          const sshChanged = previousSettings === null
            || sshFieldSignature(previousSettings) !== sshFieldSignature(validation.payload);
          if (nextStatus) {
            acceptStatus(nextStatus, { forceForm: true });
          } else {
            dirtyRef.current = false;
            setDirty(false);
            setForm(fromSettings(validation.payload));
            refreshNeeded = true;
          }
          // The host drops its cached server snapshot when SSH/channel settings
          // change; drop the local test info at the same time.
          if (sshChanged) {
            setTestInfo(null);
            setConfirmCleanup(false);
          }
          if (!options.quiet) showNotice('ok', t('saveOk'));
          saved = true;
        } catch (error) {
          showNotice('error', t('saveFailed', { message: actionErrorMessage(error, t) }), { sticky: true });
          refreshNeeded = true;
        } finally {
          pendingRef.current = false;
          setPending(null);
          if (refreshNeeded) void refreshStatus({ silent: true });
        }
        return saved;
      }

      async function testConnection(options = {}) {
        if (pendingRef.current) return;
        const currentStatus = statusRef.current;
        if (currentStatus && currentStatus.busy) {
          if (!options.initial) showNotice('error', t('busyBanner'), { sticky: true });
          return;
        }
        // Testing runs against saved settings; persist pending edits first so
        // the connection check matches what the user sees in the form.
        if (dirtyRef.current) {
          const saved = await saveSettings({ quiet: true });
          if (!saved) return;
        } else if (form) {
          const validation = validateSettingsForm(form);
          if (!validation.ok) {
            setFormErrors(validation.errors);
            if (!options.initial) showNotice('error', t('formInvalid'), { sticky: true });
            return;
          }
        }
        if (pendingRef.current) return;
        actionEpochRef.current += 1;
        pendingRef.current = true;
        setPending('test');
        setConfirmCleanup(false);
        let refreshNeeded = false;
        try {
          const data = await apiRequest('/test', { method: 'POST' });
          const nextStatus = data && data.status && typeof data.status === 'object' ? data.status : null;
          if (nextStatus) acceptStatus(nextStatus);
          else refreshNeeded = true;
          if (data && data.ok === false) {
            // Failed tests are HTTP 200 with ok:false and an error object; the
            // connection failure is state to display, not a crash.
            const message = errorText(data.error)
              || (nextStatus && nextStatus.server ? errorText(nextStatus.server.error) : '')
              || t('errUnknown');
            setTestInfo({ ok: false, error: message, at: new Date().toISOString() });
            if (!options.initial) showNotice('error', t('testFailed', { message }), { sticky: true });
          } else {
            const test = data && data.test && typeof data.test === 'object' ? data.test : {};
            setTestInfo({
              ok: true,
              hostname: typeof test.hostname === 'string' ? test.hostname : '',
              python: typeof test.python === 'string' ? test.python : '',
              helperVersion: typeof test.helperVersion === 'string' ? test.helperVersion : '',
              at: new Date().toISOString(),
            });
            if (!options.initial) {
              const host = (typeof test.hostname === 'string' && test.hostname)
                || (nextStatus && nextStatus.settings && typeof nextStatus.settings.sshTarget === 'string'
                  ? nextStatus.settings.sshTarget
                  : '')
                || '—';
              showNotice('ok', t('testOk', { host }));
            }
          }
        } catch (error) {
          const message = actionErrorMessage(error, t);
          setTestInfo({ ok: false, error: message, at: new Date().toISOString() });
          if (!options.initial) showNotice('error', t('testFailed', { message }), { sticky: true });
          refreshNeeded = true;
        } finally {
          pendingRef.current = false;
          setPending(null);
          if (refreshNeeded) void refreshStatus({ silent: true });
        }
      }

      async function refreshAll() {
        if (pendingRef.current) return;
        const currentStatus = statusRef.current;
        if (currentStatus && currentStatus.busy) {
          showNotice('error', t('busyBanner'), { sticky: true });
          return;
        }
        setConfirmCleanup(false);
        if (!dirtyRef.current) {
          setRefreshing(true);
          try {
            await refreshStatus({ silent: false });
          } finally {
            if (mountedRef.current) setRefreshing(false);
          }
        }
        // Save-then-test handles any pending edits.
        await testConnection();
      }

      async function syncNow() {
        if (pendingRef.current) return;
        const currentStatus = statusRef.current;
        if (currentStatus && currentStatus.busy) {
          showNotice('error', t('busyBanner'), { sticky: true });
          return;
        }
        if (dirtyRef.current) {
          showNotice('error', t('syncNeedsSave'), { sticky: true });
          return;
        }
        const saved = currentStatus ? fromSettings(currentStatus.settings) : null;
        const configReady = Boolean(
          saved
          && saved.workspaceId !== ''
          && saved.sshTarget !== ''
          && saved.sshKeyPath !== ''
          && saved.remoteRoot !== ''
          && validChannel(saved.channel),
        );
        if (!configReady) {
          showNotice('error', t('syncNeedsConfig'), { sticky: true });
          return;
        }
        actionEpochRef.current += 1;
        pendingRef.current = true;
        setPending('sync');
        setConfirmCleanup(false);
        let refreshNeeded = false;
        try {
          const data = await apiRequest('/sync', { method: 'POST' });
          const nextStatus = data && data.status && typeof data.status === 'object' ? data.status : null;
          const result = data && data.result && typeof data.result === 'object' ? data.result : null;
          let merged = nextStatus;
          if (merged && result && !merged.lastResult) merged = { ...merged, lastResult: result };
          if (merged) acceptStatus(merged);
          else refreshNeeded = true;
          if (data && data.ok === false) {
            showNotice('error', t('syncFailed', { message: errorText(data.error) || t('errUnknown') }), { sticky: true });
            if (!nextStatus) refreshNeeded = true;
          } else if (result && Array.isArray(result.errors) && result.errors.length > 0) {
            showNotice('warn', t('syncPartial'), { sticky: true });
          } else if (result && Array.isArray(result.missingAttachments) && result.missingAttachments.length > 0) {
            showNotice(
              'warn',
              t('syncMissingAttachments', { count: result.missingAttachments.length }),
              { sticky: true },
            );
          } else {
            showNotice('ok', t('syncOk'));
          }
        } catch (error) {
          showNotice('error', t('syncFailed', { message: actionErrorMessage(error, t) }), { sticky: true });
          refreshNeeded = true;
        } finally {
          pendingRef.current = false;
          setPending(null);
          if (refreshNeeded) void refreshStatus({ silent: true });
        }
      }

      async function cleanupRecords() {
        if (pendingRef.current) return;
        const currentStatus = statusRef.current;
        if (currentStatus && currentStatus.busy) {
          showNotice('error', t('busyBanner'), { sticky: true });
          return;
        }
        if (dirtyRef.current) {
          showNotice('error', t('cleanupNeedsSave'), { sticky: true });
          return;
        }
        const currentServer = currentStatus && currentStatus.server && typeof currentStatus.server === 'object'
          ? currentStatus.server
          : null;
        const currentSuggestions = suggestionsOf(currentServer);
        if (!currentServer || currentServer.connected !== true || !currentSuggestions.ready || currentSuggestions.total === 0) {
          // Suggestions disappeared (another client synced): never clean up
          // based on stale UI state.
          setConfirmCleanup(false);
          return;
        }
        actionEpochRef.current += 1;
        pendingRef.current = true;
        setPending('cleanup');
        let refreshNeeded = false;
        try {
          const data = await apiRequest('/cleanup', { method: 'POST', body: { confirm: true } });
          const nextStatus = data && data.status && typeof data.status === 'object' ? data.status : null;
          if (nextStatus) acceptStatus(nextStatus);
          else refreshNeeded = true;
          setConfirmCleanup(false);
          if (data && data.ok === false) {
            showNotice('error', t('cleanupFailed', { message: errorText(data.error) || t('errUnknown') }), { sticky: true });
            if (!nextStatus) refreshNeeded = true;
          } else {
            const cleanup = data && data.cleanup && typeof data.cleanup === 'object' ? data.cleanup : {};
            showNotice('ok', t('cleanupOk', {
              sessions: countOf(cleanup.sessions),
              files: countOf(cleanup.files),
              objects: countOf(cleanup.objects),
              bytes: formatBytes(numberValue(cleanup.bytes)),
            }));
          }
        } catch (error) {
          setConfirmCleanup(false);
          showNotice('error', t('cleanupFailed', { message: actionErrorMessage(error, t) }), { sticky: true });
          refreshNeeded = true;
        } finally {
          pendingRef.current = false;
          setPending(null);
          if (refreshNeeded) void refreshStatus({ silent: true });
        }
      }

      const ready = status !== null && form !== null;
      const current = status || {};
      const settings = current.settings && typeof current.settings === 'object' ? current.settings : {};
      const savedForm = ready ? fromSettings(settings) : null;
      const workspaces = Array.isArray(current.workspaces) ? current.workspaces : [];
      const client = current.client && typeof current.client === 'object' ? current.client : {};
      const server = current.server && typeof current.server === 'object' ? current.server : null;
      const serverConnected = Boolean(server && server.connected === true);
      const serverError = server ? errorText(server.error) : '';
      const clients = server && Array.isArray(server.clients) ? server.clients : [];
      const totals = server && server.totals && typeof server.totals === 'object' ? server.totals : null;
      const suggestions = suggestionsOf(server);
      const logs = Array.isArray(current.logs) ? current.logs : Array.isArray(current.log) ? current.log : [];
      const logRows = logs.slice(-LOG_LIMIT).reverse();
      const lastResult = current.lastResult && typeof current.lastResult === 'object' ? current.lastResult : null;
      const lastResultView = lastResult ? resultView(lastResult) : null;
      const busy = current.busy === true;
      const lock = busy || pending !== null;
      const formDisabled = lock;
      const busyActive = busy || pending === 'sync';
      const clientName = typeof client.name === 'string' && client.name !== '' ? client.name : t('clientFallbackName');
      const clientId = typeof client.id === 'string' ? client.id : '';
      const syncReady = Boolean(
        savedForm
        && savedForm.workspaceId !== ''
        && savedForm.sshTarget !== ''
        && savedForm.sshKeyPath !== ''
        && savedForm.remoteRoot !== ''
        && validChannel(savedForm.channel),
      );

      // Another client may sync while a cleanup confirmation is open, making
      // the suggestions disappear or change. Never leave a confirmation panel
      // open once the server no longer reports ready, non-empty suggestions.
      useEffect(() => {
        if (!confirmCleanup) return;
        if (!suggestions.ready || suggestions.total === 0) setConfirmCleanup(false);
      }, [confirmCleanup, suggestions.ready, suggestions.total]);

      let serverTone = 'idle';
      let serverLabel = t('serverStateIdle');
      if (pending === 'test') {
        serverTone = 'brand';
        serverLabel = t('testing');
      } else if (server) {
        if (serverConnected) {
          serverTone = 'ok';
          serverLabel = t('serverStateConnected');
        } else if (serverError !== '') {
          serverTone = 'err';
          serverLabel = t('serverStateError');
        }
      }
      const serverPill = h(
        'span',
        { className: `ls-pill ${serverTone}`, 'data-testid': 'server-pill' },
        pending === 'test' ? h('span', { className: 'ls-spinner ls-spinner-sm' }) : h('span', { className: 'ls-dot' }),
        serverLabel,
      );

      const headerRefreshing = refreshing || pending === 'test';
      const header = h(
        'header',
        { className: 'ls-header' },
        h(
          'div',
          { className: 'ls-header-main' },
          h('div', { className: 'ls-logo', 'aria-hidden': true }, h(PanelIcon, { size: 22 })),
          h(
            'div',
            { className: 'ls-heading' },
            h('h1', { className: 'ls-title' }, t('title')),
            h('p', { className: 'ls-subtitle' }, t('subtitle')),
            ready
              ? h(
                  'p',
                  { className: 'ls-meta' },
                  t('headerMeta', {
                    name: clientName,
                    channel: savedForm.channel || '—',
                    target: savedForm.sshTarget || '—',
                  }),
                )
              : null,
          ),
        ),
        h(
          'div',
          { className: 'ls-header-side' },
          ready ? serverPill : null,
          ready && dirty ? h('span', { className: 'ls-pill warn' }, t('unsaved')) : null,
          ready && busyActive
            ? h('span', { className: 'ls-pill brand' }, h('span', { className: 'ls-spinner ls-spinner-sm' }), t('syncing'))
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'ls-btn',
              'data-testid': 'header-refresh',
              title: t('refreshHint'),
              onClick: () => {
                void refreshAll();
              },
              disabled: !ready || headerRefreshing || lock,
              'aria-busy': headerRefreshing ? true : undefined,
            },
            h(RefreshIcon, { size: 13 }),
            headerRefreshing ? t('refreshing') : t('refresh'),
          ),
        ),
      );

      let content;

      if (ready) {
        const inputClass = (key) => `ls-input${formErrors[key] ? ' ls-input-invalid' : ''}`;

        // ---- SSH server card ------------------------------------------------
        let connectionInfo;
        if (testInfo) {
          if (testInfo.ok) {
            connectionInfo = h(
              'div',
              { className: 'ls-info', 'data-testid': 'ssh-connection' },
              h('div', { className: 'ls-inline' }, h('span', { className: 'ls-badge ok' }, t('serverStateConnected'))),
              h(
                'dl',
                { className: 'ls-kv' },
                kvRow('host', t('connHost'), testInfo.hostname || '—', true),
                kvRow('python', t('connPython'), testInfo.python || '—', true),
                kvRow(
                  'helper',
                  t('connHelper'),
                  testInfo.helperVersion || (server && server.helperVersion) || t('serverHelperUnknown'),
                  true,
                ),
                kvRow('checked', t('connCheckedAt'), formatTime(testInfo.at)),
              ),
              dirty ? h('p', { className: 'ls-hint' }, t('testOutdated')) : null,
            );
          } else {
            connectionInfo = h(
              'div',
              {
                className: 'ls-alert',
                role: 'alert',
                'aria-label': t('connError'),
                'data-testid': 'ssh-connection',
              },
              t('testFailed', { message: testInfo.error || t('errUnknown') }),
            );
          }
        } else if (serverConnected) {
          connectionInfo = h(
            'div',
            { className: 'ls-info', 'data-testid': 'ssh-connection' },
            h(
              'dl',
              { className: 'ls-kv' },
              kvRow('helper', t('connHelper'), server.helperVersion || t('serverHelperUnknown'), true),
              kvRow('checked', t('connCheckedAt'), server.checkedAt ? formatTime(server.checkedAt) : t('never')),
            ),
            dirty ? h('p', { className: 'ls-hint' }, t('testOutdated')) : null,
          );
        } else {
          connectionInfo = h(
            'div',
            { className: 'ls-empty', 'data-testid': 'ssh-connection' },
            h('strong', null, t('testNotRun')),
            h('div', null, t('testNotRunHint')),
          );
        }

        const sshCard = h(
          'section',
          { className: 'ls-card ls-span-7', key: 'ssh', 'aria-labelledby': 'ls-ssh-title' },
          h(
            'div',
            { className: 'ls-card-head' },
            h(
              'div',
              { className: 'ls-card-heading' },
              h('h2', { id: 'ls-ssh-title', className: 'ls-card-title' }, t('sectionSsh')),
              h('p', { className: 'ls-card-hint' }, t('sectionSshHint')),
            ),
            h(
              'div',
              { className: 'ls-card-tools' },
              dirty ? h('span', { className: 'ls-pill warn' }, t('unsaved')) : null,
            ),
          ),
          h(
            'form',
            {
              className: 'ls-form',
              noValidate: true,
              'data-testid': 'ssh-form',
              onSubmit: (event) => {
                event.preventDefault();
                void saveSettings();
              },
            },
            h(
              'div',
              { className: 'ls-form-grid' },
              formField({
                key: 'sshTarget',
                id: 'ls-ssh-target',
                label: t('sshTargetLabel'),
                error: formErrors.sshTarget ? t(formErrors.sshTarget) : '',
                hint: t('sshTargetHint'),
                control: h('input', {
                  id: 'ls-ssh-target',
                  type: 'text',
                  className: inputClass('sshTarget'),
                  value: form.sshTarget,
                  placeholder: t('sshTargetPlaceholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  disabled: formDisabled,
                  'data-testid': 'ssh-target',
                  'aria-invalid': formErrors.sshTarget ? true : undefined,
                  onChange: (event) => patchForm({ sshTarget: event.target.value }),
                }),
              }),
              formField({
                key: 'sshPort',
                id: 'ls-ssh-port',
                label: t('sshPortLabel'),
                error: formErrors.sshPort ? t(formErrors.sshPort) : '',
                hint: t('sshPortHint'),
                control: h('input', {
                  id: 'ls-ssh-port',
                  type: 'number',
                  min: 1,
                  max: 65535,
                  step: 1,
                  inputMode: 'numeric',
                  className: inputClass('sshPort'),
                  value: form.sshPort,
                  placeholder: '22',
                  autoComplete: 'off',
                  disabled: formDisabled,
                  'data-testid': 'ssh-port',
                  'aria-invalid': formErrors.sshPort ? true : undefined,
                  onChange: (event) => patchForm({ sshPort: event.target.value }),
                }),
              }),
            ),
            formField({
              key: 'sshKeyPath',
              id: 'ls-ssh-key',
              label: t('sshKeyPathLabel'),
              error: formErrors.sshKeyPath ? t(formErrors.sshKeyPath) : '',
              hint: t('sshKeyPathHint'),
              control: h('input', {
                id: 'ls-ssh-key',
                type: 'text',
                className: `${inputClass('sshKeyPath')} ls-mono-input`,
                value: form.sshKeyPath,
                placeholder: t('sshKeyPathPlaceholder'),
                autoComplete: 'off',
                spellCheck: false,
                disabled: formDisabled,
                'data-testid': 'ssh-key-path',
                'aria-invalid': formErrors.sshKeyPath ? true : undefined,
                onChange: (event) => patchForm({ sshKeyPath: event.target.value }),
              }),
            }),
            h(
              'div',
              { className: 'ls-form-grid' },
              formField({
                key: 'remoteRoot',
                id: 'ls-remote-root',
                label: t('remoteRootLabel'),
                error: formErrors.remoteRoot ? t(formErrors.remoteRoot) : '',
                hint: t('remoteRootHint'),
                control: h('input', {
                  id: 'ls-remote-root',
                  type: 'text',
                  className: `${inputClass('remoteRoot')} ls-mono-input`,
                  value: form.remoteRoot,
                  placeholder: t('remoteRootPlaceholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  disabled: formDisabled,
                  'data-testid': 'remote-root',
                  'aria-invalid': formErrors.remoteRoot ? true : undefined,
                  onChange: (event) => patchForm({ remoteRoot: event.target.value }),
                }),
              }),
              formField({
                key: 'channel',
                id: 'ls-channel',
                label: t('channelLabel'),
                error: formErrors.channel ? t(formErrors.channel) : '',
                hint: t('channelHint'),
                control: h('input', {
                  id: 'ls-channel',
                  type: 'text',
                  className: `${inputClass('channel')} ls-mono-input`,
                  value: form.channel,
                  placeholder: t('channelPlaceholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  disabled: formDisabled,
                  'data-testid': 'channel',
                  'aria-invalid': formErrors.channel ? true : undefined,
                  onChange: (event) => patchForm({ channel: event.target.value }),
                }),
              }),
            ),
            h(
              'div',
              { className: 'ls-actions' },
              h(
                'button',
                {
                  type: 'submit',
                  className: 'ls-btn ls-btn-primary',
                  'data-testid': 'ssh-save',
                  disabled: lock,
                  'aria-busy': pending === 'save' ? true : undefined,
                },
                pending === 'save' ? t('saving') : t('save'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'ls-btn',
                  'data-testid': 'ssh-test',
                  onClick: () => {
                    void testConnection();
                  },
                  disabled: lock,
                  'aria-busy': pending === 'test' ? true : undefined,
                },
                pending === 'test' ? h('span', { className: 'ls-spinner ls-spinner-sm' }) : null,
                pending === 'test' ? t('testing') : t('test'),
              ),
              dirty ? h('span', { className: 'ls-unsaved-inline' }, t('unsaved')) : null,
            ),
            h('p', { className: 'ls-hint' }, t('testHint')),
          ),
          connectionInfo,
        );

        // ---- Local workspace card ------------------------------------------
        const workspaceOptions = [
          h('option', { key: '__placeholder', value: '' }, t('workspacePlaceholder')),
          ...workspaces
            .filter((entry) => entry && typeof entry.id === 'string')
            .map((entry) => h('option', { key: entry.id, value: entry.id }, entry.title || entry.id)),
        ];
        if (form.workspaceId !== '' && !workspaces.some((entry) => entry && entry.id === form.workspaceId)) {
          workspaceOptions.push(
            h('option', { key: '__missing', value: form.workspaceId }, t('workspaceMissing', { id: form.workspaceId })),
          );
        }
        const selectedWorkspace = workspaces.find((entry) => entry && entry.id === form.workspaceId) || null;
        const autoOptions = AUTO_PRESETS.map((minutes) =>
          h(
            'option',
            { key: String(minutes), value: String(minutes) },
            minutes === 0 ? t('autoSyncOff') : t('autoSyncEvery', { minutes }),
          ),
        );
        if (!AUTO_PRESETS.includes(form.autoSyncMinutes)) {
          autoOptions.push(
            h('option', { key: 'custom', value: String(form.autoSyncMinutes) }, t('autoSyncCustom', { minutes: form.autoSyncMinutes })),
          );
        }
        const workspaceNote = workspaces.length === 0
          ? h('div', { className: 'ls-empty', 'data-testid': 'workspace-empty' }, t('workspaceEmpty'))
          : null;

        const workspaceCard = h(
          'section',
          { className: 'ls-card ls-span-5', key: 'workspace', 'aria-labelledby': 'ls-workspace-title' },
          h(
            'div',
            { className: 'ls-card-head' },
            h(
              'div',
              { className: 'ls-card-heading' },
              h('h2', { id: 'ls-workspace-title', className: 'ls-card-title' }, t('sectionWorkspace')),
              h('p', { className: 'ls-card-hint' }, t('sectionWorkspaceHint')),
            ),
            h(
              'div',
              { className: 'ls-card-tools' },
              dirty ? h('span', { className: 'ls-pill warn' }, t('unsaved')) : null,
            ),
          ),
          h(
            'div',
            { className: 'ls-form' },
            workspaceNote,
            formField({
              key: 'workspace',
              id: 'ls-workspace',
              label: t('workspaceLabel'),
              hint: '',
              control: h(
                'select',
                {
                  id: 'ls-workspace',
                  className: 'ls-select',
                  value: form.workspaceId,
                  disabled: formDisabled,
                  'data-testid': 'workspace-select',
                  onChange: (event) => patchForm({ workspaceId: event.target.value }),
                },
                workspaceOptions,
              ),
            }),
            selectedWorkspace
              ? h(
                  'div',
                  { className: 'ls-selected-workspace', 'data-testid': 'selected-workspace' },
                  h(
                    'div',
                    { className: 'ls-selected-row' },
                    h('span', { className: 'ls-meta-label' }, t('workspacePath')),
                    h('code', { className: 'ls-code' }, selectedWorkspace.path || '—'),
                  ),
                )
              : null,
            h(
              'label',
              { className: 'ls-check', htmlFor: 'ls-sync-files' },
              h('input', {
                id: 'ls-sync-files',
                type: 'checkbox',
                checked: form.syncFiles === true,
                disabled: formDisabled,
                'data-testid': 'sync-files',
                onChange: (event) => patchForm({ syncFiles: event.target.checked }),
              }),
              h(
                'span',
                { className: 'ls-check-text' },
                h('span', { className: 'ls-check-title' }, t('syncFiles')),
                h('span', { className: 'ls-check-hint' }, t('syncFilesHint')),
              ),
            ),
            formField({
              key: 'auto',
              id: 'ls-auto-sync',
              label: t('autoSyncLabel'),
              hint: t('autoSyncHint'),
              control: h(
                'select',
                {
                  id: 'ls-auto-sync',
                  className: 'ls-select',
                  value: String(form.autoSyncMinutes),
                  disabled: formDisabled,
                  'data-testid': 'auto-sync',
                  onChange: (event) => {
                    const next = Number(event.target.value);
                    patchForm({ autoSyncMinutes: Number.isFinite(next) && next >= 0 ? Math.round(next) : 0 });
                  },
                },
                autoOptions,
              ),
            }),
            h(
              'div',
              { className: 'ls-subhead' },
              h('h3', { className: 'ls-subtitle' }, t('clientIdentity')),
            ),
            h(
              'dl',
              { className: 'ls-info', 'data-testid': 'client-identity' },
              h(
                'div',
                { className: 'ls-info-row' },
                h('dt', null, t('clientName')),
                h('dd', null, clientName),
              ),
              h(
                'div',
                { className: 'ls-info-row' },
                h('dt', null, t('clientId')),
                h('dd', { className: 'ls-mono' }, clientId || '—'),
              ),
              h(
                'div',
                { className: 'ls-info-row' },
                h('dt', null, t('clientPlatform')),
                h('dd', null, platformLabel(client.platform, t)),
              ),
            ),
            h('p', { className: 'ls-hint' }, t('clientIdentityHint')),
            h('p', { className: 'ls-note' }, t('workspaceNote')),
            h(
              'div',
              { className: 'ls-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'ls-btn',
                  'data-testid': 'workspace-save',
                  onClick: () => {
                    void saveSettings();
                  },
                  disabled: lock,
                  'aria-busy': pending === 'save' ? true : undefined,
                },
                pending === 'save' ? t('saving') : t('save'),
              ),
              dirty ? h('span', { className: 'ls-unsaved-inline' }, t('unsaved')) : null,
            ),
            h('p', { className: 'ls-hint' }, t('workspaceSaveNote')),
          ),
        );

        // ---- Server backup card --------------------------------------------
        const serverInfo = serverConnected
          ? h(
              'dl',
              { className: 'ls-kv' },
              kvRow('server-channel', t('serverChannel'), server.channel || savedForm.channel || '—', true),
              kvRow('server-helper', t('serverHelperVersion'), server.helperVersion || t('serverHelperUnknown'), true),
              kvRow(
                'server-checked',
                t('serverCheckedAt'),
                server.checkedAt ? formatTime(server.checkedAt) : t('never'),
              ),
            )
          : null;

        const clientsSection = h(
          'div',
          { key: 'clients' },
          h(
            'div',
            { className: 'ls-subhead' },
            h(
              'h3',
              { className: 'ls-subtitle' },
              t('clientsTitle'),
              clients.length > 0 ? h('span', { className: 'ls-count' }, String(clients.length)) : null,
            ),
          ),
          clients.length === 0
            ? h('div', { className: 'ls-empty', 'data-testid': 'clients-empty' }, t('clientsEmpty'))
            : h(
                'ul',
                { className: 'ls-peers', 'data-testid': 'server-clients' },
                clients.map((entry, index) => clientRowView(entry, index, t)),
              ),
        );

        const totalsSection = totals
          ? h(
              'div',
              { key: 'totals' },
              h('div', { className: 'ls-subhead' }, h('h3', { className: 'ls-subtitle' }, t('totalsTitle'))),
              h(
                'ul',
                { className: 'ls-stats', 'data-testid': 'server-totals' },
                [
                  ['sessions', String(countOf(totals.sessions)), t('totalSessions')],
                  ['files', String(countOf(totals.files)), t('totalFiles')],
                  ['sessionVersions', String(countOf(totals.sessionVersions)), t('totalSessionVersions')],
                  ['fileVersions', String(countOf(totals.fileVersions)), t('totalFileVersions')],
                  ['objects', String(countOf(totals.objects)), t('totalObjects')],
                  ['bytes', formatBytes(numberValue(totals.bytes)), t('totalBytes')],
                ].map(([key, value, label]) =>
                  h(
                    'li',
                    { key, className: 'ls-stat' },
                    h('span', { className: 'ls-stat-value' }, value),
                    h('span', { className: 'ls-stat-label' }, label),
                  ),
                ),
              ),
            )
          : null;

        let suggestionsBody;
        if (!suggestions.ready) {
          // Cleanup readiness requires at least two registered clients. This is
          // the "waiting for two clients" state; no cleanup control is shown.
          suggestionsBody = h(
            'div',
            { className: 'ls-note warn', 'data-testid': 'cleanup-waiting' },
            h('strong', null, t('cleanupWaitingTitle')),
            h('div', null, t('cleanupWaitingHint', { count: clients.length })),
          );
        } else if (suggestions.total === 0) {
          suggestionsBody = h(
            'div',
            { className: 'ls-empty', 'data-testid': 'cleanup-none' },
            h('strong', null, t('cleanupNoneTitle')),
            h('div', null, t('cleanupNoneHint')),
          );
        } else {
          const sessionItems = suggestions.sessions.slice(0, ITEM_LIMIT);
          const fileItems = suggestions.files.slice(0, ITEM_LIMIT);
          const cleanupActions = confirmCleanup
            ? h(
                'div',
                {
                  className: 'ls-confirm',
                  role: 'group',
                  'data-testid': 'cleanup-confirm-panel',
                  'aria-label': t('cleanupConfirmTitle'),
                },
                h(
                  'div',
                  { className: 'ls-confirm-main' },
                  h('div', { className: 'ls-confirm-title' }, t('cleanupConfirmTitle')),
                  h(
                    'div',
                    { className: 'ls-confirm-text' },
                    t('cleanupConfirmText', {
                      sessions: suggestions.sessions.length,
                      files: suggestions.files.length,
                    }),
                  ),
                  h('div', { className: 'ls-confirm-text' }, t('cleanupConfirmHint')),
                ),
                h(
                  'div',
                  { className: 'ls-confirm-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'ls-btn ls-btn-danger ls-btn-sm',
                      'data-testid': 'cleanup-confirm',
                      onClick: () => {
                        void cleanupRecords();
                      },
                      disabled: lock,
                    },
                    pending === 'cleanup' ? t('working') : t('cleanupConfirmBtn'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'ls-btn ls-btn-sm',
                      'data-testid': 'cleanup-cancel',
                      onClick: () => setConfirmCleanup(false),
                      disabled: pending === 'cleanup',
                    },
                    t('cancel'),
                  ),
                ),
              )
            : h(
                'button',
                {
                  type: 'button',
                  className: 'ls-btn ls-btn-danger',
                  'data-testid': 'cleanup-trigger',
                  onClick: () => setConfirmCleanup(true),
                  disabled: lock || dirty,
                },
                t('cleanupButton'),
              );
          suggestionsBody = h(
            'div',
            { className: 'ls-form', 'data-testid': 'cleanup-suggestions' },
            sessionItems.length > 0
              ? h(
                  'div',
                  { key: 'session-suggestions' },
                  h(
                    'div',
                    { className: 'ls-subhead' },
                    h(
                      'h3',
                      { className: 'ls-subtitle' },
                      t('cleanupSessionsTitle'),
                      h('span', { className: 'ls-count' }, String(suggestions.sessions.length)),
                    ),
                  ),
                  h(
                    'ul',
                    { className: 'ls-list', 'data-testid': 'cleanup-sessions' },
                    sessionItems.map((entry, index) => suggestionItemView(entry, index, 'session', t)),
                  ),
                  suggestions.sessions.length > ITEM_LIMIT
                    ? h('p', { className: 'ls-hint' }, t('detailMore', { count: suggestions.sessions.length - ITEM_LIMIT }))
                    : null,
                )
              : null,
            fileItems.length > 0
              ? h(
                  'div',
                  { key: 'file-suggestions' },
                  h(
                    'div',
                    { className: 'ls-subhead' },
                    h(
                      'h3',
                      { className: 'ls-subtitle' },
                      t('cleanupFilesTitle'),
                      h('span', { className: 'ls-count' }, String(suggestions.files.length)),
                    ),
                  ),
                  h(
                    'ul',
                    { className: 'ls-list', 'data-testid': 'cleanup-files' },
                    fileItems.map((entry, index) => suggestionItemView(entry, index, 'file', t)),
                  ),
                  suggestions.files.length > ITEM_LIMIT
                    ? h('p', { className: 'ls-hint' }, t('detailMore', { count: suggestions.files.length - ITEM_LIMIT }))
                    : null,
                )
              : null,
            h(
              'div',
              { className: 'ls-actions' },
              cleanupActions,
              dirty ? h('span', { className: 'ls-unsaved-inline' }, t('cleanupNeedsSave')) : null,
            ),
          );
        }

        let serverBody;
        if (!server) {
          serverBody = h(
            'div',
            { className: 'ls-empty', 'data-testid': 'server-empty' },
            h('strong', null, t('serverNotChecked')),
            h('div', null, t('serverNotCheckedHint')),
          );
        } else {
          const serverErrorNode = serverError !== ''
            ? h(
                'div',
                { className: 'ls-alert', role: 'alert', 'aria-label': t('lastError'), 'data-testid': 'server-error' },
                t('serverErrorHint', { message: serverError }),
              )
            : null;
          if (!serverConnected) {
            serverBody = h(
              'div',
              { className: 'ls-form' },
              serverErrorNode,
              h(
                'div',
                { className: 'ls-empty', 'data-testid': 'server-empty' },
                h('strong', null, t('serverNotChecked')),
                h('div', null, t('serverNotCheckedHint')),
              ),
            );
          } else {
            serverBody = h(
              'div',
              { className: 'ls-form' },
              serverErrorNode,
              serverInfo,
              clientsSection,
              totalsSection,
              h(
                'div',
                { key: 'suggestions' },
                h('div', { className: 'ls-subhead' }, h('h3', { className: 'ls-subtitle' }, t('suggestionsTitle'))),
                suggestionsBody,
              ),
              h('p', { key: 'retention', className: 'ls-note', 'data-testid': 'retention-note' }, t('serverRetentionNote')),
            );
          }
        }

        const serverCard = h(
          'section',
          { className: 'ls-card ls-span-12', key: 'server', 'aria-labelledby': 'ls-server-title' },
          h(
            'div',
            { className: 'ls-card-head' },
            h(
              'div',
              { className: 'ls-card-heading' },
              h('h2', { id: 'ls-server-title', className: 'ls-card-title' }, t('sectionServer')),
              h('p', { className: 'ls-card-hint' }, t('sectionServerHint')),
            ),
            h(
              'div',
              { className: 'ls-card-tools' },
              serverPill,
              h(
                'button',
                {
                  type: 'button',
                  className: 'ls-btn ls-btn-sm',
                  'data-testid': 'server-refresh',
                  onClick: () => {
                    void refreshAll();
                  },
                  disabled: refreshing || lock,
                  'aria-busy': refreshing ? true : undefined,
                },
                h(RefreshIcon, { size: 13 }),
                refreshing ? t('refreshing') : t('serverRefresh'),
              ),
            ),
          ),
          serverBody,
        );

        // ---- Sync card ------------------------------------------------------
        let resultNode;
        if (lastResultView) {
          const r = lastResultView;
          const hasMissingAttachments = r.missingAttachments.length > 0;
          const resultTone = r.failed ? 'err' : r.hasErrors || hasMissingAttachments ? 'warn' : 'ok';
          const resultLabel = r.failed
            ? t('resultFailed')
            : r.hasErrors
              ? t('resultPartial')
              : hasMissingAttachments
                ? t('resultWarning')
                : t('resultOk');
          const stats = [
            { key: 'pulled-sessions', value: r.pulledSessions, label: t('statPulledSessions') },
            { key: 'pulled-files', value: r.pulledFiles, label: t('statPulledFiles') },
            { key: 'pushed-sessions', value: r.pushedSessions, label: t('statPushedSessions') },
            { key: 'pushed-files', value: r.pushedFiles, label: t('statPushedFiles') },
            { key: 'uploaded-objects', value: r.uploadedObjects, label: t('statUploadedObjects') },
          ];
          const ambiguousTotal = r.ambiguousSessionCount + r.ambiguousFileCount;
          const ambiguousSessions = r.ambiguousSessions.slice(0, ITEM_LIMIT);
          const ambiguousFiles = r.ambiguousFiles.slice(0, ITEM_LIMIT);
          const skippedItems = r.skipped.slice(0, ITEM_LIMIT);
          const errorItems = r.errors.slice(0, ITEM_LIMIT);
          const missingItems = r.missingAttachments.slice(0, ITEM_LIMIT);
          const shownAmbiguous = ambiguousSessions.length + ambiguousFiles.length;

          const ambiguousBlock = h(
            'div',
            { key: 'ambiguous' },
            h(
              'div',
              { className: 'ls-subhead' },
              h(
                'h3',
                { className: 'ls-subtitle' },
                t('ambiguousTitle'),
                ambiguousTotal > 0 ? h('span', { className: 'ls-count' }, String(ambiguousTotal)) : null,
              ),
            ),
            h('p', { className: 'ls-hint' }, t('ambiguousHint')),
            ambiguousTotal === 0
              ? h('div', { className: 'ls-empty' }, t('ambiguousNone'))
              : h(
                  'div',
                  { className: 'ls-form' },
                  ambiguousSessions.length > 0
                    ? h(
                        'ul',
                        { className: 'ls-list', 'data-testid': 'ambiguous-sessions' },
                        ambiguousSessions.map((item, index) => ambiguousItemView(item, index, 'session', t)),
                      )
                    : null,
                  ambiguousFiles.length > 0
                    ? h(
                        'ul',
                        { className: 'ls-list', 'data-testid': 'ambiguous-files' },
                        ambiguousFiles.map((item, index) => ambiguousItemView(item, index, 'file', t)),
                      )
                    : null,
                  shownAmbiguous === 0
                    ? h('div', { className: 'ls-empty' }, t('ambiguousCount', { count: ambiguousTotal }))
                    : null,
                  ambiguousTotal > shownAmbiguous
                    ? h('p', { className: 'ls-hint' }, t('detailMore', { count: ambiguousTotal - shownAmbiguous }))
                    : null,
                ),
          );

          const skippedBlock = h(
            'div',
            { key: 'skipped' },
            h(
              'div',
              { className: 'ls-subhead' },
              h(
                'h3',
                { className: 'ls-subtitle' },
                t('skippedTitle'),
                r.skipped.length > 0 ? h('span', { className: 'ls-count' }, String(r.skipped.length)) : null,
              ),
            ),
            h('p', { className: 'ls-hint' }, t('skippedHint')),
            skippedItems.length === 0
              ? h('div', { className: 'ls-empty', 'data-testid': 'skipped-empty' }, t('skippedNone'))
              : h(
                  'ul',
                  { className: 'ls-list', 'data-testid': 'skipped-list' },
                  skippedItems.map((item, index) => skippedItemView(item, index, t)),
                ),
            r.skipped.length > ITEM_LIMIT
              ? h('p', { className: 'ls-hint' }, t('detailMore', { count: r.skipped.length - ITEM_LIMIT }))
              : null,
          );

          const errorsBlock = r.errors.length > 0
            ? h(
                'div',
                { key: 'errors' },
                h(
                  'div',
                  { className: 'ls-subhead' },
                  h(
                    'h3',
                    { className: 'ls-subtitle' },
                    t('errorsTitle'),
                    h('span', { className: 'ls-count' }, String(r.errors.length)),
                  ),
                ),
                h(
                  'ul',
                  { className: 'ls-list', 'data-testid': 'error-list' },
                  errorItems.map((item, index) => errorItemView(item, index, t)),
                ),
                r.errors.length > ITEM_LIMIT
                  ? h('p', { className: 'ls-hint' }, t('detailMore', { count: r.errors.length - ITEM_LIMIT }))
                  : null,
              )
            : null;

          const missingAttachmentsBlock = hasMissingAttachments
            ? h(
                'div',
                { key: 'missing-attachments', 'data-testid': 'missing-attachments' },
                h(
                  'div',
                  { className: 'ls-subhead' },
                  h(
                    'h3',
                    { className: 'ls-subtitle' },
                    t('missingAttachmentsTitle'),
                    h('span', { className: 'ls-count' }, String(r.missingAttachments.length)),
                  ),
                ),
                h('p', { className: 'ls-note warn' }, t('missingAttachmentsHint')),
                h(
                  'ul',
                  { className: 'ls-list' },
                  missingItems.map((item, index) => missingAttachmentView(item, index, t)),
                ),
                r.missingAttachments.length > ITEM_LIMIT
                  ? h('p', { className: 'ls-hint' }, t('detailMore', { count: r.missingAttachments.length - ITEM_LIMIT }))
                  : null,
              )
            : null;

          const attachmentsHint = r.attachments
            && (r.attachments.fetched > 0 || r.attachments.uploaded > 0 || r.attachments.present > 0)
            ? h(
                'p',
                { className: 'ls-hint', 'data-testid': 'result-attachments' },
                t('resultAttachments', r.attachments),
              )
            : null;

          resultNode = h(
            'div',
            { className: 'ls-result', 'data-testid': 'last-result' },
            h(
              'div',
              { className: 'ls-result-head' },
              h('span', { className: `ls-badge ${resultTone}` }, resultLabel),
              r.at ? h('span', { className: 'ls-result-time', title: String(r.at) }, formatTime(r.at)) : null,
            ),
            r.error ? h('div', { className: 'ls-alert', role: 'alert' }, r.error) : null,
            r.trigger || r.channel
              ? h(
                  'dl',
                  { className: 'ls-kv' },
                  r.trigger ? kvRow('trigger', t('resultTrigger'), triggerLabel(r.trigger, t)) : null,
                  r.channel ? kvRow('channel', t('resultChannel'), r.channel, true) : null,
                )
              : null,
            h(
              'ul',
              { className: 'ls-stats', 'data-testid': 'result-stats' },
              stats.map((item) =>
                h(
                  'li',
                  { key: item.key, className: 'ls-stat' },
                  h('span', { className: 'ls-stat-value' }, String(item.value)),
                  h('span', { className: 'ls-stat-label' }, item.label),
                ),
              ),
            ),
            attachmentsHint,
            missingAttachmentsBlock,
            h('div', { className: 'ls-split' }, ambiguousBlock, skippedBlock),
            errorsBlock,
          );
        } else {
          resultNode = h('div', { className: 'ls-empty', 'data-testid': 'last-result' }, t('resultNone'));
        }

        const syncHint = dirty
          ? t('syncNeedsSave')
          : !syncReady
            ? t('syncNeedsConfig')
            : current.lastSyncAt
              ? t('lastSyncAt', { time: formatTime(current.lastSyncAt) })
              : '';

        const syncCard = h(
          'section',
          { className: 'ls-card ls-span-12', key: 'sync', 'aria-labelledby': 'ls-sync-title' },
          h(
            'div',
            { className: 'ls-card-head' },
            h(
              'div',
              { className: 'ls-card-heading' },
              h('h2', { id: 'ls-sync-title', className: 'ls-card-title' }, t('sectionSync')),
              h('p', { className: 'ls-card-hint' }, t('syncHint')),
            ),
            busyActive
              ? h(
                  'span',
                  { className: 'ls-pill brand' },
                  h('span', { className: 'ls-spinner ls-spinner-sm' }),
                  t('syncing'),
                )
              : null,
          ),
          h(
            'div',
            { className: 'ls-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'ls-btn ls-btn-primary ls-btn-lg',
                'data-testid': 'sync-now',
                onClick: () => {
                  void syncNow();
                },
                disabled: lock || dirty || !syncReady,
                'aria-busy': pending === 'sync' ? true : undefined,
              },
              pending === 'sync' ? h('span', { className: 'ls-spinner ls-spinner-sm' }) : null,
              pending === 'sync' ? t('syncing') : t('syncNow'),
            ),
            syncHint ? h('span', { className: 'ls-hint' }, syncHint) : null,
          ),
          h(
            'div',
            { key: 'last-result' },
            h('div', { className: 'ls-subhead' }, h('h3', { className: 'ls-subtitle' }, t('resultTitle'))),
            resultNode,
          ),
          h(
            'div',
            { key: 'logs', 'data-testid': 'logs' },
            h(
              'div',
              { className: 'ls-subhead' },
              h(
                'h3',
                { className: 'ls-subtitle' },
                t('logTitle'),
                logs.length > 0 ? h('span', { className: 'ls-count' }, String(logs.length)) : null,
              ),
            ),
            logRows.length === 0
              ? h('div', { className: 'ls-empty' }, t('logEmpty'))
              : h(
                  'ul',
                  { className: 'ls-log', role: 'log', 'aria-label': t('logTitle') },
                  logRows.map((entry, index) => logRowView(entry, index)),
                ),
            logs.length > LOG_LIMIT ? h('p', { className: 'ls-hint' }, t('logTruncated', { count: LOG_LIMIT })) : null,
          ),
        );

        const staleView = loadError
          ? h(
              'div',
              { className: 'ls-notice error', role: 'alert', key: 'stale' },
              h('span', { className: 'ls-notice-text' }, `${t('staleWarning')} ${loadError}`),
            )
          : null;
        const busyView = busyActive
          ? h(
              'div',
              { className: 'ls-busybar', role: 'status', key: 'busy' },
              h('span', { className: 'ls-spinner' }),
              h('span', null, t('busyBanner')),
            )
          : null;
        const noticeView = notice
          ? h(
              'div',
              {
                className: `ls-notice ${notice.tone}`,
                role: notice.tone === 'error' ? 'alert' : 'status',
                key: 'notice',
              },
              h('span', { className: 'ls-notice-text' }, notice.text),
              h(
                'button',
                {
                  type: 'button',
                  className: 'ls-notice-close',
                  onClick: () => setNotice(null),
                  'aria-label': t('dismiss'),
                  title: t('dismiss'),
                },
                '×',
              ),
            )
          : null;

        content = [
          staleView,
          busyView,
          noticeView,
          h('div', { className: 'ls-grid', key: 'grid' }, sshCard, workspaceCard, serverCard, syncCard),
        ];
      } else if (loading) {
        content = h(
          'div',
          { className: 'ls-state', role: 'status' },
          h('span', { className: 'ls-spinner' }),
          h('span', null, t('loading')),
        );
      } else {
        content = h(
          'div',
          { className: 'ls-error-state', role: 'alert' },
          h('h2', { className: 'ls-error-title' }, t('cannotLoadTitle')),
          h('p', { className: 'ls-error-text' }, loadError || t('errUnknown')),
          h(
            'button',
            {
              type: 'button',
              className: 'ls-btn',
              'data-testid': 'retry',
              onClick: () => {
                void refreshStatus({ silent: false }).finally(() => {
                  if (mountedRef.current) setLoading(false);
                });
              },
              disabled: refreshing,
            },
            refreshing ? t('refreshing') : t('retry'),
          ),
        );
      }

      return h(
        'section',
        { className: 'ls-app', 'data-testid': 'ssh-backup-page', 'aria-label': t('title') },
        h('style', null, CSS),
        h('div', { className: 'ls-scroll' }, h('div', { className: 'ls-container' }, header, content)),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'lan-sync: zh dictionary');
        ctx.effect(() => ctx.locale.register(NS, 'en', en), 'lan-sync: en dictionary');
        // Soft dependency: when the DSH client exposes its `sessions` service,
        // refresh its list after a pull so imported titles appear without a
        // click. Absence (older hosts/tests) leaves the page unaffected.
        installSessionSyncRefresh(ctx);
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 25,
              locale: NS,
              label: () => t('panel'),
            },
            PanelIcon,
          ),
        );
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
            },
            SshBackupPage,
          ),
        );
      },
      __test: {
        zh,
        en,
        fromSettings,
        validateSettingsForm,
        validChannel,
        sshFieldSignature,
        errorText,
        formatBytes,
        formatTime,
        shortSha,
        suggestionsOf,
        resultView,
        reasonLabel,
        attachmentReasonLabel,
        platformLabel,
        triggerLabel,
        countOf,
        kindLabel,
        createSessionSyncRefresher,
        createSessionSyncWatcher,
      },
    };
  },
});
