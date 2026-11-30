# AIWork 项目结构与系统说明

> **AIWork** 是一套面向原生 Windows 环境设计的**个人多 Agent 编程工作台（中控台）**，统一调度 **Codex CLI**、**Antigravity (`agy`)** 与 **DeepSeek Harness (`dsh`)** 在隔离的 Git Worktree 中协同改代码，并通过本地共享 **Streamable HTTP MCP 总线**实现跨 Agent 互发消息、交接契约、自动唤醒、防死循环熔断与实时消耗账单追踪。

---

## 1. 核心特性一览

| 能力维度 | 实现方式 | 解决的核心痛点 |
| :--- | :--- | :--- |
| **异构 Agent 统一调度** | 原生结构化流接口（NDJSON / Stream-JSON）+ `cross-spawn` 统一启动封装 | 规避 Windows 终端乱码、假死、WSL2/`tmux` 依赖及含空格 `.cmd` 路径启动失败 |
| **跨 Agent 通信总线与鉴权** | 内嵌 **Streamable HTTP MCP Server**（`/mcp`，7 个工具）+ `aiwork-mcp-stdio.mjs` 桥接 + `aiwork-bus.mjs` CLI 兜底 + 按次签发 `AIWORK_BUS_TOKEN` | 统一三方通信协议，严格隔离每轮运行的任务/身份权限，并配合本机同源校验防跨站调用 |
| **推拉自动唤醒与防翻车护栏** | `send_message` 触发自动唤醒 + `maxHops` 互聊熔断 + `maxConsecutiveFailures` 连续失败熔断 + 任务级并发/操作互斥 + 单次超时强杀进程树 | 防止 Agent 死循环烧额度、并发派发竞态、绕过人工审批与僵尸子进程残留 |
| **Windows 原生 Git Worktree 隔离** | 每任务独立 `.worktrees/<task-id>` 与 `aiwork/<task-id>` 分支 + 单仓库串行锁 + 工作树强校验 + 含未提交改动的 `merge-tree` 预检 + 冲突干净回滚 | 杜绝错误目录执行、消灭 `.git/index.lock` 冲突，合并冲突时保持主工作区干净 |
| **多项目与模型/额度管理** | 项目收藏与实时 Git 状态探测 + 顶部实时模型/限额/余额卡片 + 全局与任务级角色模型覆盖 | 一键跨仓库派发任务，并按角色灵活指定不同模型与验收命令 |
| **实时 Token / 耗时 / 费用账单** | 流式解析各 Agent 用量事件 + 全量 SQL 聚合 + 100 条/页服务端分页明细 + 当前页 CSV 导出 | 实时掌握单次运行、按 Agent、按任务的 Token、缓存命中率、耗时与费用 |
| **零编译本地持久化** | Node.js 24 原生内置 `node:sqlite`（WAL 模式，按工作目录作用域续接会话） | 无需安装 Visual Studio / MSVC / `node-gyp` 即可开箱运行 |
| **一键启停与优雅退出** | `启动AIWork.cmd` / `更新并重启AIWork.cmd` / `停止AIWork.cmd` + 网页端「退出服务」按钮 | 无需手动敲命令即可后台启停、更新构建和清理子进程 |

---

## 2. 总体系统架构

```mermaid
flowchart TB
    Browser["浏览器 Web 中控台 (React 19 + Vite + Tailwind)<br>http://127.0.0.1:4388"] <-->|同源 REST API + WebSocket /ws| Server["中控后端 (Node.js 24 + Fastify + TypeScript)"]

    subgraph State["本地持久化与事件驱动层"]
        SQLite[("SQLite WAL<br>data/aiwork.sqlite")]
        EventBus["WorkbenchEventBus<br>(实时广播 + 唤醒监听)"]
    end

    Server <--> SQLite
    Server <--> EventBus

    subgraph Bus["跨 Agent 通信总线 (Bearer Token 鉴权)"]
        MCP["Streamable HTTP MCP Server<br>http://127.0.0.1:4388/mcp (7 工具)"]
        StdioBridge["Stdio MCP 桥接<br>scripts/aiwork-mcp-stdio.mjs"]
        FallbackCLI["兜底 CLI 脚本<br>scripts/aiwork-bus.mjs"]
    end

    MCP <--> SQLite
    MCP --> Orch
    StdioBridge --> MCP
    FallbackCLI --> Server

    subgraph Orch["调度编排、互斥与护栏引擎 (orchestrator.ts)"]
        Mutex["任务级运行/合并/清理互斥"]
        Wakeup["推拉自动唤醒引擎 (状态重检)"]
        Breaker["双熔断器 (maxHops / failures)"]
        Templates["协作模板 (direct / plan_code_review / parallel_split)"]
    end

    Server --> Orch
    Orch --> Adapters

    subgraph Adapters["异构 Agent 流式适配与探测层"]
        Codex["Codex CLI<br>codex exec --json + 原生 HTTP MCP"]
        Agy["Antigravity (agy)<br>agy -p stream-json + 自动代理 + Stdio MCP 桥接"]
        Dsh["DeepSeek Harness (dsh)<br>dsh --profile headless --patch + CLI 总线"]
        Runtime["额度与模型探测器 (agentRuntime.ts)"]
    end

    Codex <--> MCP
    Agy <--> StdioBridge
    Dsh <--> FallbackCLI

    subgraph GitLayer["Windows 原生 Git Worktree 隔离层 (worktreeManager.ts)"]
        Lock["单仓库串行 Git 锁"]
        WT[".worktrees/task-xxxx<br>分支: aiwork/task-xxxx"]
    end

    Server --> Lock
    Lock --> WT
    Codex --> WT
    Agy --> WT
    Dsh --> WT
```

### 典型三方接力时序（`Plan → Code → Review`）

```mermaid
sequenceDiagram
    participant U as 开发者 (Web 中控台)
    participant O as AIWork 调度器 + MCP 总线
    participant AG as Antigravity (架构/审查)
    participant CX as Codex CLI (编码/测试)
    participant DS as DeepSeek Harness (审查/并行)

    U->>O: 创建任务 (plan_code_review)
    O->>O: 建独立分支 aiwork/task-xxx 与 Worktree，签发本轮 AIWORK_BUS_TOKEN
    O->>AG: 启动第 1 棒 (自动注入系统代理 + NO_PROXY + .agents/mcp_config.json)
    AG->>O: MCP post_artifact(kind="spec")
    AG->>O: MCP send_message(to="codex", artifact_id)
    Note over O: 熔断与审批态检查 (hops=1/6) -> 自动唤醒 Codex
    O->>CX: 启动第 2 棒 (读 spec -> 改代码 -> 跑单测)
    CX->>O: MCP send_message(to="deepseek", "请审查")
    Note over O: 熔断与审批态检查 (hops=2/6) -> 自动唤醒 DeepSeek
    O->>DS: 启动第 3 棒 (审查代码 + 动态验证)
    DS->>O: 发布 review 产物 & update_task_status("ready_for_merge")
    O-->>U: WebSocket 实时刷新 -> 人类预检 Diff 并一键合并
```

---

## 3. 项目目录与核心文件结构

```text
aiwork/
├── package.json                              # Monorepo 根配置（workspaces + up/restart/stop/status/dev/build/test）
├── package-lock.json                         # 依赖锁文件
├── README.md                                 # 快速上手、模型额度与总线鉴权说明
├── .gitignore                                # 忽略 node_modules / dist / data / .worktrees / .agents / *.tsbuildinfo / .env*
├── 启动AIWork.cmd                            # Windows 一键智能后台启动并打开浏览器
├── 更新并重启AIWork.cmd                      # Windows 一键停止旧服务 -> 构建 -> 重启 -> 打开浏览器
├── 停止AIWork.cmd                            # Windows 一键优雅停止后台服务
├── data/                                     # 运行期本地目录（已 .gitignore，不入库）
│   ├── aiwork.sqlite                         # SQLite WAL 本地数据库
│   ├── aiwork.log                            # 后台服务运行日志
│   └── aiwork.pid                            # 后台服务进程 PID 文件
├── docs/
│   ├── PROJECT_STRUCTURE.md                  # 本文档：项目结构与子系统说明
│   └── ARCHITECTURE_PLAN.md                  # 架构设计方案与分阶段演进路线图
├── scripts/
│   ├── aiwork-launcher.ps1                   # 后台启停/构建/健康检查 PowerShell 核心脚本
│   ├── dev.mjs                               # 开发模式启动器（同时拉起后端 :4388 与前端 Vite :5173）
│   ├── aiwork-mcp-stdio.mjs                  # Stdio -> Streamable HTTP MCP 令牌桥接脚本（供 agy / dsh 使用）
│   ├── aiwork-bus.mjs                        # 零依赖命令行总线工具（send / artifact / status，携带 Bearer Token）
│   ├── agy-proxy.ps1                         # agy 自动代理检测脚本（PowerShell 核心实现）
│   ├── agy-proxy.cmd                         # agy 自动代理启动封装（CMD 入口）
│   ├── agy-quota-statusline.mjs              # agy 旧版状态栏额度快照采集脚本
│   ├── dsh-headless-patch.yml                # DeepSeek Harness 无头配置补丁（启用凭据与默认模型）
│   └── dsh-runtime-probe.mjs                 # DeepSeek Harness 余额与模型列表探测插件
└── apps/
    ├── server/                               # 后端中控服务（@aiwork/server）
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       ├── index.ts                      # Fastify 入口：同源/回环校验、按次令牌鉴权、REST API（含 /verify、/compare、/logs）、/ws、/mcp、静态托管
    │       ├── types.ts                      # 全量 TypeScript 领域模型（含结构化审批、验收结果、独立工作树、日志分页）
    │       ├── db/
    │       │   └── database.ts               # node:sqlite 封装（8 张表 CRUD、倒序分页消息与运行日志、全量 SQL 账单聚合、目录级会话续接）
    │       ├── events/
    │       │   └── eventBus.ts               # 进程内事件总线 + WebSocket 多客户端广播
    │       ├── billing/
    │       │   └── pricing.ts                # 跨 Agent Token 用量解析、缓存命中计算与费用估算模型
    │       ├── verify/
    │       │   └── verifyRunner.ts           # 一键验收门禁执行器（PowerShell 退出码透传、超时强杀进程树、输出截断）
    │       ├── mcp/
    │       │   └── mcpServer.ts              # Streamable HTTP MCP 服务端（7 个共享协作工具 + 结构化审批 + 身份权限校验）
    │       ├── git/
    │       │   └── worktreeManager.ts        # 串行锁 Worktree 创建（共享与按 Agent 独立分支）、归属校验、未提交快照预检与干净回滚
    │       ├── adapters/
    │       │   ├── cliProcess.ts             # 基于 cross-spawn 的跨平台 CLI 启动封装（兼容 Windows 含空格路径）
    │       │   ├── agentModels.ts            # 三大 Agent 模型列表、默认值与参数解析
    │       │   ├── agentRuntime.ts           # 实时模型列表、Codex/agy 限额与 DeepSeek 余额探测器
    │       │   └── agentAdapters.ts          # Codex / agy / dsh 适配器、会话续接、增量 Prompt、结构化日志分类、进程树强杀
    │       ├── orchestrator/
    │       │   └── orchestrator.ts           # 推拉唤醒引擎、任务级互斥、独立分支并行扇出、AI 独立裁判对比、双熔断与人工审批
    │       └── __tests__/
    │           └── workbench.test.ts         # 17 项端到端与回归集成测试
    └── web/                                  # Web 浏览器中控台（@aiwork/web）
        ├── package.json
        ├── tsconfig.json
        ├── vite.config.ts                    # Vite 开发代理（转发 /api、/mcp、/ws 到 127.0.0.1:4388）
        ├── index.html
        └── src/
            ├── main.tsx                      # React 19 挂载入口
            ├── index.css                     # Tailwind CSS v4 与滚动条样式
            ├── types.ts                      # 前端共享类型定义
            ├── api.ts                        # REST 客户端（含 AbortSignal）+ 自动重连 WebSocket 订阅器
            ├── App.tsx                       # 中控台主界面（顶栏桌面通知/待审批跳转、项目切换、任务看板、4 页签、独立分支切换与验收合并）
            └── components/
                ├── AgentOverview.tsx         # 顶部三大 Agent 健康灯、实时限额/余额与全局模型切换卡片
                ├── ApprovalCard.tsx          # 结构化权限/审批卡片（类别徽标、待执行命令、路径标签、快捷选项、放行目标）
                ├── BillingPage.tsx           # 实时消耗账单页（KPI 卡片、按 Agent/任务汇总、服务端分页明细、CSV 导出）
                ├── NewTaskModal.tsx          # 派发新任务弹窗（选项目、协作模式、工作树隔离方式、参与 Agent、任务级模型覆盖）
                ├── ProjectsModal.tsx         # 项目仓库管理弹窗（增删改收藏、实时分支与脏状态、默认验收命令）
                ├── RunLogsPane.tsx           # 按 Run 懒加载的运行日志面板（倒序游标分页、流类型过滤、关键词高亮检索、滚底开关）
                └── SettingsDrawer.tsx        # 右侧配置抽屉（CLI 路径、默认仓库、熔断参数、MCP 地址复制）
```

---

## 4. 三大 Agent 适配细节对照

| 维度 | Codex CLI (`codex`) | Antigravity (`antigravity`) | DeepSeek Harness (`deepseek`) |
| :--- | :--- | :--- | :--- |
| **默认可执行路径** | `codex`（自动回退 `%APPDATA%\npm\codex.cmd`） | `agy`（自动回退 `%LOCALAPPDATA%\agy\bin\agy.exe`） | `dsh`（支持 `AIWORK_DSH_BIN` 或在设置中指定路径） |
| **模型选择与探测** | 通过 `codex app-server` JSON-RPC 探测模型与限额（回退本地 `models_cache.json`） | 通过 `agy models` / `agy --print /usage` 探测（旧版兼容状态栏快照） | 通过 `dsh-runtime-probe.mjs` 读取凭据余额与模型列表 |
| **无头调用方式** | `codex exec --json --sandbox workspace-write -`（stdin 传 Prompt） | `agy -p <prompt> --output-format stream-json --dangerously-skip-permissions` | `dsh --profile headless --patch dsh-headless-patch.yml --json --permission-mode danger-full-access -` |
| **MCP / 总线接入** | `-c mcp_servers.aiwork.url=...` + `bearer_token_env_var=AIWORK_BUS_TOKEN` + `default_tools_approval_mode=approve` | 自动写入 `.agents/mcp_config.json`（调用 `scripts/aiwork-mcp-stdio.mjs` 携带 `AIWORK_BUS_TOKEN` 桥接 `/mcp`，并加入 `.git/info/exclude`） | 每次运行通过临时 `--patch` 动态挂载 `@deepseek-ai/dsh-mcp-client` stdio 桥接（`scripts/aiwork-mcp-stdio.mjs` 携带 `AIWORK_BUS_TOKEN` 直连 `/mcp`），工具名为 `mcp__aiwork-bus__*` |
| **代理策略** | 沿用系统环境 | 每次启动实时探测 Windows 系统代理 / 常见本地端口，强制 `NO_PROXY=127.0.0.1,localhost,::1` | 直连 DeepSeek 官方 API（`credentials` 由 patch 自动启用） |
| **收尾与会话续接** | 收到 `turn.completed` 后自动收尾；同目录续接自动走 `codex exec ... resume <thread_id>` | 收到 `event: "result"` 后自动收尾；同目录续接自动传 `--conversation <conversation_id>` | 收到 `type: "final"` 后退出；同目录续接自动传 `--session-id <session_id>` |

---

## 5. 核心子系统说明

### 5.1 SQLite 数据表（`data/aiwork.sqlite`）
1. `kv_settings`：全局配置（端口、默认仓库、熔断参数、各 Agent 路径/模型/角色）。
2. `projects`：收藏的本地项目仓库（名称、路径、默认验收命令 `verify_command`）。
3. `tasks`：任务主表（所属项目、协作模式、任务级模型覆盖 `model_overrides`、工作树路径、分支名、接力轮数 `hop_count` / `max_hops`、失败计数、待审批原因）。
4. `messages`：跨 Agent 与人类消息流（倒序取最新 200 条并支持游标向上翻页，含 `artifact_id` 与 `read_by` 已读数组）。
5. `artifacts`：共享黑板产物（`spec` / `contract` / `review` / `test_report` / `diff_summary` / `note`）。
6. `runs`：每次 Agent 运行记录（含 `working_dir`、`session_id`、`model_used`、输入/缓存/输出/推理 Token、耗时、估算费用与退出码）。
7. `run_logs`：结构化流式运行日志（`stdout` / `stderr` / `tool` / `assistant` / `system`）。
8. `file_leases`：文件路径租约软锁表（带 TTL 过期清理与父子目录前缀冲突检测）。

### 5.2 共享 MCP 工具列表（`http://127.0.0.1:4388/mcp`）
所有请求均需携带当前运行轮次的 `Authorization: Bearer <AIWORK_BUS_TOKEN>`，后端会校验请求只能操作本任务与本人身份：
1. `get_task_context`：读取任务上下文、最新消息、产物索引与活跃文件锁。
2. `send_message`：向指定 Agent / `all` / `human` 发消息（触发自动唤醒与熔断计数）。
3. `read_inbox`：读取并标记当前 Agent 的未读收件箱消息。
4. `post_artifact`：提交长文档/契约/审查报告到共享黑板，避免聊天上下文膨胀。
5. `update_task_status`：更新任务状态（如推向 `ready_for_merge`；待审批态下禁止 Agent 越权覆盖）。
6. `reserve_paths`：申请或释放文件路径租约软锁。
7. `request_human_approval`：主动挂起任务并在中控台高亮审批横幅请求人类拍板。

### 5.3 工作区隔离、安全合并与并发互斥
- **工作树强校验**：派发前校验 `repoPath` 存在且目标 `worktreePath` 真实归属原仓库与任务分支；缺失时直接将任务置为 `blocked` 并保留分支元数据，绝不回退主工作区或默认目录。
- **任务级互斥**：同一任务的 `dispatch` / `merge` / `discard` / `delete` 共享互斥保护，Agent 运行中禁止丢弃工作树或删除任务。
- **无损预检与干净回滚**：`getDiff()` 通过临时 `GIT_INDEX_FILE` 对未提交改动打快照后执行 `git merge-tree --write-tree` 预检；真正合并若发生冲突，自动中止本次合并并恢复原分支，保留任务工作树，确保主仓库不残留 `MERGE_HEAD` 与冲突标记。

---

## 6. 常用命令与扩展指南

### 启动与测试命令
```powershell
cd <path-to-aiwork>

# 推荐：一键后台启停与更新重启
npm.cmd run up
npm.cmd run restart
npm.cmd run stop
npm.cmd run status

# 开发模式（后端 :4388 + Vite 热更新 :5173）
npm.cmd run dev

# 构建与端到端回归测试（12 项用例）
npm.cmd run build
npm.cmd run test
```

### 模型与代理配置
- **切换模型**：优先在网页顶部卡片切换全局模型，或在任务详情顶部「角色模型覆盖」为单个任务指定模型；默认值分别来自 `~/.codex/config.toml`、[agentModels.ts](../apps/server/src/adapters/agentModels.ts) 与 [dsh-headless-patch.yml](../scripts/dsh-headless-patch.yml)。
- **终端全局 `agy` 自动代理转发**：如需在任意 PowerShell 窗口自动为 `agy` 注入代理，可在 PowerShell `$PROFILE` 中封装调用 [agy-proxy.ps1](../scripts/agy-proxy.ps1)。

### 后续扩展方向
- 详见同目录下的架构与演进路线书：[ARCHITECTURE_PLAN.md](./ARCHITECTURE_PLAN.md)。
