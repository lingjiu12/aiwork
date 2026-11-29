# AIWork 项目介绍与架构结构文档

> **AIWork** 是一套面向原生 Windows 环境设计的**个人多 Agent 编程工作台（中控台）**，用于统一调度 **Codex CLI**、**Antigravity (`agy`)** 与 **DeepSeek Harness (`dsh`)** 在隔离的 Git Worktree 中协同改代码，并通过本地共享 **Streamable HTTP MCP 总线**实现跨 Agent 互发消息、交接契约、自动唤醒与防死循环熔断。

---

## 1. 核心特性一览

| 能力维度 | 实现方式 | 解决的核心痛点 |
| :--- | :--- | :--- |
| **异构 Agent 统一调度** | 原生结构化流接口（NDJSON / Stream-JSON），不依赖 WSL2 / `tmux` / ConPTY 抓屏 | 彻底规避 Windows 终端乱码、假死与环境割裂问题 |
| **跨 Agent 通信渠道** | 内嵌无状态 **Streamable HTTP MCP Server**（`/mcp`，7 个工具）+ 零依赖 CLI 兜底脚本 | 让 Codex、Antigravity、DeepSeek 通过统一协议收发消息、共享文档、申请文件锁 |
| **推拉自动唤醒** | MCP 主动拉取（Pull） + 后端事件总线监听 `send_message` 自动唤醒目标 Agent（Push） | 解决 MCP 天生只能被动查询的问题，实现真正的接力协作 |
| **防翻车硬护栏** | `maxHops` 互聊轮数熔断 + `maxConsecutiveFailures` 连续失败熔断 + 单次超时强杀进程树 | 防止 Agent 间无限互审死循环烧额度、防止子进程残留 |
| **Git Worktree 隔离** | 每任务自动创建 `.worktrees/<task-id>` + `aiwork/<task-id>` 分支 + 串行 Git 锁 | 避免多任务改代码打架、消灭 Windows `.git/index.lock` 并发冲突、支持合并前 `merge-tree` 冲突预检 |
| **零编译本地持久化** | Node.js 24 原生内置 `node:sqlite`（WAL 模式） | 无需安装 Visual Studio / MSVC / `node-gyp` 即可开箱运行 |
| **自动化环境适配** | `agy` 自动探测系统代理并直连本地 MCP；`dsh` 通过 `--patch` 加载凭据与 V4.1 模型 | 解决国内代理环境下 CLI 失联与多 Profile 配置割裂问题 |

---

## 2. 总体系统架构

```mermaid
flowchart TB
    Browser["浏览器 Web 中控台 (React 19 + Vite + Tailwind)<br>http://127.0.0.1:4388"] <-->|REST API + WebSocket /ws| Server["中控后端 (Node.js 24 + Fastify + TypeScript)"]

    subgraph State["本地持久化与事件驱动层"]
        SQLite[("SQLite WAL<br>data/aiwork.sqlite")]
        EventBus["WorkbenchEventBus<br>(实时广播 + 唤醒监听)"]
    end

    Server <--> SQLite
    Server <--> EventBus

    subgraph Bus["跨 Agent 通信总线"]
        MCP["Streamable HTTP MCP Server<br>http://127.0.0.1:4388/mcp (7 工具)"]
        FallbackCLI["兜底 CLI 脚本<br>scripts/aiwork-bus.mjs"]
    end

    MCP <--> SQLite
    MCP --> Orch
    FallbackCLI --> Server

    subgraph Orch["调度编排与护栏引擎 (orchestrator.ts)"]
        Wakeup["推拉自动唤醒引擎"]
        Breaker["双熔断器 (maxHops / failures)"]
        Templates["协作模板 (direct / plan_code_review / parallel_split)"]
    end

    Server --> Orch
    Orch --> Adapters

    subgraph Adapters["异构 Agent 流式适配层 (agentAdapters.ts)"]
        Codex["Codex CLI (0.172+)<br>codex exec --json + 原生 MCP"]
        Agy["Antigravity (agy)<br>agy -p --output-format stream-json<br>+ 自动代理探测 + 原生 MCP"]
        Dsh["DeepSeek Harness (dsh)<br>dsh --profile headless --patch<br>DeepSeek-V4.1-Flash"]
    end

    Codex <--> MCP
    Agy <--> MCP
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
    participant AG as Antigravity (agy)
    participant CX as Codex CLI
    participant DS as DeepSeek Harness (V4.1)

    U->>O: 创建任务 (plan_code_review)
    O->>O: 建独立分支 aiwork/task-xxx 与 Worktree
    O->>AG: 启动第 1 棒 (自动注入系统代理 + NO_PROXY)
    AG->>O: MCP post_artifact(kind="spec")
    AG->>O: MCP send_message(to="codex", artifact_id)
    Note over O: 熔断检查 hops=1/6 通过 -> 自动唤醒 Codex
    O->>CX: 启动第 2 棒 (读 spec -> 改代码 -> 跑单测)
    CX->>O: MCP send_message(to="deepseek", "请审查")
    Note over O: 熔断检查 hops=2/6 通过 -> 自动唤醒 DeepSeek
    O->>DS: 启动第 3 棒 (审查代码 + 动态断言)
    DS->>O: 发布 review 产物 & update_task_status("ready_for_merge")
    O-->>U: WebSocket 实时刷新 -> 人类查看 Diff 并一键合并
```

---

## 3. 项目目录与核心文件结构

```text
aiwork/
├── package.json                              # Monorepo 根配置（workspaces + dev/build/start/test 脚本）
├── README.md                                 # 快速上手指南
├── .gitignore                                # 忽略 node_modules / dist / data / .worktrees
├── data/
│   └── aiwork.sqlite                         # 运行期自动生成的 SQLite WAL 数据库（本地状态全量持久化）
├── docs/
│   └── PROJECT_STRUCTURE.md                  # 本文档：项目介绍、架构图与结构说明
├── scripts/
│   ├── dev.mjs                               # 开发模式启动器（同时拉起后端 :4388 与前端 Vite :5173）
│   ├── aiwork-bus.mjs                        # 零依赖命令行总线兜底工具（send / artifact / status）
│   ├── agy-proxy.ps1                         # agy 自动代理检测脚本（PowerShell 核心实现）
│   ├── agy-proxy.cmd                         # agy 自动代理启动封装（CMD / 批处理入口）
│   └── dsh-headless-patch.yml                # DeepSeek Harness 无头配置补丁（启用凭据 + V4.1-Flash）
└── apps/
    ├── server/                               # 后端中控服务（@aiwork/server）
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       ├── index.ts                      # Fastify 服务入口：REST API、/ws、/mcp、前端静态托管
    │       ├── types.ts                      # 全量 TypeScript 领域模型定义
    │       ├── db/
    │       │   └── database.ts               # node:sqlite 封装（6 张表 CRUD、未读收件箱、文件租约冲突检测）
    │       ├── events/
    │       │   └── eventBus.ts               # 进程内事件总线 + WebSocket 多客户端广播
    │       ├── mcp/
    │       │   └── mcpServer.ts              # Streamable HTTP MCP 服务端（7 个共享协作工具）
    │       ├── git/
    │       │   └── worktreeManager.ts        # 串行锁 Worktree 创建、Diff、merge-tree 预检、一键提交合并
    │       ├── adapters/
    │       │   └── agentAdapters.ts          # Codex / agy / dsh 适配器、NDJSON 解析、自动代理、进程树强杀
    │       ├── orchestrator/
    │       │   └── orchestrator.ts           # 推拉唤醒引擎、双熔断器、协作模板、人工审批放行
    │       └── __tests__/
    │           └── workbench.test.ts         # 端到端集成测试（MCP 工具、文件锁、熔断、真实 Git Worktree 合并）
    └── web/                                  # Web 浏览器中控台（@aiwork/web）
        ├── package.json
        ├── tsconfig.json
        ├── vite.config.ts                    # Vite 开发代理（转发 /api、/mcp、/ws 到 127.0.0.1:4388）
        ├── index.html
        └── src/
            ├── main.tsx                      # React 19 挂载入口
            ├── index.css                     # Tailwind CSS v4 与滚动条样式
            ├── types.ts                      # 前端共享类型定义
            ├── api.ts                        # REST 客户端 + 自动重连 WebSocket 订阅器
            ├── App.tsx                       # 中控台主界面（顶部健康灯、左侧看板、4 大功能页签、审批横幅）
            └── components/
                ├── NewTaskModal.tsx          # 新建任务弹窗（选仓库、协作模式、参与 Agent、熔断上限）
                └── SettingsDrawer.tsx        # 右侧配置抽屉（CLI 路径、默认仓库、熔断参数、MCP 地址复制）
```

---

## 4. 三大 Agent 适配细节对照

| 维度 | Codex CLI (`codex`) | Antigravity (`antigravity`) | DeepSeek Harness (`deepseek`) |
| :--- | :--- | :--- | :--- |
| **默认可执行路径** | `codex`（自动回退 `%APPDATA%\npm\codex.cmd`） | `agy`（自动回退 `%LOCALAPPDATA%\agy\bin\agy.exe`） | `dsh`（支持 `AIWORK_DSH_BIN` 或在设置中指定路径） |
| **默认模型** | 继承 `~/.codex/config.toml` | `gemini-4-neon-medium`（可在顶部模型选择或设置中覆盖） | `deepseek-flash`（在 `scripts/dsh-headless-patch.yml` 配置） |
| **无头调用方式** | `codex exec --json --sandbox workspace-write -`（stdin 传 Prompt） | `agy -p <prompt> --output-format stream-json --dangerously-skip-permissions` | `dsh --profile headless --patch dsh-headless-patch.yml --json --permission-mode danger-full-access -` |
| **MCP / 总线接入** | 启动时 `-c mcp_servers.aiwork.url=...` + `bearer_token_env_var=AIWORK_BUS_TOKEN` + `default_tools_approval_mode=approve` | 自动写入 `.agents/mcp_config.json`（通过 `scripts/aiwork-mcp-stdio.mjs` 携带本轮令牌桥接 `/mcp`，并加入 `.git/info/exclude` 防污染 Diff） | 通过 `scripts/aiwork-bus.mjs` 命令行总线携带 `AIWORK_BUS_TOKEN` 直连 `/api/tasks/:id/messages`、`/api/bus/artifact`、`/api/bus/status` |
| **代理策略** | 沿用系统环境 | 每次启动实时探测 Windows 系统代理 / 常见本地端口，强制 `NO_PROXY=127.0.0.1,localhost,::1` | 直连 DeepSeek 官方 API（`credentials` 由 patch 自动启用） |
| **收尾防挂起** | 收到 `turn.completed` 后 1.5s 自动收尾 | 收到 `event: "result"` 后 1.5s 自动收尾 | 收到 `type: "final"` 后正常退出 |

---

## 5. 核心子系统说明

### 5.1 SQLite 数据表（`data/aiwork.sqlite`）
- `kv_settings`：全局配置（端口、默认仓库、熔断参数、各 Agent 路径与角色）。
- `tasks`：任务主表（协作模式、工作树路径、分支名、当前接力轮数 `hop_count` / `max_hops`、失败计数、待审批原因）。
- `messages`：跨 Agent 与人类消息流（含 `from_agent`、`to_agent`、`kind`、`artifact_id`、`read_by` 已读数组）。
- `artifacts`：共享黑板产物（`spec` / `contract` / `review` / `test_report` / `diff_summary` / `note`）。
- `runs` & `run_logs`：每次 Agent 执行记录（含 `session_id` 会话续接 ID、退出码）与结构化流式日志。
- `file_leases`：文件路径软锁表（带 TTL 过期清理与父子目录前缀冲突检测）。

### 5.2 共享 MCP 工具列表（`http://127.0.0.1:4388/mcp`）
1. `get_task_context`：读取任务上下文、最近消息、产物索引与活跃文件锁。
2. `send_message`：向指定 Agent / `all` / `human` 发消息（**触发后端自动唤醒与熔断计数**）。
3. `read_inbox`：读取并标记当前 Agent 的未读收件箱消息。
4. `post_artifact`：提交长文档/契约/审查报告到共享黑板，避免聊天上下文膨胀。
5. `update_task_status`：更新任务状态（如推向 `ready_for_merge` 提醒人类验收）。
6. `reserve_paths`：申请或释放文件路径租约软锁。
7. `request_human_approval`：主动挂起任务并在中控台高亮审批横幅请求人类拍板。

### 5.3 工作区隔离与合并流程
- **任务间物理隔离**：每个任务独占 `.worktrees/<task-id>` 目录与 `aiwork/<task-id>` 分支，互不干扰、不污染主分支。
- **任务内协作共享**：同一任务内的多个 Agent 共享该 Worktree 便于直接接力改代码和做 Code Review；并发写入时依靠 `reserve_paths` 文件软锁保护。
- **合并与清理**：在 Web 中控台 **「代码 Diff & 合并」** 页签实时查看 `git merge-tree` 无损冲突预检，点击「提交并合并回主分支」后由单仓库串行锁安全提交、合并并清理工作树。

---

## 6. 常用运维与扩展指南

### 启动与测试命令
```powershell
cd <path-to-aiwork>

# 生产模式（推荐，单端口 http://127.0.0.1:4388）
npm.cmd run build
npm.cmd run start

# 开发模式（后端 :4388 + Vite 热更新 :5173）
npm.cmd run dev

# 运行后端集成测试（MCP 总线 + 熔断 + Git Worktree）
npm.cmd run test
```

### 切换模型
- **切换 DeepSeek 模型**：在顶部模型下拉框选择，或编辑 [dsh-headless-patch.yml](../scripts/dsh-headless-patch.yml) 修改默认模型。
- **切换 Antigravity 模型**：在顶部模型下拉框选择，或在 [agentAdapters.ts](../apps/server/src/adapters/agentAdapters.ts) 修改默认 `--model`（可用模型可通过终端运行 `agy models` 查看）。
- **切换 Codex 模型**：在顶部模型下拉框选择，或直接修改 `~/.codex/config.toml`。

### 终端全局 `agy` 自动代理转发
- 如需在任意 PowerShell 窗口自动为 `agy` 注入代理，可在 PowerShell `$PROFILE` 中封装调用 [agy-proxy.ps1](../scripts/agy-proxy.ps1)。

### 后续扩展建议
- **接入更多 Agent**（如你本机已装的 `Claude Code` 或本地 `Ollama`）：只需在 `types.ts` 扩展 `AgentId` 并在 `agentAdapters.ts` 增加一个分支，即可自动接入同一套 MCP 总线、看板和 Worktree 体系。
- **按 Agent 独立 Worktree**：如需“同任务三 AI 赛马改代码”，可在 `worktreeManager.ts` 按 `(taskId, agentId)` 创建子工作树并扩展 Diff 页签的分支切换器。
