# 迅雷转存更新（dsh-xunlei-updater）

给 DeepSeek Harness 用的插件：**跟踪迅雷分享链接的更新**。在侧栏打开面板，把任意迅雷分享链接（或整段分享口令，可带提取码）粘贴到输入框点「添加分享」，就能看到该分享的文件列表并自动下载其中的文件、解压到工作区 `下载` 文件夹（解压完成后压缩包自动删除）；可以同时跟踪多个分享，面板顶部用胶囊标签切换/移除。**只下载之后新增的文件**（基线/已下载的旧文件不动；新添加的分享首个检查例外：它的文件会全部当作新文件，立即排队下载）；每天凌晨 1 点自动检测所有分享一次，有新文件就下载并解压（DSH 运行时由插件执行；DSH 关闭时由独立脚本 + Windows 计划任务执行，开机自启动，见下文）；每周六凌晨 2 点再自动重试失败项/补做错过的检测，之后由每周六 2 点的 AI 修复任务处理仍失败的新格式（规则未覆盖的压缩方式等）。

## 安装

需要先安装 DeepSeek Harness（DSH）。这是一个标准 DSH bundle 插件（Host + Client 两半）：

1. 下载本仓库（`Code` → `Download ZIP` 解压，或 `git clone`），文件夹改名为 `dsh-xunlei-updater`，放到任意目录；
2. 在 DSH 里把这个目录作为本地 bundle 安装并启用（在对话里让 agent 用 `plugin_manager install_bundle` 安装该目录也可以）；
3. 刷新 DSH 页面，左侧栏出现「迅雷转存」图标，打开面板粘贴迅雷分享链接即可；
4. 首次使用前按「凭据与安全」一节准备 `creds.json`（迅雷网页版登录凭据），否则下载会报「登录已失效」。

> 本仓库只包含插件代码与文档：`xunlei-data/`（登录凭据、状态、日志）、`下载/` 等运行时数据都在插件目录外，已由 `.gitignore` 忽略，请勿上传。

## 它做什么

- **侧栏入口**：左侧栏「迅雷转存」图标 → 主区域面板。最上方是分享链接输入框（粘贴整段分享口令也行，如「分享文件：… 链接：https://pan.xunlei.com/s/… 提取码：…」）；下方胶囊标签列出已跟踪的分享（标题、文件数、新文件/失败数，当前分享高亮），点击切换、点 ✕ 移除。文件列表按日期文件夹分组（名称、大小、日期、新文件/未下载/下载中/已下载/失败徽标）。
- **添加任意分享**：粘贴链接/口令 → 点「添加分享」（或回车）。插件解析链接与提取码、免登录拉取分享文件列表，把该分享的文件全部当作新文件排进下载队列，并自动切换到该分享；同一分享重复粘贴不会重复添加（只更新链接/提取码并按未完成项补下载）。提取码缺失或链接失效会在面板顶部报错；移除分享只移除面板记录，已下载的文件保留在磁盘、不再检查它的更新。
- **点击下载并解压**：文件先由你的迅雷会员账号转存到迅雷云盘，取回直链后多线程（http 分片，最多 8 路）下载，然后按压缩包实际情况自动解压：
  - 主解压器是插件自带的 **7-Zip 26.04**（`tools/7z/7z.exe` + `7z.dll`）：zip（含 GBK 文件名）、7z / 分卷 7z（`.7z.001`+）、RAR（含 **RAR5 加密**）都能解；`bsdtar`（Windows 自带 `C:\Windows\System32\tar.exe`）只作兜底；`tools/7zr.exe` 保留作 7z 的备用；
  - 加密压缩包的密码从同目录说明文本里的「密码/密：」自动识别（如 `密：ql123`、`密：1122`），逐个候选尝试；
  - "图种"压缩包（PNG 尾部追加 RAR5/7z 数据，如"改后缀为7z"）：按签名定位追加数据并提取，再交给 7-Zip 解 RAR/7z（`example.txt` 这类说明文本解压后自动删除）；
  - 伪装后缀：解压出的 `.doc/.png` 等文件如果文件头其实是 mp4/mkv/avi/flv/mov，会自动改回正确后缀（如 `example.doc` 实为 mp4 → `example.mp4`）；
  - **内容去重**：同一日期文件夹里，如果新解压出的文件与已有文件（或同批解压的另一个文件）**大小与 MD5 都相同**，就只保留一份、删掉重复的那份（文件名不同也算重复，如两个不同名的压缩包解出同一个视频时只留 `example.mp4` 一份，日志与"已解压"提示会注明与谁重复）；
  - 多层嵌套会递归解到没有压缩包为止（最多 8 层）。
  - 解压产物移入 `下载\<日期文件夹>\`，重名且内容相同则跳过、不同则自动 ` (2)` 后缀；成功后压缩包（含分卷）与说明文本全部删除，临时云盘副本也会删掉。
- **"更新"怎么判断**：每个分享单独建基线——首次检查某分享时，把它当前已有的文件记为**基线并标为已下载**（不当作新文件、不会自动下载）；之后每次检查，该分享出现新的文件 ID 才标为「新文件」并自动下载。**新添加的分享**例外：拉取列表后它的文件全部当作新文件，自动排队下载（日志会写「已添加分享「…」：共 N 个文件，开始自动下载 N 个」）。新文件一旦下载成功便不再是新文件；下载失败会保留新文件标记，可重试。**手动标记**：每个未下载/失败的文件行都有「标为已下载」按钮（手机端已下过时点一下即可，不会下载、直接记成已下载）；面板工具栏的「全部标为已下载（N）」可一次性把**当前分享**所有未下载/新文件标成已下载。之后都只跟踪新增。
- **补档识别（同文件换 ID 不重复下载）**：分享方删掉文件再重新上传（"补档"）时，迅雷会给它一个新的文件 ID。检查发现未知 ID 时，会先在"已下载、但已不在当前分享里"的旧记录里找同一逻辑文件：**同一路径且大小相同** → 直接沿用旧记录的已下载状态（含解压产物与下载时间），并把状态迁移到新 ID、清掉旧记录；**同日期文件夹内大小相同、文件名不同**（改名补档）也按同一内容沿用。若同路径但**大小不同**，说明内容变了，仍按新文件处理并在日志里注明。旧版本已被误标成新文件/未下载的补档文件也会在下一次检查时自动恢复为已下载。
- **打开面板询问一次**：每次打开面板（挂载）都会检查一次所有分享的更新；若发现新文件，顶部弹出「发现 N 个新文件：…，是否立即下载并解压？」（多个分享时文件名前带分享标题）——「立即下载并解压 / 稍后」。点「立即下载并解压」会下载**所有分享**的新文件；点「稍后」后本次不再追问，工具栏仍保留「下载新文件（N）」按钮。
- **自动任务（每日 1 点检测 + 每周六 2 点修复）**：DSH 运行时由插件的后台定时器每 30 秒看一次表；DSH 关闭时由独立脚本（见下一节）在同一时刻接手。
  - 到 `autoHour`（默认 1 点）且当天未跑过就自动检查**所有已跟踪分享**：没有新文件只记日志；有新文件自动排队下载并解压。
  - 到 `repairHour`（默认 2 点）且当天是 `repairDay`（默认 6 = 周六）、当天未跑过，就跑一轮自动修复：如果 1 点那次没跑成或报错，先补做一次检查；再把**所有分享**里仍标记为失败的文件（以及 1 点下载失败的新文件）重试一遍。重试会复用上次保留在 `下载\.xunlei_stage\<文件ID>\` 里的中间文件（原压缩包或已拆出的内嵌压缩包），不重复下载。
  - 每轮修复结束会把诊断快照写到 `xunlei-data/repair-brief.json`（失败项（含所属分享）、错误、中间目录是否还在、今天 1 点是否跑过、最近错误日志）；每周六 2:05 的 AI 修复任务读取它：无失败项就直接结束；有失败项（通常是"新格式"解压失败）就自动分析、补规则或手动解压、更新状态并重载插件。
  - 面板上有「重试失败项（N）」按钮可随时手动触发一轮修复；也可以往 `xunlei-data/repair-request.json` 写 `{"reason":"..."}`（插件 30 秒内会处理并删除该文件）来触发。
  - **不在时间窗口之外补跑**；DSH 开着时插件执行，DSH 关着时独立脚本执行（两者共用状态、不会重复）。面板上的「自动任务：每日 01:00 检查 · 每周六 02:00 修复（开/关）」按钮是总开关：关掉后插件和独立脚本都不再自动跑（手动按钮仍可用）。
- **运行日志**：面板底部折叠「运行日志」显示最近 40 条（检查、转存、下载速度、解压、失败原因等）。

## 不依赖 DSH 的凌晨 1 点自动下载（开机自启动）

DSH 没开时，凌晨 1 点的检测/下载由独立脚本 `standalone/run.mjs` 完成。它直接复用插件 host 的同一份代码（迅雷接口、状态/补档识别/内容去重、解压、清云盘副本），与插件共用 `xunlei-data/state.json`，检测/修复会覆盖所有已跟踪分享，所以两边记录完全一致、不会重复下载：

- **心跳互斥**：DSH 插件运行时每 30 秒刷新 `xunlei-data/plugin-heartbeat.json`；独立脚本看到心跳（90 秒内）就跳过，交给插件。DSH 关闭后心跳过期，独立脚本才接手。
- **注册计划任务**（当前用户即可，无需管理员）。在插件目录下用 PowerShell 运行：
  `powershell -NoProfile -ExecutionPolicy Bypass -File ".\standalone\install-autostart.ps1"`
  （或写绝对路径）。会创建 3 个任务（任务计划程序 → 任务计划程序库）：

  | 任务 | 触发 | 行为 |
  |---|---|---|
  | `XunleiUpdater-Daily` | 每天 01:00 | `run.mjs --scheduled`：到点检测，有新文件就下载+解压（`StartWhenAvailable`，关机错过后开机补跑） |
  | `XunleiUpdater-Logon` | 用户登录时 | `run.mjs --once`：只有已过 01:00 且今天还没跑过才补跑 |
  | `XunleiUpdater-Repair` | 每周六 02:00 | `run.mjs --repair`：补做 1 点没跑成的检测 + 重试失败项（1 点已正常跑过则不会重复检查） |

- **卸载**：运行 `...\standalone\uninstall-autostart.ps1`（或 `Unregister-ScheduledTask -TaskName 'XunleiUpdater-*'`）。
- **日志**：`xunlei-data/standalone.log`（每次运行的结果与跳过原因；详细下载/解压日志仍在 `state.json` 的 logs 里，面板可见）。
- **不会弹「打开文件 - 安全警告」**：计划任务的动作直接执行 `node "<run.mjs>" --scheduled`（Windows 从 PATH 找 node，CreateProcess 直接启动，不经过 Explorer/ShellExecute），安装脚本还会对插件目录执行 `Unblock-File` 清掉可能存在的 Zone.Identifier；从网上下载的 exe 才容易带“来自网络”标记并在双击时被安全警告拦截。若你以后手动双击下载来的压缩包/exe 看到类似提示，右键 → 属性 → 勾选「解除锁定」，或运行 `Unblock-File <文件>` 即可。
- 独立脚本也可手动跑：`node standalone\run.mjs --check`（只检查不下载）、`--force`（忽略时间/心跳强制跑一次）、`--repair`（立即一轮修复）、`--once`（登录补跑逻辑）、`--scheduled`（每日定时逻辑）。
- 自动任务开关（面板「自动任务」按钮 / `state.autoEnabled`）是总开关；关掉后独立脚本也会跳过。要完全停掉独立脚本请卸载上面 3 个计划任务。
- 独立脚本从 `cordis.patch.yml` 读取 `shareUrl / passCode / downloadDir / dataDir / autoHour / repairHour / repairDay`（`shareUrl/passCode` 只在首次启动加入初始分享；已跟踪的分享都在 `state.json` 里，两边共用）；环境变量 `XUNLEI_UPDATER_DATA_DIR`、`XUNLEI_UPDATER_DOWNLOAD_DIR` 可覆盖目录。

## 凭据与安全

- 插件读取 `<dataDir>/creds.json`，字段：`{ access_token, refresh_token, expires_at, user_id, deviceId }`——这是迅雷网页版（`pan.xunlei.com`，client `Xqp0kJBXWhwaTpB6`）的登录凭据。`deviceId` 可省略：首次运行会随机生成并保存在 `<dataDir>/device-id.txt`。token 过期前会自动用 refresh_token 刷新（刷新后的 token 写回同一文件）。
- **怎么获取 `creds.json`**：在浏览器登录 `pan.xunlei.com` → 开发者工具（F12）→ Application（应用）→ Local Storage → `https://pan.xunlei.com`，找到键 `credentials_Xqp0kJBXWhwaTpB6`，它的 JSON 里就有 `access_token`、`refresh_token`、`expires_at`、`sub`（即 user_id）；把 `access_token / refresh_token / expires_at / user_id` 填进 `creds.json` 即可（`deviceId` 可留空）。`refresh_token` 刷新后会变化，务必一并写入。如果登录失效，重新登录网页版后更新 `creds.json`。
- 这是借用网页版登录态的非官方用法，仅在本机使用、不发给第三方；接口可能随迅雷更新而失效，届时更新插件或重新取凭据。
- 所有面板路由都在 `/xunlei-updater/api/*`，注册时声明 `auth: 'required'`：由 DSH WebServer 按 `connection.admit()` 的信任栅栏（Host/Origin/Sec-Fetch-Site + 桌面会话）先鉴权，再把 admitted peer 交给 handler；非本机同源请求一律拒绝。

## 配置

`cordis.patch.yml` 的 `config`（安装时写入 profile）；也可以用环境变量：

| 键 | 默认 | 说明 |
|---|---|---|
| `shareUrl` | （空） | 可选：首次启动自动加入的迅雷分享 URL（含 `?pwd=` 也可；也支持直接给 `shareId`）；之后可在面板里粘贴任意分享链接添加更多 |
| `passCode` | （空） | 初始分享的提取码（也可直接在 `shareUrl`/分享口令里带）；新分享的提取码从粘贴的链接/口令里解析 |
| `downloadDir` | `<dataDir>/下载` | 下载/解压目标目录 |
| `dataDir` | `$DSH_HOME/xunlei-updater` | 状态 `state.json`、日志、凭据 `creds.json`、`device-id.txt` |
| `autoHour` | `1` | 每日自动检测的小时（0–23） |
| `repairHour` | `2` | 自动修复（补检 + 重试失败项）的小时（0–23） |
| `repairDay` | `6` | 自动修复的星期（0=周日 … 6=周六，默认周六） |
| `autoEnabled` | `true` | 是否启用自动任务（面板也可开关） |

环境变量：`XLU_SHARE_URL`、`XLU_PASS_CODE`、`XLU_DATA_DIR`、`XLU_DOWNLOAD_DIR`、`XLU_DEVICE_ID`（插件）；`XUNLEI_UPDATER_DATA_DIR`、`XUNLEI_UPDATER_DOWNLOAD_DIR`（独立脚本）。配置读取优先级：`cordis.patch.yml` 的 config > 环境变量 > 默认值。

## 目录结构

```
dsh-xunlei-updater/
  index.js          Host 半部：路由 /xunlei-updater/api/*、状态、队列、自动任务
  client.js         Client 半部：侧栏入口 + 面板（window.__ModuleLoader__）
  lib/xunlei.js     迅雷接口：captcha 签名、分享列表、转存、直链、多线程下载、云盘清理
  lib/unpack.js     解压流水线：zip/7z/分卷/图种/说明文本/密码识别/产物移动
  tools/7z/         完整 7-Zip 26.04（7z.exe + 7z.dll）：zip / 7z / 分卷 / RAR5 加密
  tools/7zr.exe     独立 7-Zip 命令行（仅 7z，备用）
  standalone/run.mjs                    独立运行器（不依赖 DSH，由计划任务调用；复用 host 的 createStore）
  standalone/install-autostart.ps1      注册 3 个计划任务（Daily 01:00 / Logon 补跑 / 周六 02:00 Repair）
  standalone/uninstall-autostart.ps1    卸载计划任务
  locale/           插件元数据与导航文案（zh / en）
  icon.svg          插件图标
  cordis.patch.yml  bundle patch（插入插件并写 config）
  README.md
  LICENSE / .gitignore
```

## 数据与状态

- `xunlei-data/state.json`：已跟踪分享表 `shares`（每个分享的 `shareId/title/rootName/passCode/url/user/addedAt/baselineAt/lastCheckAt/files`）与当前活跃分享 `activeShareId`；每个文件的 `shareId/isNew/status/downloadedAt/outputs/error/attempts`、上次检查时间、自动任务与自动修复的上次日期与结果、日志。删掉它等于清空所有分享与基线（删除后重新添加的分享会当作全新、全部下载；旧版本单分享 state 会在读取时自动迁移成 `shares` 结构，原分享作为初始分享）。注意文件名以 `shareId` 区分，不同分享里同路径同名文件互不干扰（下载到同一个 `下载\<日期>\` 时仍会按大小+MD5 去重）。
- `xunlei-data/repair-brief.json`：每次状态保存都会刷新的修复诊断快照（给 AI 修复任务读）。`xunlei-data/repair-request.json`：写这个文件可让插件在 30 秒内跑一轮"补检 + 重试失败项"。
- `xunlei-data/plugin-heartbeat.json`：DSH 插件存活心跳（30 秒刷新），独立脚本据此判断是否跳过；`xunlei-data/standalone.log`：独立脚本运行日志；`standalone.lock`：运行时互斥锁（异常退出后 20 分钟自动忽略）。
- 下载临时文件在 `下载\.xunlei_stage\<文件ID>\`，成功或取消后自动清理；失败时会保留并在日志里给出路径（下次重试会复用其中保留的中间文件：原压缩包或已拆出的内嵌压缩包，不重复下载）。
- `下载\<日期>\` 下已有同名同大小压缩包时会跳过下载直接解压（方便手动补下载后重试）。

## 已验证的行为（开发记录）

- 分享列表：免登录列举 105 个文件夹 / 115 个文件（114 个 zip + 1 个 mp4），包括 `example\example.zip`（44,047,373 B）与 `example-backup.zip`（43,352,111 B）。
- 会员直链下载：转存 → 取直链（`http` 分片，8 路）实测 44 MB / 7.3 秒 ≈ 5.7 MB/s（同一主机 https 仅 ~3.5 KB/s，所以强制 http）。注意迅雷要求 `https://` 直链换为 `http://` 才能满速。
- 云盘清理：`POST /files:batchDelete` 成功，之后 `GET /files/<id>` 404。
- 解压：`example.zip` 内为 `example\example.png`（PNG 尾部追加 43,360,939 B RAR5，含 `example.mp4`）+ `example.txt`；`example-backup.zip` 内为 `example\example.7z.001` + `.7z.002`（密码 `ql123`）+ `example-password.txt`；两条路线解出的 mp4 完全相同（md5 `B008855FB97F200382ED4B7FA0E483BE`）。
- 端到端（host 自测，非 GUI）：`example\example.zip`（11,542,705 B）→ 转存 → 直链下载（实测 1.9–6.6 秒）→ 解压出 `example.doc`（文件头为 MP4）→ 自动改名 `example.mp4` 放入 `下载\example\` → 压缩包删除、云盘副本清理；新文件检测（删掉本地状态后重查 → 标记为新文件 → 「下载新文件」）与自动任务（把 `autoHour` 设为当前小时，30 秒 tick 触发 → 发现 1 个新文件 → 自动下载并解压）均已跑通；接口错误处理（405/404/未知路由）正常。
- 自动修复：把 `example.zip` 标成失败后触发修复 → 重试 1 个、成功 1 个（下载 1.8 秒 + 解压改名），brief 变为 `needsRepair:false`；定时分支（把 `repairHour` 设为当前小时）同样跑通；新格式失败路径（伪造的损坏 zip 留在 stage）→ 复用 stage 不重复下载 → 解压失败 → stage 保留 → brief 标记 `needsRepair:true` 且 `failed[]` 带错误与 `stageDir`。
- 只下载新增 + 内容去重：全新状态首次检查 → 114 个文件全部记为基线且 `status:"done"`、`newIds` 为空（旧文件不下载）；同一文件夹两个新文件 `example-a.zip` / `example-b.zip` 分别解出 `example.mp4` 与 `example-2.mp4`（大小与 MD5 相同）→ 只保留 `example.mp4`，另一份删除并在状态/日志注明「与 example.mp4 内容相同，已删除重复」；`POST /seen`（面板「全部标为已下载」）把未下载项标成已下载。`moveOutputs` 亦覆盖同名同内容、异名同内容、同批重复、同名异内容（自动 ` (2)`）四种情况。
- 补档识别（状态副本注入用例）：同一路径同大小换新 ID → 沿用已下载状态并迁移条目、删除旧条目；同路径但大小变化 → 仍按新文件（`newIds` 只含它）；同目录同大小改名补档 → 沿用；旧版本已标成 pending+isNew 的条目 → 从旧 done 记录治愈为已下载；未涉及的文件保持 done；二次检查结果稳定。用真实生产状态的副本跑一次 `/check`：122 个文件全 done、`newIds`/`newFiles` 为空、无补档日志。
- 手动标记（状态副本注入用例）：`POST /seen {id}` 只把该文件标为 done（清掉 `isNew`/失败信息、记 `markedSeenAt`），其余 pending/failed/done 文件不受影响，`newIds` 只去掉它；日志写明「已标记为已下载：<路径>」；未知 id 返回 404；无 id 的 `POST /seen {}` 仍把剩余未下载项全部标记（日志「已把 N 个文件标记为已下载」）；标记后再 `/check` 全部保持 done、不再出现新文件。
- RAR5 加密图种：`example\example.zip` 解出 `example\example.png`（PNG 尾部追加 12,819,056 B **RAR5 加密**数据）+ `example\example.txt`（`将后缀改为7z` / `密：1122`）。旧版用 bsdtar 报 `Reading encrypted data is not currently supported`；改用自带 7-Zip 后按 `密：1122` 解出 `example.mp4`（12,805,567 B，`ftypisom`，md5 `303370aceada719224b7df448f59f870`）并放入 `下载\example\`；说明文本与内嵌包删除。失败重试路径（保留的 stage 里是已拆出的 `example.rar` 而非原 zip）也能复用 stage 直接解压，不重复下载。
- 不依赖 DSH 的独立运行（状态副本 + 临时下载目录）：`standalone/run.mjs --check` 列出 121 个文件、新文件 0；`--scheduled` 删除一条状态记录模拟新文件 → 自动转存 + 下载 + 解压出 `example\example.mp4`（11,548,486 B）；第二次 `--scheduled` 因 `lastAutoDate` 是今天跳过；心跳新鲜时 `--once` 跳过；心跳过期（2 分钟前）→ 接手跑完检测（0 个新文件）；`--repair` 补检并报告无失败项。三个计划任务注册成功（`XunleiUpdater-Daily`、`XunleiUpdater-Repair`、`XunleiUpdater-Logon`），并用 `Start-ScheduledTask` 逐个触发验证 `LastTaskResult=0`、node 成功执行并写入 `standalone.log`（DSH 插件在运行时正确跳过交给插件）。
- 多分享（host 副本用例 29/29 通过）：旧版单分享 `state.json` 自动迁移为 `shares` 结构（原分享保留、活跃分享正确、文件带 `shareId`，新旧字段/缺失字段兜底）；`POST /share` 粘贴整段分享口令（含「链接：… 提取码：…」）→ 解析出 `shareId` + 提取码 → 拉取列表 → 该分享文件全部作为新文件自动排队下载（`added.queued` 正确）；重复添加同一分享不重复建条目、只补下未完成项；缺提取码/提取码错误、无效链接、`shareId` 不存在的报错文案（400/404）；`POST /share/select` 切换后 `snapshot.files/newIds` 只含当前分享、全局 `newIds/newTotal/newFiles/failedTotal` 汇总所有分享；`POST /download` 跨分享文件 ID 定位正确；`POST /download-new` 一次下载所有分享的新文件；`POST /seen` 无 id=当前分享、带 id=跨分享单文件；`POST /share/remove` 移除分享只删它的文件记录（已下载文件保留）、活跃分享自动落到剩余第一个；`POST /check` 指定/不指定 shareId；两分享各自基线 + 新文件 + 补档识别互不影响；`runRepair` 失败项跨分享重试；`writeBrief`/`snapshot` 字段齐全。
- 多分享 UI：`client.js` 增加分享链接输入框、添加/切换/移除分享胶囊；`node --check` 通过；插件已热重载并经 cordis_inspect 确认客户端槽位仍注册（`sidebar.panellist xunlei order 23`、`main xunlei`）；`standalone/run.mjs --check` 输出多分享摘要；自动任务（1 点检测 / 周六 2 点修复）对所有已跟踪分享生效（计划任务无需改动）。

## 已知边界

- 非官方用法：依赖迅雷网页版登录态与分享/转存接口，接口或验证码策略变化可能导致失效；需要迅雷会员才能正常转存/下载。
- 只做「分享链接 → 文件列表 → 转存 → 下载 → 解压」这一条流程，不提供分享链接的搜索、订阅发现或移动端 App 功能；「1 点自动检测」只在 Windows 计划任务/DSH 运行期间生效。
- 解压规则覆盖常见格式（zip/7z/分卷/rar5 加密/图种/伪装后缀/说明文本密码），未遇到的新格式会失败并保留中间文件，等待每周六的修复流程或手动补充规则。
- 文字（`README.md`、界面）以中文为主，界面文案提供 zh/en。
