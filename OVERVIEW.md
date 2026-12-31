# Agent Usage

在 Paseo 中查看各编码 Agent 的本地用量统计。

数据源（在 daemon 所在机器本地读取；远端机器数据经 SSH 采集，见下文）：

- Claude Code：`~/.claude/projects`（含 subagents）
- Codex：`~/.codex/sessions` 与 `~/.codex/archived_sessions`
- OpenCode：`~/.local/share/opencode/opencode.db`（通过 node:sqlite 只读；自动识别 1.x 的 `session`/`message` 与 2.x 的 `session_v2`/`session_message`，迁移期间按消息 ID 去重；reasoning token 计入输出，与计费口径一致）
- Antigravity CLI（agy）：通过 Node 22.5+ 的 node:sqlite 只读访问 `~/.gemini/antigravity-cli/conversations/*.db` 的生成元数据和步骤时间戳，以及会话索引中的工作区路径。仅统计可读取的数据库中保留的调用，思考 Token 已计入输出，账单金额不可用。
- Pi：`~/.pi/agent/sessions`（含 forks 与子会话目录；跨文件按消息去重，fork 复制段不重复计）
- Codebuddy Code：`~/.codebuddy/projects`（含 `subagents/` 子目录；读取每行 `providerData.usage`，`inputTokens` 含缓存读取部分，已拆出为 cacheRead 以免重复计数，且 cacheRead 不超过 inputTokens；reasoning token 单独记录；日志不含成本与 cache-write 字段，故 cost 与 cacheWrite 均记为 0。父会话与 subagent 的 message id 不重叠——已用真实日志核对无重叠，跨文件账本留作后续）

界面：侧边栏底部「用量」行显示今日 token；点击打开全屏看板。看板包含 6 个预设页（总览、构成、效率、节奏、会话、对比），也支持自定义页面（空白新建或复制当前页，改名、排序、隐藏、删除；自定义页只在聚合视图生效，Agent 视图复用预设页）。每张图表都是卡片，可上移/下移、整行/半宽、隐藏或移除，布局按页面保存在本机偏好里。

- 看板顶部展示可关闭的「开源共创」横幅，可直接前往 GitHub 提 Issue 或提 PR；关闭状态会持久化并永久隐藏该横幅，配置页仍保留按问题、功能需求和 Agent 接入分类的 Issue 模板入口
- 顶部是胶囊筛选条：设备选择（聚合 / 本机 / 各远端）、Agent 选择（总览 + Claude Code / Codex / OpenCode / Pi / Antigravity (agy) / Codebuddy Code）、时间范围与粒度，右侧是配置与刷新；下一行是胶囊页签（总览、构成、效率、节奏、会话、对比）和页面操作，页面提示单独一行
- 筛选菜单在按钮下方展开，靠近右边缘时向左避让，不遮暗图表；选择选项、点击外部或按 Esc 关闭
- 看板根据实际可用宽度排成一列或两列，「用量脉搏」指标条按容器宽度排成 5 / 4 / 2 / 1 列。缩放和旋转只调整显示，不保存布局或重新取数。可用 Tab 移动焦点、Enter 或空格激活页签、指标、说明和分页，用 Esc 关闭说明。在用量页还有快捷键：R 刷新、D 打开日期范围、E 切换布局编辑、1–6 切换页面（可在 Paseo 设置 → 快捷键里改）。
- 总览：用量脉搏、趋势（全部/非缓存 Token 堆叠、请求、成本、7 日预测）、周期对比、异常日、Agent 份额、主机对比
- 构成：Token 构成、模型/项目排行与集中度、Agent × 模型、项目 × Agent、矩形占比
- 效率：缓存命中率、缓存读写、请求均量、输入输出结构、模型效率象限、成本趋势/效率、累计曲线
- 节奏：年历热力图、星期 × 小时打卡、24 小时画像、星期画像、活跃度与连续天数、时段 × Agent
- 会话：会话散点、时长/Token 分布、Top 会话、会话泳道、请求大小、近期速率、分页会话明细与请求日志
- 对比：Agent 雷达、月度预算燃烧率与月末预测、数据覆盖与主机同步状态
- 图表交互：点按图表查看当期明细；卡片标题旁的圆圈问号可悬浮/点按查看说明；列表默认 Top 5/6，可展开；成本卡与预算卡优先采用日志上报成本，未上报模型及未上报调用按内置 API 费率表估算并展示缓存节省（`:free` / `-free` 优先计为 $0，未知新版本保持未定价；未定价模型及缺少模型明细的旧版会话缓存会在 UI 显式提示，可在配置页自定义单价，旧会话需重扫补齐模型明细）；自定义范围在下拉面板里选择（紧贴筛选条）：预设（最近 7/14/30/90 天、本月、上月）加月历，可点选区间、悬停预览，Tab 聚焦后 Enter/空格选择、Esc 关闭，「清除」回到默认范围，应用后生效
- 会话明细按会话 ID 聚合，单个 Agent 展示最近 200 个；请求日志底层每个 Agent 保留约 400 条、报告最多展示 120 条；两者每页 20 条

刷新机制：首次扫描全量历史日志（本机约 30 秒，其间页面显示扫描进度），之后按文件增量刷新（约 1~2 秒），agy 按会话逐库刷新以同步数据库修订并保留已删除会话的归档；单个活跃日志文件缩容时仅局部重扫该文件而不清空已归档历史；Agent 回合结束后会自动触发防抖增量刷新。插件升级保持 v13 缓存兼容，不丢弃既有归档。会话索引最多保留 8000 个最近会话（超出按会话末次活动时间淘汰）。

看板查询：切换页面或筛选条件时，看板按需合并当前页可见卡片的数据请求，优先复用相同筛选条件下仍有效的结果。首次打开尚未加载的页面时，可能需要取数；不依赖时间序列的页面忽略趋势粒度，切换粒度不会触发重新取数，切回依赖时间序列的页面后恢复按所选粒度取数。后台轮询在普通状态下每 30 秒一次，扫描进行中缩短为 2.5 秒（单 Agent 视图同样）。偏好尚未加载完成时，侧边栏可能先单独请求一次今日总量。侧边栏单独显示时只查询今日总量；设备选「聚合」、Agent 选「总览」、范围选「今日」，且当前页依赖时间序列时为「日」粒度、不依赖时等效「日」粒度的情况下，侧边栏可直接复用看板返回的今日总量。超长区间的趋势序列由服务端截断（小时保留最近 2400 小时；日/周/月保留最早 400 天 / 480 周 / 480 月），其余汇总仍覆盖完整区间；UI 仅在序列被截断时提示实际覆盖区间。

配置（用量页右上角「配置」或 Paseo 设置 → 插件）：

- **通用**：界面语言（跟随系统 / 中文 / English，自动检测系统语言）与**定时刷新**（关闭 / 5 分钟 / 15 分钟 / **30 分钟（默认）** / 1 小时 / 6 小时 / 24 小时；定时自动扫描本地日志并同步远端主机）；还可自定义**本机标签**（设备选择器与请求日志里默认「本机」的显示名称，留空恢复默认，仅保存于本机偏好文件）、**默认时间范围与趋势粒度**（打开用量页时的初始范围/粒度，如「当日 + 小时」「近 7 天 + 月」等，未设置时为近 7 天 + 日）、**归档保留天数**（默认永久保留，可选永久保留或 30 / 92 / 180 / 365 天，用于控制源日志删除后的归档留存时长，并随 `--archive-retention-days` 下发给 SSH 远端采集器），以及**月度预算（USD，可选）**，用于预算卡的燃烧率与月末预测
- **模型定价**：为任意模型 ID 或前缀配置自定义单价（输入 / 输出 / 缓存读 / 缓存写，USD/1M Token）或别名映射（`mapTo`），保存后即时重算所有成本与预算卡，无需重扫日志；未定价模型会在设置页直接列出供一键配置
- **Agent 开关**：关闭的 Agent 不展示、不拉取
- **远端主机（SSH）**：增删改与测试连接

## 远端统计（SSH）

可以把其他机器上的用量一起统计进来。两种配置方式：

1. **可视化配置（推荐）**：用量页右上角「配置」入口，或 **Paseo 设置 → 插件 → Agent Usage**，在其中增删改 SSH 主机、测试连接；保存后新主机/变更主机会自动拉取
2. 手动编辑插件数据目录的 `hosts.json`（`~/.paseo/plugin-data/agent-usage-plugin/hosts.json`）：

```json
[
  { "name": "dev1", "target": "dev1" },
  { "name": "srv2", "target": "user@example.com", "passwordCommand": "security find-generic-password -s agent-usage-ssh-srv2 -w" }
]
```

- `target`：`~/.ssh/config` 别名或 `user@host`；认证默认走 SSH 密钥，也支持账号密码：`password` 字段（明文，注意文件权限）或更安全的 `passwordCommand`（从钥匙串/密码管理器取密码）
- 可选字段：`port`、`identityFile`、`nodePath`（远端 node 路径）、`cacheDir`（远端增量缓存目录）、`timeoutMs`、`enabled`
- 远端要求：无需安装任何额外软件，插件自动探测 JS 运行时（PATH / nvm / volta / fnm / asdf / homebrew 等常见位置，并尝试加载 `~/.nvm/nvm.sh`）；探测不到时才需要填 `nodePath`。SQLite 源需 Node ≥ 22.5，否则自动跳过；首次拉取为全量，之后增量
- 安全：插件不读取/解密任何远端凭据；远端只读日志，仅写一个小增量缓存（`~/.cache/agent-usage-plugin`）
- 界面：顶部「设备」选择器可切换聚合 / 单机视图（选择器下方会显示各机器的同步状态）；单 Agent 请求日志带设备来源标签

## 数据与权限

- 读取：本机（及各远端主机）的本地会话日志
- 查询结果仅缓存在内存中，不新增权限或网络访问目标；本地状态、配置、提交清单/未决记录与一次性备份都留在既有插件数据目录内
- 写入：daemon 所在机器的插件数据目录（扫描状态、主机/偏好/Agent 配置、批次清单与备份）；远端仅写授权增量缓存目录
- 网络：插件自身的网络访问只有版本更新检查（每小时最多一次，仅读取公开的 registry 记录与对应提交的 package.json，来自 raw.githubusercontent.com、api.github.com，不发送任何数据）；SSH 采集通过系统 ssh 命令连接你配置的主机
- 不读取、不保存、不发送任何登录凭据；不发送 prompts、代码或日志内容到任何服务
- 支持 macOS 与 Linux；需要 Paseo 0.23.2 或更高版本

### 存储安全与恢复（阶段 2A）

- **格式与只读**：阶段 2A 保留 v13 JSON（`state.json`），不迁移 SQLite、不新增依赖。打开时先校验版本、v13 结构、路径与提交批次；未知版本、损坏、不可读、含糊/符号链接路径、未决提交或批次不匹配一律锁住写入，不用空状态覆盖原件。仅在确认首次安装（目录正确且无状态、清单、备份或其他历史）时创建空 v13。无已验证快照时返回明确的不可用错误，不显示为零用量；有已验证快照时可按只读保留旧数据。
- **权限与目录**：本机由 `resolvePaseoHome` 解析，默认 `~/.paseo/plugin-data/agent-usage-plugin`（受 `PASEO_HOME` 控制）；远端使用有效 `--cache-dir`，默认 `~/.cache/agent-usage-plugin/state.json`。数据目录 0700，状态/配置/清单/备份文件 0600，临时文件留在同目录。远端日志始终只读，仅授权缓存目录可写；不复制凭据文件或会话日志到备份。
- **单写者与批次**：读取前对实际目录取得排他锁并持有到最后一次写入结束，进程内统一串行提交；不会凭超时抢占存活进程的锁。`state.json` 与 `prefs.json`、`hosts.json`、`agents.json` 的有效版本绑定为同一提交批次：先持久化未决记录，按配置先于状态的顺序替换，复核整批后再发布清单并清除未决；失败立即冻结后续写入，重启先验批次再调度。
- **外层隔离前提**：应用锁只约束遵循新协议的写入者，挡不住旧版服务、旧采集器或开发脚本直接替换文件；接管/恢复/回退全程需要外部对同一物理目录及其别名的持续写保护（如受控运行身份或独立挂载）。同身份无法强制隔离时，新端只读诊断，不接管；插件不修改真实账户权限、ACL、启动项或计划任务。
- **备份与恢复条件**：接管已有 v13 或执行破坏性操作前，在受控目录内一次性复制原件并记录字节数与 SHA-256（不通过加载后再保存来生成备份），验证副本可重开。备份仅覆盖状态字节，不包含凭据、日志或远端原始记录，不是每次检查点的历史，不自动清理，也不授权覆盖更新的已提交数据；没有自动恢复/回滚入口，恢复按受控流程执行。恢复须先隔离并排空所有写入、排除远端未知、核对批次匹配，并在独立隔离目录验证后才可切换；任一端有更新时先保全最新完整状态与配套配置并带回增量，禁止用较旧备份直接覆盖。
- **远端未知**：远端请求超时、断连、回执截断或本机在持久确认前退出，即视为写入状态未知；保留最后有效投影并冻结该目标与批次，不自动重试写入、清理、覆盖或回退。重连第一步只能在原目标上做只读核验（不建目录/锁、不扫描、不保存、不传原件），核对目标代次、操作号、最后持久序号、字节、摘要与版本；只有完全命中备份锚点且无更新提交才走无新增分支，否则按有新增处理。
- **实际数据流**：日志仅在本机或用户配置的 SSH 主机上只读读取，在内存中经适配器聚合，状态只写入本机插件数据目录或远端授权缓存；远端采集器先提交再输出投影，投影存于本地状态的 `hosts`。不向任何服务发送原始日志、提示词或凭据；唯一插件网络访问仍是公开 registry 的版本更新检查，无遥测。

---

# Agent Usage (English)

View local usage statistics for coding agents inside Paseo.

Data sources (read locally on the daemon host; remote machines are collected over SSH, see below):

- Claude Code: `~/.claude/projects` (including subagents)
- Codex: `~/.codex/sessions` and `~/.codex/archived_sessions`
- OpenCode: `~/.local/share/opencode/opencode.db` (read-only via node:sqlite; detects the 1.x `session`/`message` and 2.x `session_v2`/`session_message` layouts, deduplicating by message id during a migration; reasoning tokens count as output, matching the billing basis)
- Antigravity CLI (agy): reads only generation metadata and step timestamps from `~/.gemini/antigravity-cli/conversations/*.db` and workspace paths from the conversation index using node:sqlite on Node 22.5+. Usage reflects the calls retained in readable databases. Output includes thinking tokens. Billing amounts are unavailable.
- Pi: `~/.pi/agent/sessions` (including forks and sub-session directories; messages are deduplicated across files, so copied fork segments are not counted twice)
- Codebuddy Code: `~/.codebuddy/projects` (including `subagents/`; reads each row's `providerData.usage` — `inputTokens` includes the cache-read portion, split out as cacheRead to avoid double counting and capped at the reported input; reasoning tokens are tracked separately; logs carry no cost or cache-write field, so cost and cacheWrite are recorded as 0. Parent and subagent message ids are assumed not to overlap — checked against real logs and none do; a cross-file ledger is left for a follow-up)

Interface: the "Usage" row at the bottom of the sidebar shows today's tokens; clicking it opens a full-screen dashboard. The dashboard has six preset pages (Overview, Composition, Efficiency, Rhythm, Sessions, Compare) and supports custom pages (create blank or duplicate the current page, rename, reorder, hide, delete; custom pages live in the aggregate view, while the agent view reuses the preset pages). Every chart is a card that can move up/down, switch full/half width, hide or be removed; layouts are saved per page in local preferences.

- The dashboard header shows a dismissible open-source co-creation banner with direct GitHub issue and pull-request links; dismissal is persisted and hides the banner permanently, while Settings keeps the issue-template entries for bugs, feature requests, and new agents
- A pill filter bar holds the device selector (aggregate / local / each remote), agent selector (overview + Claude Code / Codex / OpenCode / Pi / Antigravity (agy) / Codebuddy Code), range and granularity, with Settings and Refresh beside them; the next row is a segmented pill of page tabs plus the page actions, and the page hint sits on its own line
- Filter menus open below their buttons and shift left near the right edge without dimming the chart; pick an option, click outside or press Escape to dismiss
- The dashboard fits one or two cards per row, and the usage-pulse tiles flow five, four, two or one per row by container width. Zoom and rotation change the layout without saving it or fetching more data. Use Tab to move focus, Enter or Space to activate tabs, metrics, help and paging, and Escape to dismiss help. On the usage screen R refreshes, D opens the date range, E toggles layout editing, and 1-6 switch pages (rebindable in Paseo Settings -> Shortcuts).
- Overview: usage pulse, token-type stack / requests / cost / 7-day forecast trend, period comparison, outlier days, agent share, host comparison
- Composition: token mix, model/project ranking with concentration, agent × model and project × agent heatmaps, share map
- Efficiency: cache hit and cache read/write, tokens per request, input/output structure, model efficiency map, cost trend/efficiency, cumulative usage
- Rhythm: year calendar, weekday × hour punchcard, 24-hour profile, weekday profile, activity streak, hour × agent heatmap
- Sessions: duration/token scatter, distribution histograms, top sessions, swimlane, request-size histogram, recent pace, paginated session list and request log
- Compare: agent radar, monthly budget burn with month-end projection, data coverage and host sync state
- Chart interaction: tap a chart for that period's detail; the circled question mark next to each card title shows its description on hover or tap; lists show top 5/6 with expand; cost and budget cards use raw log-reported costs first and estimate unbilled models and unreported calls with a built-in API rate table plus cache savings (`:free` / `-free` models resolve to $0 before prefix lookup, unknown newer versions stay unpriced, and legacy sessions missing per-model breakdown are shown as Unpriced in the UI until rescanned; custom rates can be set in Settings); a custom range opens in a popover under the filter bar with presets (last 7/14/30/90 days, this month, last month) and a month calendar with range selection
- Sessions are grouped by session ID; one agent shows the latest 200 sessions, the request log keeps about 400 calls per agent and reports up to 120; both paginate 20 rows

Refresh: the first scan reads the full history (about 30 seconds locally, with progress shown on the page), after which files refresh incrementally (about 1-2 seconds). Each refresh updates present agy conversation databases individually while preserving archived history for deleted conversations; a single active log file shrinking rescans only that file without dropping archived history. A debounced incremental refresh triggers automatically when an agent turn ends. The cache stays compatible with v13 state without discarding existing archives. The session index keeps at most the 8,000 most recent sessions (older ones are evicted by last activity time).

Dashboard queries: when you switch pages or change filters, the dashboard combines the visible cards’ data needs into one query and reuses fresh results for matching filters. Opening a page for the first time may require a new query. Pages that do not depend on the time series ignore trend granularity, so switching granularity issues no new query; pages that do resume using the selected granularity. Queries poll every 30 seconds, shortening to 2.5 seconds while scanning, including single-agent views. If preferences have not loaded yet, the sidebar may fetch today’s total once on its own. On its own, the sidebar requests only today’s total. It can reuse the dashboard’s total when viewing all devices and agents with Today as the range and Day as the granularity for series-dependent pages (or the equivalent Day default otherwise). For very long ranges, the server truncates the trend series (most recent 2400 hours; earliest 400 days / 480 weeks / 480 months) while totals still cover the full range; the UI notes the actual covered range only when it is truncated.

Settings (the "Settings" entry at the top right of the usage page, or Paseo Settings → Plugins):

- **General**: interface language (follow system / Chinese / English, auto-detected) and **auto refresh** (off / 5 min / 15 min / **30 min (default)** / 1 hour / 6 hours / 24 hours; periodically scans local logs and syncs remote hosts); you can also set a custom **local device label** (the display name used instead of the default "本机 / Local" in the device selector and request log; leave empty to restore the default, stored only in the local preference file), a **default range and trend granularity** (the initial range/granularity when the usage page opens, such as "today + hour" or "last 7 days + month"; unset means last 7 days + day), **archive retention** (default Unlimited; options Unlimited or 30 / 92 / 180 / 365 days for keeping archived stats after source logs are deleted, forwarded to SSH remote collectors via `--archive-retention-days`), and an optional **monthly budget (USD)** driving the budget card burn rate and month-end projection
- **Model pricing**: configure custom per-model USD/1M token rates (`input`, `output`, `cacheRead`, `cacheWrite`) or alias mappings (`mapTo`) with live preview; changes take effect immediately across all cost and budget cards without rescanning logs, and recent unpriced models are surfaced for one-tap configuration
- **Agent toggles**: disabled agents are neither shown nor fetched
- **Remote hosts (SSH)**: add, edit, delete, and test connections

## Remote statistics (SSH)

Usage from other machines can be counted in as well. Two ways to configure it:

1. **Visual configuration (recommended)**: the "Settings" entry at the top right of the usage page, or **Paseo Settings → Plugins → Agent Usage**, to add, edit, delete SSH hosts and test connections; new or changed hosts are fetched automatically after saving
2. Edit `hosts.json` in the plugin data directory manually (`~/.paseo/plugin-data/agent-usage-plugin/hosts.json`):

```json
[
  { "name": "dev1", "target": "dev1" },
  { "name": "srv2", "target": "user@example.com", "passwordCommand": "security find-generic-password -s agent-usage-ssh-srv2 -w" }
]
```

- `target`: an alias from `~/.ssh/config` or `user@host`; authentication uses SSH keys by default, and account passwords are also supported via the `password` field (plaintext, mind file permissions) or the safer `passwordCommand` (fetches the password from the keychain or a password manager)
- Optional fields: `port`, `identityFile`, `nodePath` (remote node path), `cacheDir` (remote incremental cache directory), `timeoutMs`, `enabled`
- Remote requirements: no extra software to install; the plugin auto-detects a JS runtime (common locations under PATH / nvm / volta / fnm / asdf / homebrew, and tries to load `~/.nvm/nvm.sh`); fill `nodePath` only when detection fails. The SQLite source needs Node >= 22.5, otherwise it is skipped; the first fetch is full, later ones incremental
- Security: the plugin never reads or decrypts any remote credentials; remote logs are read-only and only a small incremental cache is written (`~/.cache/agent-usage-plugin`)
- Interface: the "Device" selector at the top switches between aggregate and single-machine views (sync status per machine appears below the selector); request log rows for a single agent carry a device source label

## Data and permissions

- Reads: local session logs on this machine (and on each remote host)
- Query results are cached only in memory, with no additional permissions or network destinations; local state, config, commit manifest/pending records and one-time backups stay inside the existing plugin data directory
- Writes: the plugin data directory on the daemon host (scan state, host/preference/agent config, batch manifests and backups); on remotes only the authorized incremental cache directory
- Network: the plugin's own network access is only the update check (at most once an hour, reading only the public registry record and the pinned package.json from raw.githubusercontent.com and api.github.com, sending no data); SSH collection connects to your configured hosts through the system ssh command
- No login credentials are read, stored, or sent; no prompts, code, or log content is sent to any service
- Supports macOS and Linux; requires Paseo 0.23.2 or later

### Storage safety and recovery (stage 2A)

- **Format and read-only behavior**: stage 2A keeps the v13 JSON format (`state.json`) with no SQLite migration and no new dependencies. Opening validates version, v13 structure, path and commit batch; unknown versions, corruption, unreadable files, ambiguous or symlinked paths, unresolved pending commits and batch mismatches block all writes and never overwrite the original with an empty state. An empty v13 is created only for a confirmed first install (correct directory with no state, manifest, backup or other history). Without a verified snapshot the storage layer returns an explicit unavailable error instead of zero usage; with a verified snapshot a store may remain read-only.
- **Permissions and directories**: locally the directory is resolved by `resolvePaseoHome`, defaulting to `~/.paseo/plugin-data/agent-usage-plugin` (controlled by `PASEO_HOME`); remotes use the effective `--cache-dir`, defaulting to `~/.cache/agent-usage-plugin/state.json`. Data directories are 0700 and state/config/manifest/backup files are 0600; temporary files stay in the same directory. Remote logs remain read-only and only the authorized cache directory is writable; login secrets and session logs are never copied into backups.
- **Single writer and batches**: an exclusive lock is taken on the real directory before reading and held until the last write finishes; in-process commits are serialized and a live process lock is never stolen by timeout. The effective versions of `state.json`, `prefs.json`, `hosts.json` and `agents.json` are bound into one commit batch: persist a pending record, replace config before state, verify the whole batch, then publish the manifest and clear pending. Failure freezes further writes, and restart validates the batch before scheduling.
- **Outer isolation prerequisite**: application locks coordinate only writers that follow the new protocol; old services, old collectors and development scripts can still replace files. Adoption, recovery and rollback require sustained external write protection on the same physical directory and its aliases (for example a controlled runtime account or a separate mount) throughout. When the same account cannot be isolated, the new side is read-only diagnostic only and does not take over; the plugin does not change real account permissions, ACLs, startup items or schedules.
- **Backup and restore conditions**: before adopting an existing v13 or performing a destructive operation, copy the original once into a controlled directory and record byte count and SHA-256 (never through load-then-save), then verify the copy reopens. Backups cover state bytes only, not credentials, logs or remote raw records; they are not a history of every checkpoint, are not cleaned automatically, do not authorize overwriting newer committed data, and have no automatic restore or rollback entry (restore follows a controlled procedure). Restore requires isolating and draining all writers, excluding unknown remote writes, confirming a matching batch and verifying in a separate isolated directory before switching. If any end has newer commits, preserve the latest complete state and matching config and carry the new records forward; an older backup must not overwrite them.
- **Remote unknown state**: a timeout, disconnect, truncated receipt or local exit before durable confirmation makes the remote write state unknown. Keep the last valid projection and freeze that target and batch: no automatic retry writes, cleanup, overwrite or rollback. Reconnect first runs a read-only verification on the original target (no directory/lock creation, no scan, no save, no source file transfer), checking target generation, operation id, last durable sequence, byte count, digest and version. Only an exact backup-anchor match with no newer committed sequence permits the no-new-write branch; anything else is treated as having new writes.
- **Actual data flow**: logs are read read-only on the local machine or on user-configured SSH hosts, aggregated in memory by the adapters, and persisted only to the local plugin data directory or the authorized remote cache. The remote collector commits before printing its projection, and the projection is stored under local `hosts`. No raw logs, prompts or credentials are sent to any service; the only plugin network access remains the public registry update check, with no telemetry.
