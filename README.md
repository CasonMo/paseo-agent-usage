# paseo-agent-usage

Paseo plugin: token usage statistics for coding agents, computed from their local session logs, with optional SSH collection from remote machines.

- Sidebar footer row still shows today's token total and opens the dashboard
- The dashboard header shows a dismissible open-source co-creation banner with direct GitHub issue and pull-request links; dismissing it hides the banner permanently, while Settings keeps both links
- Dashboard with six preset pages: Overview, Composition, Efficiency, Rhythm, Sessions, Compare
- The dashboard follows the available width: the usage-pulse tiles flow five, four, two or one per row by container width, and half-width cards share a row from 768. The filter bar is a row of pill selectors (device, agent, range, granularity) beside Settings and Refresh; page tabs form a segmented pill with the page actions on the same row. Filter menus open below their buttons and shift left near the right edge without dimming the chart; click outside or press Escape to dismiss. Tab to page tabs, metrics, chart help or pagination; Enter or Space activates, and Escape closes help. Inside the usage screen, R refreshes, D opens the date range, E toggles layout editing, and 1-6 switch pages (rebindable in Paseo Settings -> Shortcuts).
- Every chart is a card: move up/down, switch full/half width, hide or remove; the layout is saved per page
- On-demand loading: when you change filters, the dashboard combines the data needed by the current page’s visible cards into one query. Matching queries reuse fresh results in memory; opening a page for the first time may require a new query. Pages whose cards do not depend on the time series ignore trend granularity, so switching granularity issues no new query; series-dependent pages send and honor the selected granularity. Queries poll every 30 seconds, or every 2.5 seconds while scanning (single-agent views included). If preferences have not loaded yet, the sidebar may fetch today’s total once on its own. For very long ranges the server truncates the trend series (most recent 2400 hours; earliest 400 days / 480 weeks / 480 months) while totals still cover the full range; the UI notes the actual covered range only when it is truncated. No extra permissions or disk storage are needed
- Card titles carry a circled question mark: hover or tap it for the chart description; a custom range opens in a popover under the filter bar with presets (last 7/14/30/90 days, this month, last month) and a month calendar with range selection
- Custom pages: create a blank page or duplicate the current one, rename, reorder, hide or delete; a searchable chart catalog and page manager are built in (custom pages live in the aggregate view; the agent view reuses the preset pages)
- Overview: usage pulse, token-type stack / requests / cost / forecast trend, period comparison, outlier days, agent share, host comparison
- Composition: token mix, model/project ranking with concentration, agent × model and project × agent heatmaps, share map
- Efficiency: cache hit and cache read/write, tokens per request, input/output structure, model efficiency map, cost trend/efficiency, cumulative usage
- Rhythm: year calendar, weekday × hour punchcard, 24-hour profile, weekday profile, activity streak, hour × agent heatmap
- Sessions: duration/token scatter, distribution histograms, top sessions, swimlane, request-size histogram, recent pace, paginated session list and request log
- Compare: agent radar, monthly budget burn with month-end projection, data coverage and host sync state
- Antigravity CLI (agy) counts recorded model calls from its local conversation databases. Select **Antigravity (agy)** for request and Token history. This source requires Node 22.5+ and does not supply billing amounts.
- Codebuddy Code counts each request from its local session logs under `~/.codebuddy/projects` (including `subagents/`). Cache-read tokens are split out of the input so they are not double counted; the logs carry no cost field, so cost is shown as 0.
- Cost estimation & custom pricing: raw log-reported costs remain authoritative; agents whose logs omit billing amounts (Claude Code, Codex, Antigravity, Codebuddy) or unbilled calls in mixed buckets/sessions receive API-equivalent cost estimates and prompt-cache savings from a built-in rate table (`:free` / `-free` suffixes resolve to $0 before prefix lookup, and unknown newer versions stay unpriced), with explicit unpriced-model attribution (and legacy sessions without per-model metadata marked unpriced until rescanned) plus custom per-model price overrides or aliases in Settings → Model pricing; the optional monthly budget is set in Settings → General
- Purge-proof archive retention: scanned history from deleted or auto-purged session logs (such as Claude Code's 30-day cleanup or removed Antigravity conversation DBs) survives subsequent rescans and unrelated active-file shrinks, up to a configurable retention window (default Unlimited, or 30 / 92 / 180 / 365 days) in Settings → General, forwarded to SSH remote collectors as well
- OpenCode: supports both 1.x (`session`/`message`) and 2.x (`session_v2`/`session_message`) SQLite stores, detects the layout automatically and deduplicates migrated messages by id
- Device selector (aggregate / local / each remote), agent selector (overview + Claude Code / Codex / OpenCode / Pi / Antigravity (agy) / Codebuddy Code), ranges (last 24 hours / today / 7 days / 30 days / 12 weeks / 12 months / custom), and an independent trend granularity (hour / day / week / month)
- Sessions are grouped by session ID; one agent shows the latest 200 sessions, the request log keeps about 400 calls per agent and reports up to 120; both paginate 20 rows
- SSH: collect usage from other machines using the system ssh command; hosts are managed in the usage screen or Paseo Settings
- Settings: English / Chinese UI, auto-refresh interval, local device label, default range and granularity, optional monthly budget in USD
- Update check: a banner appears when the registry listing has a newer version (reads only public registry data; no user data is sent)

## Storage safety and recovery (stage 2A)

- v13 JSON stays the on-disk format; stage 2A does not migrate to SQLite or add dependencies. State and the effective config files (`prefs.json`, `hosts.json`, `agents.json`) are bound into one commit batch with a manifest and pending record.
- Unsafe opens block writes: unknown version, corrupt JSON, invalid v13 structure, unreadable file, ambiguous/symlinked path, unresolved pending commit or batch mismatch never overwrite the file with an empty state. Only a confirmed fresh install (correct directory with no state, manifest, backup or other history) creates an empty v13. Without a verified snapshot the storage layer returns an unavailable error, not zero usage; with a verified snapshot a store can stay read-only.
- One writer per directory: an exclusive lock is taken before reading and held through the last write; in-process commits are queued. A live lock is never stolen by timeout. Writes prepare and persist a pending record, replace config before state, verify the whole batch, publish the manifest and only then clear pending; a failed commit freezes further writes.
- An existing legacy v13 store is adopted for writing once the single-writer lock is held (the local plugin and the remote collector do this); a caller that needs host-level isolation can pass an externally issued write fence instead, and a missing or stale fence keeps the store read-only diagnostics. The plugin does not change real account permissions, ACLs, startup items or schedules.
- Before adopting an existing v13 state, the store creates a one-time backup (directory 0700, files 0600, with byte count and SHA-256) inside the controlled plugin data directory and verifies a copy. Backups cover the state bytes only, not credentials, prompts, session logs or remote raw logs; they are not a copy of every checkpoint, are not cleaned automatically, do not authorize overwriting newer committed data, and are restored only through a controlled procedure (no automatic restore or rollback).
- Restore requires all local and remote writers isolated, no unknown remote write state, a matching batch and verification in a separate isolated directory before switching. If any end has newer commits, preserve the latest complete state and matching config first; do not cover it with an older backup.
- Remote write state is unknown after a timeout, disconnect, truncated receipt or exit before durable confirmation. The last valid projection is preserved and the target/batch is frozen; reconnect first runs a read-only verification on the original target (no directory, lock, scan or save; no source file transfer). Only an exact anchor match with no newer committed sequence permits the no-new-write branch; anything else is treated as having new writes.
- Local data stays in `~/.paseo/plugin-data/agent-usage-plugin` (or under `PASEO_HOME`); remote collectors use `--cache-dir` (default `~/.cache/agent-usage-plugin/state.json`). Directories are 0700 and files 0600; remote logs stay read-only and only the authorized cache directory is writable. Logs are read only on the local machine or over user-configured SSH, aggregated in memory, and persisted only to those directories; no raw logs, prompts or credentials are sent to any service, and the only plugin network destination is the public registry update check.

## Development

- `npm run check` (typecheck + layout/report/query assertions; `npm run check:query` runs the query checks alone)
- `npm run build:collector` regenerates `server/remote/collector.bundle.js` and `server/remote/collector.script.ts` from the sources in `server/`.
- Sensitive tests and benchmarks use their npm entries, not direct `tsx` invocation. The Darwin-only launcher uses a fixed system sandbox policy and a private copy of the selected test; sandbox failure is nonzero with no fallback. These instructions do not authorize execution, and the isolation changes require separate verification.
- The isolation wrapper selects Node only from `/opt/homebrew/bin/node` or `/usr/local/bin/node`, in that order. If neither is available it fails; NVM paths are not supported by this wrapper.
- Isolation self-check entry: `/usr/bin/env -i TZ=Asia/Shanghai /bin/sh scripts/test-isolation-start.sh --self-check`. It inspects network policy only; it does not validate 2A or authorize resumed execution.
- The benchmark entries are `npm run bench:baseline`, `npm run bench:query`, and `npm run bench:storage -- [--smoke] [--order AB|BA]`. Storage uses the fixed clock (`2026-12-29T12:00:00+08:00`), 3 warmups and 20 samples with linear interpolation by default; `--smoke` reduces sampling. `--out`, `--candidate`, `--p1` and `--reference` are not accepted.
- `npm run check:storage-fence` exits nonzero while no trusted P1 reference channel is available. F1 and F2 have not been verified and must not be reported as passed.

## Structure

- `index.client.tsx` / `index.server.ts`: plugin entries
- `client/`: sidebar row, dashboard shell and pages, ledger charts, settings
- `server/scan/`: local log adapters (Claude Code, Codex, OpenCode, Pi, Antigravity CLI, Codebuddy Code)
- `server/remote/`: SSH collection and the bundled remote collector
- `server/report.ts`: usage aggregation, period/calendar/session/matrix derivations
- `server/service.ts`: scanning service, cache and RPC handlers

---

## 中文

Paseo 插件：基于各编码 Agent 本地会话日志统计 token 用量，支持通过 SSH 采集远端机器数据。

- 侧边栏底部行仍显示今日 token 总量，点击打开看板
- 看板顶部展示可关闭的开源共创横幅，可直接前往 GitHub 提 Issue 或提 PR；关闭后永久隐藏，配置页仍保留反馈入口
- 看板包含 6 个预设页：总览、构成、效率、节奏、会话、对比
- 看板按可用宽度排版：「用量脉搏」指标条按容器宽度排成 5 / 4 / 2 / 1 列，半宽卡在宽度达到 768 时可并排。顶部为胶囊筛选条（设备、Agent、范围、粒度）与配置/刷新，页签是胶囊分段控件，页面操作与页签同一行。Tab 移动至页签、指标、说明或分页，Enter 或空格激活，Esc 关闭说明；在用量页按 R 刷新、D 打开日期范围、E 切换布局编辑、1–6 切换页面（可在 Paseo 设置 → 快捷键里改）。
- 每张图表都是卡片：可上移/下移、切换整行/半宽、隐藏或移除；布局按页面保存
- 按需加载：切换筛选条件时，看板将当前页可见卡片所需的数据合并为一次查询。筛选条件和所需数据相同时，可复用内存中仍有效的结果；首次打开某页可能需要取数。不依赖时间序列的页面忽略趋势粒度，切换粒度不会重新取数；依赖时间序列的页面按所选粒度取数。查询每 30 秒轮询一次，扫描进行中缩短为 2.5 秒（单 Agent 视图同样）。偏好尚未加载完成时，侧边栏可能先单独请求一次今日总量。超长区间的序列由服务端截断（小时保留最近 2400 小时，日/周/月保留最早 400 天 / 480 周 / 480 月），总量仍覆盖完整区间；UI 仅在截断时提示实际覆盖区间。不新增权限或磁盘存储
- 卡片标题右侧有圆圈问号：悬浮或点按查看图表说明；自定义范围在下拉面板里选择（紧贴筛选条）：预设（最近 7/14/30/90 天、本月、上月）加月历，可点选区间、悬停预览，Tab 聚焦后 Enter/空格选择、Esc 关闭，「清除」回到默认范围，应用后生效
- 自定义页面：新建空白页或复制当前页，支持改名、排序、隐藏、删除；内置页面管理与可搜索的图表目录（自定义页只在聚合视图生效，Agent 视图复用预设页）
- 总览：用量脉搏、Token 类型堆叠 / 请求 / 成本 / 预测趋势、周期对比、异常日、Agent 份额、主机对比
- 构成：Token 构成、模型/项目排行与集中度、Agent × 模型、项目 × Agent、矩形占比
- 效率：缓存命中率、缓存读写、请求均量、输入输出结构、模型效率象限、成本趋势/效率、累计曲线
- 节奏：年历热力图、星期 × 小时打卡、24 小时画像、星期画像、活跃度与连续天数、时段 × Agent
- 会话：会话散点、时长/Token 分布、Top 会话、会话泳道、请求大小、近期速率、分页会话明细与请求日志
- 对比：Agent 雷达、月度预算燃烧率与月末预测、数据覆盖与主机同步状态
- Antigravity CLI（agy）从本地会话数据库采集模型调用。在 Agent 选择器中选 **Antigravity (agy)** 即可查看请求和 Token 历史。采集需 Node 22.5+，数据源未提供账单金额。
- Codebuddy Code 从本地 `~/.codebuddy/projects`（含 `subagents/`）会话日志按次采集。输入中的缓存读取部分单独拆出，避免重复计数；日志无成本字段，成本显示为 0。
- 成本估算与自定义定价：日志已上报的成本保持原值；未上报账单金额的 Agent（Claude Code、Codex、Antigravity、Codebuddy）及同一时段/会话内未上报的单次调用按内置 API 费率表估算成本与缓存节省（`:free` / `-free` 后缀优先计为 $0，未知新版本保持未定价而非回退旧家族价格），未定价模型与缺少模型明细的旧缓存会话会显式标注而非静默归零，并可在「配置 → 模型定价」自定义单价或别名映射；可选月度预算在「配置 → 通用」中设置
- 防清理归档保留：已扫描的历史会话日志在源端删除或自动清理（如 Claude Code 30 天清理或删除 Antigravity 会话库）后，仍会在后续重扫及单文件缩容中保留，保留天数可在「配置 → 通用」配置（默认永久保留，也可设为 30 / 92 / 180 / 365 天，并同步下发到 SSH 远端采集器）
- OpenCode：同时支持 1.x（`session`/`message`）与 2.x（`session_v2`/`session_message`）数据库，自动识别结构，并按消息 ID 对迁移前后的记录去重
- 设备选择器（聚合 / 本机 / 各远端）、Agent 选择器（总览 + Claude Code / Codex / OpenCode / Pi / Antigravity (agy) / Codebuddy Code）、时间范围（近 24 小时 / 今日 / 近 7 天 / 近 30 天 / 近 12 周 / 近 12 月 / 自定义）、独立的趋势粒度（小时 / 日 / 周 / 月）
- 会话按会话 ID 聚合；单个 Agent 展示最近 200 个会话，请求日志底层每个 Agent 保留约 400 条、报告最多展示 120 条；两者每页 20 条
- SSH：用系统 ssh 命令从其他机器采集用量；主机在用量页或 Paseo 设置中管理
- 设置：中英文界面、自动刷新间隔、本机标签、默认时间范围与粒度、可选月度预算（USD）
- 更新检查：registry 上有新版本时显示横幅（仅读取公开 registry 数据，不发送用户数据）

## 存储安全与恢复（阶段 2A）

- 磁盘格式继续使用 v13 JSON；阶段 2A 不迁移到 SQLite，也不新增依赖。状态与生效配置（`prefs.json`、`hosts.json`、`agents.json`）通过提交清单与未决记录绑定为同一提交批次。
- 不安全打开时一律阻止写入：未知版本、JSON 损坏、v13 结构缺损失效、文件不可读、路径含糊或为符号链接、未决提交未解决、批次不匹配时，都不会用空状态覆盖原文件。仅在确认首次安装（目录正确，且无状态、清单、备份或其他历史）时才创建空 v13。没有已验证快照时存储层返回明确的不可用错误，而不是零用量；有已验证快照时可按只读方式保留旧数据。
- 同一目录单写者：读取前取得排他锁并持有到最后一次写入完成，进程内提交串行排队；不会仅凭超时抢占仍由存活进程持有的锁。写入先持久化未决记录，按配置先于状态的顺序替换，复核整批后发布清单再清除未决标记；提交失败会冻结后续写入。
- 旧版 v13 库在取得独占锁后可直接接管写入（本机插件与远端采集器如此）；需要主机级隔离的调用方也可改用外部签发的写围栏，围栏缺失或失效时退回只读诊断。插件不会改动真实账户权限、ACL、启动项或计划任务。
- 接管已有 v13 状态前，会在受控的插件数据目录内先做一次性备份（目录 0700、文件 0600，记录字节数与 SHA-256）并验证副本。备份只包含状态字节，不包含凭据、提示词、会话日志或远端原始日志；备份不是每次检查点的历史副本，不会自动清理，也不构成覆盖较新已提交数据的授权；恢复只能按受控流程执行，不自动恢复或回滚。
- 恢复条件：本机与所有相关远端写入者均已隔离、远端写入状态不是未知、配置与状态属于同一批次，且先在独立隔离目录验证，才允许切换恢复。任一端存在更新的已提交数据时，必须先保全最新完整状态与配套配置并带回新增量，不能用较旧备份直接覆盖。
- 远端在超时、断连、回执截断或本机持久确认前退出后，写入状态即为未知：保留最后有效投影，冻结该目标与关联批次；重连第一步只能在原目标上做只读核验（不建目录、不建锁、不扫描、不保存、不传输原件）。只有目标代次、恢复点与最后持久序号完全匹配且无更新提交，才允许走无新增分支；否则一律按有新增处理。
- 本机数据位于 `~/.paseo/plugin-data/agent-usage-plugin`（或 `PASEO_HOME` 下），远端采集器使用 `--cache-dir`（默认 `~/.cache/agent-usage-plugin/state.json`）。目录 0700、文件 0600；远端日志保持只读，仅授权缓存目录可写。日志只在本机或用户配置的 SSH 主机上读取，在内存中聚合，仅写入上述目录；不向任何服务发送原始日志、提示词或凭据，插件唯一网络目标是公开 registry 的版本更新检查。

## 开发

- `npm run check`（typecheck + 布局/报告/查询断言；`npm run check:query` 可单独运行查询检查）
- `npm run build:collector`：由 `server/` 源码重新生成 `server/remote/collector.bundle.js` 与 `server/remote/collector.script.ts`
- 涉及数据访问的测试与基准使用对应 npm 入口，不直接运行 `tsx` 文件。启动器仅支持 Darwin，使用固定系统沙箱策略和所选测试的私有副本；沙箱失败时非零退出，不会降级。此处说明不构成执行授权，隔离改动仍需单独验证。
- 隔离包装脚本仅依次选择 `/opt/homebrew/bin/node` 或 `/usr/local/bin/node`；两者均不可用时直接失败，不支持 NVM 路径。
- 隔离自检入口：`/usr/bin/env -i TZ=Asia/Shanghai /bin/sh scripts/test-isolation-start.sh --self-check`。网络部分仅检查策略文本，不代表 2A 已验证或获得恢复执行授权。
- 基准入口为 `npm run bench:baseline`、`npm run bench:query` 和 `npm run bench:storage -- [--smoke] [--order AB|BA]`。存储基准默认固定时钟（`2026-12-29T12:00:00+08:00`）、3 次预热、20 次采样及线性插值；`--smoke` 减少采样。不接受 `--out`、`--candidate`、`--p1` 和 `--reference`。
- 当前缺少可信 P1 参考通道，`npm run check:storage-fence` 会非零退出。F1 和 F2 尚未验证，不得报告为通过。

## 目录结构

- `index.client.tsx` / `index.server.ts`：插件入口
- `client/`：侧边栏行、仪表盘壳与页面、账本式图表、设置
- `server/scan/`：本机日志适配器（Claude Code、Codex、OpenCode、Pi、Antigravity CLI、Codebuddy Code）
- `server/remote/`：SSH 采集与打包好的远端 collector
- `server/report.ts`：用量聚合、周期/日历/会话/矩阵派生
- `server/service.ts`：扫描服务、缓存与 RPC 处理器
