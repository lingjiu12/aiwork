# AIWork — 个人多 Agent 编程工作台

本地优先（Windows 原生）的多 Agent 编程中控台，统一调度 **Codex CLI**、**Antigravity (`agy`)** 和 **DeepSeek Harness (`dsh`)** 在隔离的 Git Worktree 中协同改代码，并通过共享 **Streamable HTTP MCP 总线** 实现跨 Agent 通信与自动唤醒。

> 📘 **完整架构图、目录结构与运维扩展文档请见**：[docs/PROJECT_STRUCTURE.md](docs/PROJECT_STRUCTURE.md)

## 核心能力

- **共享 MCP 通信总线** (`http://127.0.0.1:4388/mcp`)：暴露 7 个工具（`get_task_context`、`send_message`、`read_inbox`、`post_artifact`、`update_task_status`、`reserve_paths`、`request_human_approval`），并内置 `scripts/aiwork-bus.mjs` 命令行兜底。
- **推拉自动唤醒 + 防死循环熔断**：Agent A 给 Agent B 发消息后自动唤醒 B；达到 `maxHops` 互聊上限或连续失败阈值时自动暂停并弹窗等你审批。
- **Windows 原生 Git Worktree 隔离**：每个任务自动建 `.worktrees/<task-id>` 独立分支，所有 Git 变更串行加锁防 `.git/index.lock` 冲突，支持在网页端实时看 Diff、做 `git merge-tree` 无损冲突预检并一键合并。
- **自动化代理与模型补丁**：`agy` 内置动态代理端口探测（同时提供 `scripts/agy-proxy.ps1` / `agy-proxy.cmd` 全局转发）；`dsh` 通过 `scripts/dsh-headless-patch.yml` 自动启用本地凭据并使用 DeepSeek-V4.1-Flash。
- **3 种协作模板**：单兵直派 (`direct`)、`Plan → Code → Review` 流水线、并行分治 (`parallel_split`)。

## 快速启动（推荐一键脚本）

- **双击 [启动AIWork.cmd](启动AIWork.cmd)**：智能检测端口——若已在运行直接打开浏览器，否则后台静默启动并打开 `http://127.0.0.1:4388`。
- **双击 [更新并重启AIWork.cmd](更新并重启AIWork.cmd)**：改完代码后一键执行「优雅退出旧服务 → 重新构建 → 后台拉起 → 打开浏览器」。
- **双击 [停止AIWork.cmd](停止AIWork.cmd)**（或在网页右上角点 **「退出服务」**）：安全清理运行中子进程并落盘退出。

也可以在终端里使用 npm 脚本：

```powershell
cd <path-to-aiwork>

# 智能后台启动 / 更新并重启 / 停止 / 查看状态
npm.cmd run up
npm.cmd run restart
npm.cmd run stop
npm.cmd run status

# 开发模式（后端 :4388 + Vite 热更新 :5173）
npm.cmd run dev

# 运行集成测试
npm.cmd run test
```

## 主界面模型与额度

顶部的模型下拉列表显示模型名称和 ID，也可输入自定义模型 ID。工作台会记住选择，并在下一次派发时使用。选择「使用配置默认模型」可恢复 CLI、启动参数或 Harness 配置中的默认值。实时列表暂不可用时，会标注缓存或内置列表。

浏览器通过工作台自己的本机地址访问 API 和 WebSocket。由工作台启动的 Agent 自动获得仅在本轮、当前任务和 Agent 身份下有效的总线凭据。需要从外部本机 CLI 调用总线时，在服务启动环境和 CLI 环境中设置同一个 `AIWORK_BUS_TOKEN`，HTTP MCP 请求使用 `Authorization: Bearer`。请勿把令牌保存到仓库或任务说明中。

账单总计覆盖整个日期范围，运行明细每页最多 100 条，CSV 导出当前筛选页。任务详情默认加载最新的 200 条消息，可在消息面板顶部继续加载更早记录。

- **Codex** 使用 CLI 当前登录账户的限额，显示剩余比例和重置时间。页面打开时每 30 秒刷新，也可用右上角按钮手动刷新。
- **Antigravity** 使用本机代理和 CLI 登录状态，自动查询 `agy models` 和 `agy --print /usage`。从 1.5.20 开始启用自动额度读取。旧版可把下方 `statusLine` 合并到 `%USERPROFILE%\.gemini\antigravity-cli\settings.json`，然后在 CLI 运行 `/usage`。安装目录不同时请修改脚本路径。[Antigravity CLI 无头模式](https://antigravity.google/docs/cli/headless/) · [状态栏文档](https://antigravity.google/docs/cli/statusline/)
- **DeepSeek** 通过 Harness 的凭据服务读取当前 `deepseek-official` 路由所用 API Key 的余额和可选模型。Harness 模型设置中的 API Key 及其支持的环境变量都会生效。余额查询在 Harness 进程中完成。[DeepSeek 余额接口](https://api-docs.deepseek.com/api/get-user-balance/) · [模型列表接口](https://api-docs.deepseek.com/api/list-models/)

```json
{
  "statusLine": {
    "type": "command",
    "command": "node <path-to-aiwork>/scripts/agy-quota-statusline.mjs",
    "stack_with_default": true
  }
}
```
