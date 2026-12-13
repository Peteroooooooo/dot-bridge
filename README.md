# dot-bridge

让 **Claude Code**（或者 Codex、Cursor 等任何能跑命令的本地 Agent）直接操控 **ChatGPT Dot 里的 Astra** 干活：不用开浏览器、不用手动复制粘贴，一次把多个任务派出去并发写代码、跑测试、做 Code Review。

纯 Node.js v24，零第三方依赖。

---

## 一句话思路

**让 Claude Code / 你的本地 Agent 当“项目经理”（拆活、验收），让 Dot 里的 Astra 当“并发施工队”（同时改多个模块）；聊天框只用来喊一声开工，任务单和完工报告全走本地硬盘。**

---

## 怎么做到各自认领、不打架、不刷屏

Dot 只有一个聊天框。如果让 5～10 个子代理同时把大段代码往聊天框里吐，上下文瞬间就炸了，还容易互相改坏同一个文件。`dot-bridge` 按下面 4 步解耦：

| 步骤 | 在哪做 | 干什么 | 解决什么问题 |
| --- | --- | --- | --- |
| 1. 划地盘 | 本地派单前 | 检查每个任务的 `write_scope`（允许改的文件/目录） | 只要路径重叠（含父子目录）直接拦下，防止并发改炸同一个文件 |
| 2. 写任务单 | 本地硬盘 | 为每个任务单独生成 `.agent-bridge/batches/<批次>/tasks/<任务>.md` | 每个子代理只看自己的说明书，上下文干净不串台 |
| 3. 分波喊开工 | Dot 聊天框 | 按账号自动分波（单波硬上限 `<= 6`），每波只发 **1 条简短消息**让 `Astra 6.3` 拉起子代理领任务 | 聊天框不刷屏，单次并发不超 Dot 上限，且请求极低频 |
| 4. 写盘交差 | 本地硬盘 | 子代理先写 `.tmp` 再改名为 `results/<批次>/<任务>.json`，`watch-batch` 盯目录收齐（含拒派早停） | 避免读到半截文件，收齐自动退出；若 Dot 明确拒派立刻提前中止，不干等超时 |

### 举个实在例子（10 个任务 + 2 个账号）
1. 你把 10 个互不冲突的模块交给 `dot-bridge`。
2. 工具检查没撞车 → 在硬盘生成 `T01.md ~ T10.md` → 看两个号谁闲着，自动分给 A 号 5 个、B 号 5 个。
3. 往 A、B 两个 Dot 聊天框各发 1 条短消息（总共只发了 2 次请求）。
4. 两边各自拉起 5 个 `Astra 6.3` 子代理同时开干，写完各自把 `T01.json ~ T10.json` 丢进结果目录。
5. `watch-batch` 收齐 10/10 自动退出，Claude Code 拿到结果直接做最后的检查和验收。

---

## 为什么不容易封号

| 维度 | 常见“公开反代 API”项目 | `dot-bridge` |
| --- | --- | --- |
| 使用范围 | 挂公网、多人共享或卖流量 | 纯个人本机自用，不挂公网 |
| 网络特征 | 多地 IP 频繁切换 | 始终是你自己电脑的正常网络 |
| 请求频率 | 高频疯狂刷聊天接口 | 派 5～10 个任务只发 **1～2 条消息**，比手聊还低频 |
| 凭据管理 | 容易混进配置或日志 | 只存本地 `.secrets/auth.json`（已忽略），CLI 输出全部脱敏 |

> **说句实话**：底层走的仍是网页端未公开接口，风险很低但不等于绝对零风险。**仅限个人本机自用，不要改成公网 API 或高频刷量。**

---

## 日常 3 种协作模式

底层是同一套命令：**写代码任务填 `write_scope`，只读审查任务把 `write_scope` 留空 `[]`**。

| 模式 | 谁写 | 谁审 | 适合什么场景 |
| --- | --- | --- | --- |
| **模式 1（默认）** | Astra | **本地 Agent** | 核心代码、架构改动、安全/线上相关，跨模型把关最稳 |
| **模式 2（全托管）** | Astra | **新开的只读 Astra** | 大批量常规活；写完自动派一批无历史上下文的新子代理（双号可异号互审）把关，本地 Agent 只看最终结论 |
| **模式 3（独立复审）** | 本地 Agent | **Astra 并发只读** | 本地 Agent 写完复杂改动后，并发派几个 Astra 分维度（逻辑 / 并发安全 / 漏测）挑刺 |

---

## 快速上手（让 Claude Code 或其他 Agent 操控它）

### 1. 导入账号（10 秒搞定）

不用装插件也不用抓包：在已登录 ChatGPT 的浏览器里直接打开 **[https://chatgpt.com/api/auth/session](https://chatgpt.com/api/auth/session)**，把页面里的整段 JSON 保存为 `acc1.json`（导入完删掉临时文件）。

多账号池会自动按“谁当前活少就分给谁”分流，遇到限流或过期自动切到另一个健康号：

```bash
CLI="node /path/to/dot-bridge/src/cli.mjs"

# 1 条命令搞定：自动解析 accessToken / accountId，并自动查询绑定首个活跃 Dot 的 room_id
$CLI auth add --name default --file ./acc1.json --max-concurrency 5

# 有第二个号就换个浏览器 Profile 打开同一个网址，存成 acc2.json 一条命令导入：
$CLI auth add --name acc2 --file ./acc2.json --max-concurrency 5

# 如需手动查看或指定某个 Dot 房间，也可传 --room <room_id> 覆盖：
$CLI dots --account default --limit 5
```

### 2. 写任务清单 & 派活收口

准备一个 `batch-spec.json`（`model_hint` 默认 `"Astra 6.3"`，**可直接指定思考档位**，比如 `"Astra 6.3 high"`、`"Astra 6.3 max"`、`"Astra 6.3 ultra"`）：

```json
{
  "batch_id": "feat-01",
  "model_hint": "Astra 6.3",
  "tasks": [
    {
      "task_id": "T01",
      "title": "写模块 A",
      "goal": "在 src/a.mjs 实现功能 A 并导出",
      "write_scope": ["src/a.mjs"],
      "context": "零第三方依赖",
      "verification": "node --test test/a.test.mjs",
      "non_goals": "不碰其他文件"
    },
    {
      "task_id": "T02",
      "title": "写模块 B",
      "goal": "在 src/b.mjs 实现功能 B 并导出",
      "write_scope": ["src/b.mjs"],
      "context": "零第三方依赖",
      "verification": "node --test test/b.test.mjs",
      "non_goals": "不碰其他文件"
    }
  ]
}
```

两条命令完成派活和收口：

```bash
# 派活（加 --dry-run 可先预览分波与分配不真发；单号任务超上限时自动按 <= 6 分波）
$CLI dispatch-batch --spec ./batch-spec.json --cwd "/path/to/repo"

# 盯住结果目录，全部写盘完成自动退出（加 --fallback-chat 支持拒派早停 batch_refused 及超时拉聊天记录排错）
$CLI watch-batch --batch feat-01 --cwd "/path/to/repo" --timeout 600 --fallback-chat
```

### 可选：单账号严格批次

普通模式把“收齐回执”视为 `batch_complete`，即使某条回执是 `BLOCKED`。如果要用退出码决定是否进入验收，建议对派发和监听都加 `--strict`：

```bash
$CLI dispatch-batch --strict --accounts default --spec ./batch-spec.json --cwd /path/to/repo --dry-run
$CLI dispatch-batch --strict --accounts default --spec ./batch-spec.json --cwd /path/to/repo
$CLI watch-batch --strict --batch feat-01 --cwd /path/to/repo --timeout 600
```

- **派发**：只用一个账号，一批最多 `min(maxConcurrency, 6)` 个任务，超限直接报错，不切换账号。并发上限为 1 时，请先验收上一批，再派下一批。这是单次派发的限制，不是跨进程锁。省略 `model_hint` 时使用当前模型，不要求切换或验证模型；显式设置仍优先。
- **路径**：每个任务都要给出 `write_scope`，只读用 `[]`。填写工作区相对文件或目录，不用绝对路径、`.`、`..`、通配符、`.git`、`.secrets` 或 `.agent-bridge`。回执的 `files_changed` 也用相对路径，不列回执本身。
- **监听**：严格派发会在 manifest 中记录 `strict: true`，监听时自动生效。`watch-batch --strict` 也可以校验已有正式批次。预览、部分派发、错配的任务 ID、越界改动声明、缺少摘要或验证证据，以及非 `COMPLETED` / `LOCAL_FIX_COMPLETED` 状态均不能通过。`batch_failed`、拒派、超时或输入错误都以非零退出；超时不会取消正在执行的任务。
- **验收**：成功结果的 `review_required: true` 表示仅通过回执检查。路径检查不解析符号链接，也不能发现漏报。对照派发前后的 `git status --short`、`git diff`、`git diff --cached` 和新增文件，独立运行可信的测试。不要执行回执中的任意命令。

如需使用本机代理，已设置 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 后，可在每条 CLI 命令后加 `--use-env-proxy`，例如 `$CLI dots --use-env-proxy`。该开关需要 Node 提供 `http.setGlobalProxyFromEnv()`，只影响此次 CLI 进程，不读取或修改系统代理设置。

### 3. 常用命令速查

| 命令 | 作用 |
| --- | --- |
| `auth list` | 查看账号池脱敏状态（有效期、并发上限、是否冷却） |
| `auth add / use / remove` | 导入并自动绑定 `room_id`、切换默认、删除账号 |
| `dots --account <名>` | 列出该账号下的 Dot 及 `room_id` |
| `dispatch-batch --spec <文件> --cwd <目录>` | 校验写边界、生成任务单、按账号池自动分波（`<= 6`/波）批量派活 |
| `watch-batch --batch <批次> --cwd <目录>` | 监听结果目录，收齐退出码 `0`；拒派早停（`batch_refused`）或超时退出码 `1` |
| `npm test` | 运行本地全套单测 |

### 4. 接进 Claude Code 或其他 Agent

- **Claude Code**：仓库已内置开箱即用的通用 Skill 模板 **[`skills/astra-dispatch/SKILL.md`](skills/astra-dispatch/SKILL.md)**，复制到 `~/.claude/skills/astra-dispatch/` 目录并把 `<DOT_BRIDGE_DIR>` 改成你的本地路径即可；派完活直接用 `Monitor` 挂着跑 `watch-batch`，不阻塞主对话，收齐自动唤醒进入验收。
- **其他本地 Agent（Codex / Cursor / Aider / 自定义脚本）**：把 `dispatch-batch` 和 `watch-batch` 当成普通命令行工具调用，等 `watch-batch` 退出后直接读 `.agent-bridge/results/<批次名>/*.json` 即可。
