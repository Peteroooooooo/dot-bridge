# dot-bridge

让 **Claude Code**（或者 Codex、Cursor 等任何能跑命令的本地 Agent）直接操控 **ChatGPT Dot 里的 Astra** 干活：不用开浏览器、不用手动复制粘贴，一次把多个任务派出去并发写代码、跑测试、做 Code Review。

纯 Node.js v24，零第三方依赖。

---

## 一句话思路

**让 Claude Code / 你的本地 Agent 当“项目经理”（拆活、验收），Dot 主对话框只做“纯传话筒”（禁止干活、改写或缩写），把所有消息与任务原封不动转给房间里唯一的 `Astra 6.3 Ultra` 主理人，再由主理人统筹执行或并发拉起下级子代理；任务单和完工报告全走本地硬盘。**

---

## 怎么做到各自认领、不打架、不刷屏

Dot 只有一个聊天框。如果让 5～10 个子代理同时把大段代码往聊天框里吐，上下文瞬间就炸了，还容易互相改坏同一个文件。`dot-bridge` 按下面 4 步解耦：

| 步骤 | 在哪做 | 干什么 | 解决什么问题 |
| --- | --- | --- | --- |
| 1. 划地盘 | 本地派单前 | 检查每个任务的 `write_scope`（允许改的文件/目录） | 只要路径重叠（含父子目录）直接拦下，防止并发改炸同一个文件 |
| 2. 写任务单 | 本地硬盘 | 自动生成可选公共背景 `.agent-bridge/batches/<批次>/shared.md` 与每任务独立契约 `tasks/<任务>.md` | 公共背景只写一份，每个子代理只看自己的说明书，上下文干净不串台 |
| 3. 纯透传喊开工 | Dot 聊天框 | 按账号自动分波（单波硬上限 `<= 6`），每波只发 **1 条**极简路径指针 + 传话筒外框，强制 Dot 原样转给唯一 `Astra 6.3 Ultra` 主理人统筹或再拆下级子代理 | 聊天框不刷屏、不被 Dot 主对话框擅自改写/执行，请求极低频 |
| 4. 双向写盘交差 & 单点重试 | 本地硬盘 | 子代理先写 `.tmp` 再改名为 `results/<批次>/<任务>.json`（长报告写 `results/<批次>/<任务>.md`），`watch-batch` 盯目录收齐（含拒派早停）；缺谁或谁失败直接 `retry-batch` 只补跑未完成任务 | 避免读到半截文件或长报告被聊天框压缩；局部失败不用整批重来 |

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

准备一个 `batch-spec.json`（`model_hint` 默认 `"Astra 6.3 Ultra"`，也可按需指定其他档位如 `"Astra 6.3 high"`、`"Astra 6.3 max"`）：

```json
{
  "batch_id": "feat-01",
  "model_hint": "Astra 6.3 Ultra",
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
# 派活（支持 --shared-file 注入公共背景 shared.md；加 --dry-run 可先预览分波与分配不真发；单号任务超上限时自动按 <= 6 分波）
$CLI dispatch-batch --spec ./batch-spec.json --cwd "/path/to/repo" [--shared-file ./shared.md]

# 盯住结果目录，全部写盘完成自动退出（加 --fallback-chat 支持拒派早停 batch_refused 及超时拉聊天记录排错）
$CLI watch-batch --batch feat-01 --cwd "/path/to/repo" --timeout 600 --fallback-chat

# 若个别任务超时/失败/未发送，只补跑未完成项（或用 --tasks T02 指定单点重跑），已完成的自动跳过
$CLI retry-batch --batch feat-01 --cwd "/path/to/repo" [--tasks T02]
```

- **默认监听**：收齐回执即返回 `batch_complete`（退出码 `0`），不代表每项任务都成功。
- **严格监听**：`watch-batch --strict` 适用于单账号和多账号，不影响派发。请使用正式且完整的批次清单（非 dry-run、非部分派发、无未发送任务），每个 `task_id` 必须是合法且唯一的字符串。`write_scope` 只填安全的相对路径，不用通配符（如 `*`）、`.`、`..`、绝对路径，或包含 `.git`、`.secrets`、`.agent-bridge` 的路径；只读任务填 `[]`。
- **回执结果**：`task_id` 须匹配，状态须为 `COMPLETED` 或 `LOCAL_FIX_COMPLETED`，并有非空摘要、通过的验证证据和范围内的相对 `files_changed`。通过时 `batch_complete` 带 `review_required: true`，仍需独立验收；不通过时返回 `batch_failed`（退出码 `1`），清单异常查 `code`，回执异常查 `failures`，原回执保留。

### 3. 常用命令速查

| 命令 | 作用 |
| --- | --- |
| `auth list` | 查看账号池脱敏状态（有效期、并发上限、是否冷却） |
| `auth add / use / remove / refresh` | 导入并自动绑定 `room_id`（支持 `--file` + `--cookie-file` 合并导入，刷新时自动持久化 `Set-Cookie` 轮换）、切换默认、删除账号 |
| `dots --account <名>` | 列出该账号下的 Dot 及 `room_id` |
| `send --room <id> --text <消息> [--model <档位>] [--raw]` | 默认套纯传话筒外框原样转交唯一 `Astra 6.3 Ultra` 主理人；加 `--raw` 直接发给 Dot 主对话框 |
| `dispatch-batch --spec <文件> --cwd <目录> [--shared-file <md>]` | 校验写边界、生成 `shared.md` 与独立任务单、按账号池自动分波（`<= 6`/波）经纯传话筒转交主理人批量派活 |
| `retry-batch --batch <批次> --cwd <目录> [--tasks <id1,id2>]` | 仅重派未完成/失败/未发送的子任务（跳过已完成项并清理旧回执），支持单点重试 |
| `watch-batch --batch <批次> --cwd <目录> [--strict]` | 默认收齐退出 `0`（自动汇总伴随落盘的 `report_files`）；严格校验失败（`batch_failed`）、拒派或超时退出 `1` |
| `npm test` | 运行本地全套单测 |

### 4. 接进 Claude Code 或其他 Agent

- **Claude Code**：仓库已内置开箱即用的通用 Skill 模板 **[`skills/astra-dispatch/SKILL.md`](skills/astra-dispatch/SKILL.md)**，复制到 `~/.claude/skills/astra-dispatch/` 目录并把 `<DOT_BRIDGE_DIR>` 改成你的本地路径即可；派完活直接用 `Monitor` 挂着跑 `watch-batch`，不阻塞主对话，收齐自动唤醒进入验收。
- **其他本地 Agent（Codex / Cursor / Aider / 自定义脚本）**：把 `dispatch-batch` 和 `watch-batch` 当成普通命令行工具调用，等 `watch-batch` 退出后直接读 `.agent-bridge/results/<批次名>/*.json` 即可。

---

## 社区与许可

- 社区交流与友链：[LINUX DO](https://linux.do)
- 开源协议：[MIT License](LICENSE)
