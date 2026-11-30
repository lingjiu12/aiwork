# AIWork 架构设计方案与演进路线图

> 目标：在原生 Windows 环境下，打造一套轻量、安全、本地优先的个人多 Agent 编程中控台，统一调度 **Codex CLI**、**Antigravity (`agy`)** 与 **DeepSeek Harness (`dsh`)** 协同完成需求拆解、编码实现、自动化验证与交叉审查，并让三方在可控护栏下高效协作。

---

## 1. 核心架构决策与设计原则

### 1.1 为什么采用「下行结构化流 + 横向共享 MCP 总线」
1. **下行控制（中控 → Agent）走结构化流（NDJSON / Stream-JSON）**
   - 彻底避开 Windows ConPTY 抓屏乱码、`tmux` 与 WSL2 依赖；
   - 统一提取会话 ID、工具调用流、助手输出与 Token 用量事件，用于实时日志面板与消耗账单。
2. **横向通信（Agent ↔ Agent）统一收敛到本地 Streamable HTTP MCP 总线**
   - 所有 Agent 共用同一个本地 `/mcp` 端点和 SQLite WAL 状态库，避免多进程各自启动 stdio SQLite 服务时互相锁库；
   - Codex 原生直连 `/mcp`（携带 `AIWORK_BUS_TOKEN`）；Antigravity 与 DeepSeek Harness 分别通过 `.agents/mcp_config.json` 与临时 `--patch` 挂载 `scripts/aiwork-mcp-stdio.mjs` 桥接至本地 `/mcp`，并保留零依赖 `scripts/aiwork-bus.mjs` 作为兜底。
3. **推拉结合（Push + Pull）解决 MCP 被动性**
   - **Pull**：Agent 通过 MCP 工具主动查询上下文、读取未读收件箱、提交黑板产物、申请文件软锁；
   - **Push**：后端调度器监听 `send_message` 事件，在通过熔断与状态重检后自动唤醒目标 Agent（若目标正在运行则排队待本轮结束后重检唤醒）。

### 1.2 安全边界与防翻车护栏
1. **本机同源与按次令牌隔离**
   - HTTP/WS 接口仅监听 `127.0.0.1`，并校验本机回环 `Host`、非 `cross-site` 与同源 `Origin`；
   - 每次 Agent 运行签发独立随机 `AIWORK_BUS_TOKEN`，仅授予 `(taskId, agentId)` 作用域权限，运行结束立即吊销。
2. **双熔断与人工审批（On-the-Loop）**
   - `maxHops`（默认 6 轮）限制 Agent 间自动接力次数，`maxConsecutiveFailures`（默认 3 次）防止连续报错空转；
   - 触发熔断或 Agent 调用 `request_human_approval` 时，任务进入 `waiting_approval` / `halted`，所有手动派发与排队唤醒均被拦停，直至开发者在中控台明确批准或拒绝。
3. **物理工作树隔离与合并保护**
   - 每个任务独占 `.worktrees/<task-id>` 目录与 `aiwork/<task-id>` 分支，单仓库串行锁避免 Windows `.git/index.lock` 冲突；
   - 工作树或原仓库路径缺失时直接阻断派发，绝不回退主仓库；
   - 合并前把未提交改动纳入 `git merge-tree` 快照预检，真正合并若冲突自动干净中止并保留任务工作树。
4. **上下文瘦身与目录级会话续接**
   - 跨 Agent 通信只传精简指令与黑板 `artifact_id`，不互相塞全量日志；
   - 会话续接（`session_id` / `conversation_id`）按 `working_dir` 严格隔离，防止工作树重建或切换目录后触发 CLI 会话目录不匹配错误。

---

## 2. 三大 Agent 角色定位与协作模式

### 2.1 推荐角色分工
| Agent | 推荐定位 | 擅长环节 |
| :--- | :--- | :--- |
| **Antigravity (`agy`)** | 架构师 / 任务拆解 / 最终 Code Review | 需求澄清、写 `spec`/`contract` 黑板契约、全局代码审查与收口 |
| **Codex CLI (`codex`)** | 主力工程师 | 按契约精准改代码、补全单元测试与回归用例、跑构建验证 |
| **DeepSeek Harness (`dsh`)** | 并行开发 / 轻量巡检 / 交叉审查 | 高性价比并行模块实现、独立视角的 Bug 排查与快速文档/脚本维护 |

> 角色分工与模型并非写死：既可在顶部全局切换，也可在单个任务的「角色模型覆盖」面板临时调整，按任务复杂度动态匹配强模型或高性价比模型。

### 2.2 内置 3 种协作模式
1. **单兵直派（`direct`）**：指定单个 Agent 在独立 Worktree 中修 Bug 或做独立功能，完成后在中控台审 Diff 一键合并。
2. **流水线接力（`plan_code_review`）**：设计写契约 → 编码跑测试 → 第三方交叉 Review，最终推向 `ready_for_merge` 等人类合并。
3. **并行分治（`parallel_split`）**：将无重叠模块拆给多个 Agent 协同推进，借助共享黑板对齐接口并用 `reserve_paths` 文件软锁避免覆盖彼此修改。

---

## 3. 分阶段实施进度与后续演进路线

### 阶段零：核心底座 MVP — 已完成
- [x] Node.js 24 (`node:sqlite` WAL) + Fastify + WebSocket + React 19 / Vite / Tailwind v4 架构搭建
- [x] 共享 Streamable HTTP MCP 总线（7 个工具）与 `scripts/aiwork-bus.mjs` 命令行兜底
- [x] 打通 Codex CLI、Antigravity (`agy`，含自动代理探测) 与 DeepSeek Harness (`dsh`，含 headless 凭据补丁) 三大适配器
- [x] Windows 原生 Git Worktree 隔离、单仓库串行锁、Diff 查看与一键合并
- [x] 推拉自动唤醒、双熔断器与人工审批横幅

### 阶段一：日常工程化体验、可观测性与稳定性加固 — 已完成
- [x] **启动与运维体验**：一键 `启动AIWork.cmd` / `更新并重启AIWork.cmd` / `停止AIWork.cmd` 后台启动器与网页端「退出服务」优雅停机
- [x] **模型与额度可视**：顶部三大 Agent 实时健康状态、限额/余额探测与全局模型切换
- [x] **实时消耗账单页**：独立 `#billing` 页面，实时记录 Token、缓存命中率、耗时与估算费用，全量 SQL 聚合 + 100 条/页服务端分页 + CSV 导出
- [x] **多项目管理与任务级模型覆盖**：项目仓库收藏（含实时分支/脏状态、自定义 `verifyCommand` 注入）与单任务角色模型覆盖
- [x] **核心稳定性与安全加固**（13 项自动化回归测试全通过）：
  - 工作树与项目目录强校验（缺失阻断不回退）
  - 审批态与停用 Agent 全入口校验（排队唤醒重检）
  - 并发派发同步占位 + 启动失败统一收尾 + 任务级操作互斥
  - 含未提交改动的 `merge-tree` 预检 + 合并冲突干净回滚
  - 任务切换 AbortController 防迟到响应覆盖 + 前端互斥错误提示
  - 消息最新一页倒序加载与向上分页 + Windows 含空格 `.cmd` 路径 `cross-spawn` 封装
  - 本机同源校验 + 按次签发 `AIWORK_BUS_TOKEN` + `agy` / `dsh` 统一 stdio MCP 桥接
  - 三家统一同目录会话续接（含 `codex exec resume`）、续接增量 Prompt 与 `dsh` 结构化日志流细化分类

### 阶段二：更强并行协作与自动化验收 — 已完成
- [x] **结构化权限/审批卡片 + 桌面通知**：扩展 `request_human_approval` 与双熔断器携带审批类别、待执行命令、涉及路径与快捷选项；中控台以结构化卡片呈现（默认放行给发起方 Agent），支持顶栏待审批计数跳转与浏览器桌面通知提醒
- [x] **一键验收门禁（Verify Runner）**：在 Diff 页签新增验收门禁栏与 `POST /api/tasks/:id/verify`（任务级互斥 + 工作树校验 + 超时强杀进程树），结果持久化并自动写入共享黑板 `test_report` 产物，合并前联动提示验收状态
- [x] **按 Agent 独立子 Worktree（赛马 / 真并行）+ AI 对比评审**：新增任务级 `isolationMode: 'per_agent'`（`.worktrees/<taskId>/<agentId>` 与 `aiwork/<taskId>/<agentId>`），支持独立 Diff 切换、按分支验收、分步合并/一键丢弃其余分支，以及 `POST /api/tasks/:id/compare` 新开干净只读评审会话让裁判 Agent 输出对比报告
- [x] **运行日志分页与检索**：将 `run_logs` 升级为按 `runId` 懒加载（`GET /api/runs/:id/logs`），支持倒序游标向上翻页、按流类型过滤、转义关键词检索高亮与滚底开关

### 阶段三：复用沉淀与生态扩展 — 远期规划
- [ ] **可复用任务模板与角色提示词**：允许保存常用的协作模板、审查清单与项目级提示词约束
- [ ] **预算阈值软告警**：在账单页支持设置每日/单任务费用或 Token 警戒线，超额自动暂停待确认
- [ ] **可插拔第 4 / 第 5 个 Agent**：抽离通用适配器注册机制，便于接入 Claude Code、本地 Ollama 或自定义 OpenAI-compatible Agent
