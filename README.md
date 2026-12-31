# paseo-agent-usage

Paseo plugin: token usage statistics for coding agents, computed from their local session logs, with optional SSH collection from remote machines.

- Sidebar footer row still shows today's token total and opens the dashboard
- The dashboard header shows a dismissible open-source co-creation banner with direct GitHub issue and pull-request links; dismissing it hides the banner permanently, while Settings keeps both links
- Dashboard with six preset pages: Overview, Composition, Efficiency, Rhythm, Sessions, Compare
- On desktop, Device, Agent, Range and Granularity open below their toolbar buttons without dimming the charts. Choose an option, click outside or press Esc to close. Compact layouts keep the centered picker.
- Every chart is a card: move up/down, switch full/half width, hide or remove; the layout is saved per page
- Card titles carry a circled question mark: hover or tap it for the chart description; the custom-range calendar stays collapsed behind "Edit dates"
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

## Development

- `npm run check` (typecheck + layout/report assertions)
- `npm run build:collector` regenerates `server/remote/collector.bundle.js` and `server/remote/collector.script.ts` from the sources in `server/`.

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
- 每张图表都是卡片：可上移/下移、切换整行/半宽、隐藏或移除；布局按页面保存
- 卡片标题右侧有圆圈问号：悬浮或点按查看图表说明；自定义范围的日期选择器默认收起，点“编辑日期”展开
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

## 开发

- `npm run check`（typecheck + 布局/报告断言）
- `npm run build:collector`：由 `server/` 源码重新生成 `server/remote/collector.bundle.js` 与 `server/remote/collector.script.ts`

## 目录结构

- `index.client.tsx` / `index.server.ts`：插件入口
- `client/`：侧边栏行、仪表盘壳与页面、账本式图表、设置
- `server/scan/`：本机日志适配器（Claude Code、Codex、OpenCode、Pi、Antigravity CLI、Codebuddy Code）
- `server/remote/`：SSH 采集与打包好的远端 collector
- `server/report.ts`：用量聚合、周期/日历/会话/矩阵派生
- `server/service.ts`：扫描服务、缓存与 RPC 处理器
