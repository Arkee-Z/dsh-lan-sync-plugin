# DSH LAN Sync · SSH 备份

用一台自建的 SSH 主机作为 DSH 会话与工作区文件的备份中心。多台客户端（Windows / macOS / Linux）通过 SSH 把当前工作区推送到服务端，并在条件满足时拉回其他客户端的新记录。**当前版本只使用 SSH 备份；不再使用 GitHub 同步、GitHub token 或局域网 HTTP/UDP 直连。**

服务端只需要 OpenSSH 与 Python 3；**不需要运行 DSH，不需要 Node，也不需要 GitHub 账号**。

> 源码仓库：<https://github.com/Arkee-Z/dsh-lan-sync-plugin>

## 当前行为（v0.3.1）

- **只走 SSH**：客户端使用系统 OpenSSH（`ssh`）连接备份主机；本机用 `tar` 打包/解包对象，远端用 Python 3 helper 管理数据。
- **多客户端保留记录**：服务端为每个客户端保存一份“当前清单（manifest）”，并单独保留一个只追加的目录（catalog）保存所有会话/文件的版本。任何一个客户端仍然持有某个会话或文件时，服务端不会建议清理它。
- **只有两端都没有才建议清理**：只有至少 **两个客户端**登记后，服务端才会对“catalog 中存在、但没有任何客户端当前清单持有”的会话/文件给出清理建议；清理必须由用户在界面中明确确认，**永远不会自动删除服务端记录**。
- **本机删除不等于服务端删除**：本机会话/文件删除后，本机记录一个 tombstone（墓碑）；自动拉取会跳过它，避免刚删掉的记录又被拉回来。服务端仍保留该记录，直到所有客户端都不再持有并由用户确认清理。
- **安全自动拉取**：只有当某条本机缺失的记录在服务端**恰好存在一个当前版本**（某个客户端当前清单持有的 hash）、本机没有墓碑、且不在 `syncFiles` 关闭范围时，才会自动拉取。若不同客户端当前持有不同版本，则列为“内容不一致，未自动拉取”，不自动生成 `session-sync-*` 副本，也不覆盖本机记录。只有历史 catalog 版本、没有任何客户端持有的孤儿记录也不会被新客户端复活。
- **不自动删除本机记录**：同步只新增/拉取，不覆盖本机已有会话或文件，不删除本机会话或文件。
- **会话安全**：沿用 DSH v4 会话校验、严格的 session 日志检查和导入前备份。结构非法、不可读、空日志不会被当作有效记录导入；本地扫描跳过（invalid/unreadable）的记录会保留之前的清单条目，**不会**被误判为本地删除。
- **文件**：默认同时备份工作区文件；关闭“同时备份工作区文件”后不传文件、不拉文件，但保留已有文件清单，不会因为关闭而被建议清理。
- **会话附件（图片等）**：自动同步会话日志引用到的 DSH 附件对象（`attachmentId: sha256:<hex>`，例如对话/工具结果中的图片）。附件按内容寻址保存在客户端 `DSH home/attachments/v1/objects/<sha前2位>/<sha>`，服务端对应 `objects/attachments/<sha>`；它们属于会话数据，**不受“同时备份工作区文件”开关影响**，也不会被清理建议或清理操作删除。已经在本机的会话若引用了本机缺失的附件（例如从其他客户端拉取会话时漏掉的图片），下次同步会从服务端补齐；服务端暂时没有时只在同步结果 `missingAttachments` 与日志中给出警告（不修改会话内容），等持有该附件的其他客户端上传后再同步即可补齐。
- **自动备份**：默认每 15 分钟运行一次相同的 SSH 同步；可关闭或改为 5 / 15 / 30 / 60 分钟。
- **无 GitHub 运行时**：没有 GitHub API 调用、没有 GitHub token 读取、没有 GitHub/局域网直连的界面与接口。

## 要求

| 位置 | 需要 |
| --- | --- |
| 备份主机（例如 `backup-host`） | OpenSSH server、Python 3（标准库即可）。默认数据目录 `~/.dsh-lan-sync-hub`，helper 自动安装到 `~/.dsh-lan-sync-hub.py`。无需 DSH/Node。 |
| 客户端（Windows / macOS / Linux） | DSH Web、系统 `ssh`、`tar`；插件 v0.3.1。首次可手工生成一把专用 SSH 密钥。 |
| 网络 | 客户端能访问备份主机的 SSH 端口（默认 22）。 |

所有客户端必须使用相同的 remote root 与 channel（默认 `~/.dsh-lan-sync-hub` 与 `default`），但各自使用自己的 SSH 目标、密钥路径和工作区。

## 安装

1. 取得源码：`git clone https://github.com/Arkee-Z/dsh-lan-sync-plugin.git`。
2. 把本目录作为 DSH Web profile 的 bundle 安装并启用（包名为 `@local/dsh-lan-sync`；可使用 DSH 的插件管理器安装本地 bundle 目录）。安装后重新加载/重启 DSH Web。
3. 侧栏会出现“局域网同步”入口，当前版本的页面标题为“SSH 备份”。

## 首次配置客户端

1. **生成仅用于备份的 SSH 密钥**（无口令；如果已存在不会覆盖）：

   ```sh
   cd /path/to/dsh-lan-sync
   sh scripts/setup-ssh-hub-key.sh
   ```

   它会打印公钥。默认私钥路径为 `~/.ssh/id_ed25519_dsh_hub`。

2. **把公钥加入备份主机用户的 `~/.ssh/authorized_keys`**：

   ```sh
   mkdir -p ~/.ssh && chmod 700 ~/.ssh
   printf '%s\n' 'ssh-ed25519 AAAA...粘贴上面输出的整行公钥...' >> ~/.ssh/authorized_keys
   chmod 600 ~/.ssh/authorized_keys
   ```

   注意：这一步要在**备份主机**上、对运行 SSH 服务的那个用户执行，不是在客户端上。

3. **先验证 SSH**（交互一次以接受主机密钥；之后插件使用 `BatchMode=yes`，不会提示密码）：

   ```sh
   ssh -i ~/.ssh/id_ed25519_dsh_hub -o IdentitiesOnly=yes <user>@<backup-host> true
   ```

   如果 `~/.ssh/config` 已经配置了别名（例如 `Host backup-host`），也可以把目标写成该别名。

4. **在客户端的 DSH UI** 打开“局域网同步”，填写：
   - SSH 目标：`<user>@<backup-host>`（或已配置的 SSH 别名）
   - 端口：`22`
   - 私钥路径：`~/.ssh/id_ed25519_dsh_hub`（客户端本机路径，支持 `~`）
   - 服务器备份目录：`~/.dsh-lan-sync-hub`
   - 频道：`default`（所有客户端保持一致）
   - 工作区：选择本机要备份的 DSH 工作区
   - 同时备份工作区文件：建议开启
   - 自动备份：建议 15 分钟

   点击“保存设置”→“测试连接”。通过后点击“立即同步”。第一次会拉取服务端已有的单版本记录，并把本机现有记录推上去；不会删除或覆盖本机已有的会话/文件。

5. **接入第二个客户端**：重复以上步骤，使用同一 remote root 和 channel。完成后服务端备份卡应显示多个不同标识的客户端（名称由各自 DSH 状态决定）。

6. **之后**：至少有**两个客户端**登记后，服务端备份卡才会显示清理建议。只有在所有客户端都不再持有某个会话/文件时，该记录才会出现在建议里；仍然需要手动点“清理服务端记录”并确认。

> 如果多个客户端登记后仍显示“等待两个客户端”，先点“刷新状态”/“测试连接”；检查各端的 **remote root 与 channel** 是否完全一致，以及状态里的“已登记的客户端”是否有多个不同标识。若两台设备的 `deviceId` 相同（通常是把整个 DSH 状态目录/state 文件复制到了另一台机器），服务端会把它们视为同一客户端，需要让每台设备使用独立状态。

## 工作区、频道与版本

- 一个 **channel 对应一个逻辑工作区**。多台客户端应使用相同 channel（默认 `default`），各自选择本机对应的同一个工作区。不要把不同工作区混在一个 channel 里。
- 修改工作区但保持同一 channel 会让本机把新工作区当成旧工作区的变化；切换逻辑工作区时请同时换 channel（或保持工作区不变）。界面和文档都会提示这一点。
- 一个会话/文件在服务端可以有多个历史版本（例如同一会话在不同时间被持续备份）。同一会话 ID 在客户端清单里只有它当前的一份内容 hash；不同客户端当前持有不同 hash 时才叫“内容不一致”。
- 历史版本不会阻塞自动拉取：新客户端只看**各客户端当前清单持有的 distinct hash**；旧版本只用于保留与恢复，不参与冲突判断。

## 删除、保留与清理

这是本插件最重要的规则：

1. 客户端同步时只更新自己的当前清单，不向服务端发送“删除某会话/文件”的指令。
2. 服务端 catalog **只追加**版本；客户端清单中缺少某记录，仅表示“这个客户端当前没有它”。只要任意一个已登记客户端的清单仍持有该会话/文件，服务端就保留它。
3. 服务端 helper 计算清理建议时要求 **至少两个已登记客户端**，且建议中的每个会话 ID/文件路径都没有出现在任一客户端当前清单里。
4. 用户在“服务端备份”卡片看到建议，点击“清理服务端记录”，在确认面板再次确认后，插件才调用 helper 删除这些记录的**所有版本**，并删除不再被 catalog 引用的对象。该操作不可撤销（会真正删除服务端数据）；客户端本机文件/会话不会被删除。
5. 客户端本机的删除会写入本地 tombstone，防止该客户端下次同步把同一条记录自动拉回来。墓碑是本地的，不会上传为删除指令。
6. catalog 中只有历史版本、但没有任何客户端持有的孤儿记录不会被自动拉取；新客户端不会复活它们。它们会留在服务端，直到满足清理条件并被用户确认清理。
7. **会话附件例外**：附件对象按内容寻址、永不删除——清理既不会建议删除附件，也不会删除 `catalog.attachments` 或 `objects/attachments/*`，即使已经没有任何客户端清单引用它们。这样即使某个会话被清理后重建/恢复，它引用的历史图片仍可补齐。

因此：**一台客户端删除，服务端不会删除；两端都删除后只“建议”删除；用户确认才删除。**（会话附件始终保留。）

## 数据布局与校验

服务端默认根目录（以 `~` 为例）：

```text
~/.dsh-lan-sync-hub.py                 # Python helper（插件测试/同步时自动安装/更新）
~/.dsh-lan-sync-hub/
  channels/<channel>/
    catalog.json                       # 所有版本：sessions[id][sha] / files[path][sha] / attachments[sha]
    clients/<clientId>.json            # 每个客户端最近一次上报的当前清单（含 attachments）
    objects/sessions/<sha256>          # 规范化会话日志文本
    objects/files/<sha256>             # 原始文件字节
    objects/attachments/<sha256>       # 会话引用的附件对象（原始字节，按内容寻址，永不清理）
    .lock                              # flock：读共享、写独占
```

- 会话的 `sha256` / `size` 是 **规范化会话文本字节** 的 SHA-256 / 长度（header 去掉 `cwd`，保留 `id`，事件保持不变）。
- 文件的 `sha256` / `size` 是原始字节的 SHA-256 / 长度。
- 附件的 `sha256` / `size` 是附件对象原始字节的 SHA-256 / 长度（与 DSH `attachments/v1/objects/<前2位>/<sha>` 一致）。客户端清单中的 `attachments` 字段为 `{ "<sha256>": { "size": n } }`，只列出该客户端当前有效会话引用且本机已校验存在的附件；旧版清单没有该字段时按空集合处理（向后兼容）。服务端 `catalog.attachments` 只追加、不删除，状态/统计里的 `objects`/`bytes` 包含附件对象。
- 客户端会在同步时检查本机有效会话引用的附件：本机缺失但服务端 catalog 有的会校验 sha256/大小后原子写入本机附件存储（损坏的同名内容寻址文件会用校验通过的字节修复）；本机与服务端都没有的只在结果 `missingAttachments` 与日志中警告，不改写会话日志。
- helper 对上传的 tar 做安全校验（拒绝绝对路径、`..`、符号链接/硬链接、未知文件、重复对象等），校验 sha256 与大小；对象写入、catalog 与客户端清单更新是原子/串行化的，失败不会留下半更新状态。
- 损坏的 catalog 或客户端清单会**显式失败并拒绝覆盖**，清理也会被阻止；不会丢服务端数据。
- 客户端上传 tar 只会发送客户端清单和新增对象；catalog 由 helper 追加，不会因为某客户端上传而缩减。

本地状态位于 DSH home 下的 `lan-sync/`（例如 Windows `%USERPROFILE%\.dsh\lan-sync\`、macOS/Linux `~/.dsh/lan-sync/`）：`state.json` 保存设置、各 channel 的本地基线清单、墓碑、最近结果；日志有上限。SSH 私钥内容**不会被插件读取或写入状态**，只保存路径并交给系统 `ssh -i` 使用。

## 从旧 GitHub/LAN 版本迁移

第一次加载新版 SSH 备份插件时会自动迁移旧状态：

- 旧的 `state.json` 先逐字节备份为 `state.pre-ssh.backup.json`；旧 `secret.json` 备份为 `secret.pre-ssh.backup.json`（权限保持 0600）后被移除，新代码不会读取旧的 GitHub token 或 LAN 配对码。
- 保留 `deviceId`、`deviceName`、`workspaceId`、`syncFiles`、`autoSyncMinutes`；旧的 GitHub 仓库、分支、`peerBases`、LAN 状态与旧日志不进入新状态。
- 旧 GitHub 同步仓库**不会被读取，也不会自动迁移到 SSH hub**。它保持原样；如果其中还有需要保留的历史快照，请在删除/归档该 GitHub 仓库前自行备份。新 hub 从各客户端当前工作区开始建立备份。
- 旧的 GitHub/LAN 代码、测试与界面已从插件中移除；旧 GitHub 远程仓库本身不会被插件修改。
- 旧的 GitHub 自动同步/直连不会在新插件里运行。**仍在运行旧插件的客户端必须先更新到 v0.3.1**，才能停止其旧 GitHub/LAN 行为。

### 旧版 `session-sync-*` 副本与丢失历史

- 旧版插件在冲突时可能生成 `session-sync-*` 副本；这类副本的 header id 被改写，但 DSH v4 的 delivery marker 仍指向原会话，DSH 会报 `current-generation delivery marker names the wrong Session`。新插件验证会拒绝再次导入这类日志，并在拉取计划中隔离（不会再次写进本机），但**不会自动删除客户端上已有的旧副本**。
- 如果原始会话或附件只在已被清理的旧日志/备份中存在，SSH hub 无法恢复；hub 只从各客户端当前有效的工作区内容开始建立备份。

## 界面说明

- **SSH 服务器**：填写目标、端口、私钥路径、远端备份目录、频道；可保存设置、测试连接。测试会保存未保存的修改，然后通过 SSH 检查服务器并安装/更新 helper。
- **本机工作区**：选择工作区、文件同步、自动备份间隔、本机标识。一个 channel 只对应一个逻辑工作区。
- **服务端备份**：显示最近一次测试/同步/清理取得的服务端快照（轮询不会触发 SSH）。包括客户端列表、总量、清理建议、清理确认面板。
- **同步**：立即同步、最近结果（拉取/推送/上传对象/内容不一致/跳过/错误）与日志。
- 界面首次打开会调用一次 `/test`；之后每 5 秒只读取缓存的状态。服务器无响应时页面仍可操作，错误会显示。

HTTP 接口（同源、使用 DSH Web 的 trust fence，`cache-control: no-store`）：

- `GET  /dsh-lan-sync/status`
- `POST /dsh-lan-sync/settings`
- `POST /dsh-lan-sync/test`
- `POST /dsh-lan-sync/sync`
- `POST /dsh-lan-sync/cleanup`（必须带 `{ "confirm": true }`）
- `POST /dsh-lan-sync/warm-cache`（本地预热缺失的投影缓存，不触发 SSH；`/sync` 会在本地扫描后自动做同样的事，插件启动时也会对已选工作区执行一次）

`/sync` 结果在原有字段外包含：`attachments: { fetched, uploaded, present }` 与 `missingAttachments: [{ sha256, size?, reason, sessions }]`；`status.server.totals` 增加 `attachments`，`server.clients[]` 增加 `attachments` 计数。`status.lastResult` 持久化同一结果。会话附件是“警告”而不是同步错误；只有拉取附件对象时 SSH/helper 失败会记入 `errors`。

不再存在 `/lan-sync`、`/lan/rotate`、`/auto`、`/reset`、`/refresh` 或任何 GitHub 路由。

## 安全注意

- 专用密钥默认无口令，仅用于这台备份主机；请限制 `~/.ssh` 目录权限并妥善保管私钥。不要在 OneDrive/工作区里传播私钥。
- 插件使用系统 `ssh`，不会关闭主机密钥校验；`~/.ssh/known_hosts` 中需要已有备份主机的主机密钥（首次可交互运行一次 `ssh ... true` 接受）。`BatchMode=yes` 避免在后台等待密码。
- 不把私钥内容、GitHub token、配对码写入网页或状态。
- 服务器 helper 只接受固定格式的对象/清单，tar 路径与哈希都会被校验；服务端数据目录建议权限 700（helper 自动创建/约束）。
- 服务端清理是真实删除且不可恢复；只有在确认所有客户端都不再需要这些记录时再执行。

## 测试与验证

在插件目录中运行：

```sh
# 默认测试（跳过需要真实 SSH hub 的测试）
node --test "test/*.test.mjs"

# 连同实机 SSH 测试一起运行（会连接当前配置的 SSH hub，
# 只使用临时根目录和临时频道；请先确认配置不会触碰生产数据）
DSH_SSH_LIVE=1 node --test "test/*.test.mjs"
```

也可以运行 `npm test`（等价于上面的默认测试）。

当前版本（0.3.1）测试集共 **159** 项：默认跳过 2 项需要 `DSH_SSH_LIVE=1` 的实机 SSH 测试，其余 **157** 项全部通过。测试覆盖：

- 会话 artifact 安全（`inspectSessionLog`、非法日志跳过、v4 delivery marker 校验、替换/删除前备份、拒绝有损替换）；
- 会话投影缓存预热/标题即时显示、隔离（rejected）集合与配额重试；
- 会话附件（`attachmentId` 引用提取、`attachments/v1/objects` 校验读写、上传/拉取/延迟补齐/缺失警告、清理保留）；
- hub 纯逻辑、状态迁移、引擎事务与 mutex；
- 客户端 UI 交互与清理确认；
- 真实 `ssh` + helper 的 state/upload/fetch/cleanup 生命周期，以及真实 helper 的路径/哈希/重复对象/损坏状态拒绝、附件上传/拉取与清理保留。

## 故障排查

- **`Permission denied (publickey,password)`**：确认 `~/.ssh/id_ed25519_dsh_hub.pub` 已加入备份主机目标用户的 `authorized_keys`；确认 UI 的私钥路径是客户端本机路径；先手工运行 `ssh -i <私钥> -o IdentitiesOnly=yes <user>@<backup-host> true`。
- **`Host key verification failed`**：先在客户端交互运行一次 `ssh ... true` 接受备份主机的主机密钥；插件不会自动关闭校验。
- **`ssh: Could not resolve hostname <alias>`**：客户端若没有对应的 SSH 别名，SSH 目标直接填 `<user>@<backup-host>`，或在 `~/.ssh/config` 增加该别名。
- **测试连接失败 / `python3` 相关错误**：确认备份主机上有 Python 3；helper 会自动安装到 `~/.dsh-lan-sync-hub.py`。如 helper 损坏，重新点击“测试连接”会自动更新（需要先能 SSH）。
- **等待两个客户端**：这是安全设计。至少两台不同 `deviceId` 的客户端各同步一次后，清理建议才会出现。检查各端 channel/root 是否一致。
- **“内容不一致，未自动拉取”**：不同客户端当前持有同一会话/文件的不同版本；不会自动覆盖或合并。所有版本仍在服务端，确认保留哪一份后再处理。
- **“会话附件缺失” / 会话能打开但继续对话失败（`ATTACHMENT_NOT_FOUND`）**：会话日志引用到的图片附件不在本机 `attachments/v1/objects` 中。检查是否至少有一台持有这些图片的客户端已更新到 v0.3.1 并同步；它上传后，本机再同步一次会自动补齐（无需重新拉取会话）。`missingAttachments` 列出缺失附件的 sha、大小、原因和相关会话；`lastResult` 与日志里也有记录。若所有客户端都没有该对象则无法自动恢复，会话记录本身不会被改写。
- **macOS 上传报 `unsafe tar member name: '._manifest.json'`**：macOS 的 `tar` 会把带扩展属性（如 `com.apple.provenance`）的文件附带成 AppleDouble 成员。0.3.1 起上传 tar 子进程设置 `COPYFILE_DISABLE=1`，不再发送 `._*` 成员；升级并重新加载插件即可。helper 仍为 1.1.0。
- **同步很慢或首次很大**：第一次会把当前工作区全部文件/会话上传；后续只上传新增或内容变化的对象。默认单文件上限 10 MB、最多 5000 个文件；`.git`、`node_modules`、`.DS_Store`、`Thumbs.db`、`.dsh-lan-sync`、`.tmp-work` 不会同步。被跳过的记录会在结果“本机跳过”中列出。
- **旧 GitHub 同步仍在运行**：仍在运行旧版插件的客户端需要更新到 v0.3.1 并重新加载，否则它仍可能按旧协议访问 GitHub/LAN。当前插件的 GitHub 代码已移除。

## 主要文件

- `index.js` — Host：设置/状态/测试/同步/清理/预热路由、自动定时器、状态迁移、trust fence、`api-session/added` 通知。
- `lib/hub.js` — 本地清单/墓碑/拉取/上传/附件计划、服务端状态映射、`HubSyncEngine`（含附件补齐与缺失警告）。
- `lib/ssh.js` — 系统 `ssh` + `tar` 传输、helper 安装、错误映射（支持 `attachments` 对象种类）。
- `server/hub.py` — 备份主机上的 Python helper（state/upload/fetch/cleanup；只依赖标准库；`catalog.attachments`/`objects/attachments` 保留策略）。
- `lib/dsh-data.js` — 工作区扫描、会话校验/导入、文件读写、附件引用提取与 `attachments/v1/objects` 校验读写、投影缓存预热、备份（沿用并补充内容 hash/`.tmp-work` 排除）。
- `lib/store.js` — 新状态模型与旧 GitHub/LAN 状态迁移/备份。
- `client.js` — Web UI（中文/English）。
- `scripts/setup-ssh-hub-key.sh` — 在 macOS/Linux 客户端生成专用密钥并打印公钥。
- `test/` — 测试。

---

### English summary

DSH LAN Sync v0.3.1 replaces GitHub synchronization with a plain SSH backup hub. Multiple clients (Windows, macOS, Linux) push their current workspace manifests and content-addressed objects to a self-hosted SSH host (Python helper + SSH only; no DSH/Node/GitHub on the server). The server keeps every version and only suggests cleanup for a session/file when at least two clients are registered and none of their current manifests still holds it; deletion requires explicit user confirmation. Local deletions are recorded as tombstones and are not auto-pulled back. Single-current-version records are auto-pulled into clients that lack them; divergent current versions are reported but never overwritten or merged into conflict copies. Session attachment objects (images referenced by `attachmentId: sha256:<hex>` in session logs) are synced as a separate content-addressed `attachments` object kind: locally present refs are listed in `manifest.attachments`, missing local attachments are fetched from the hub and materialized under `attachments/v1/objects/<2>/<sha>` (reported as `missingAttachments` warnings when unavailable), and cleanup never deletes or suggests attachments. Imported sessions get their DSH projection cache primed so titles appear immediately, and the host emits `api-session/added` to refresh open clients. No GitHub API, token, or LAN direct service is used. Old GitHub/LAN state is backed up and migrated; the old GitHub repository is not read or modified.


