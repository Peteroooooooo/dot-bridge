---
name: astra-dispatch
description: Dispatch bounded engineering tasks from a local coding agent (such as Claude Code) to ChatGPT Dot (Astra) via dot-bridge pure HTTP CLI and atomic file mailbox, with multi-account pooling, automatic wave chunking (<= 6 per wave), non-blocking Monitor wake-up, refusal early-abort, and cross-model verification
---

# Astra Dispatch (`dot-bridge`)

CLI 路径（将 `<DOT_BRIDGE_DIR>` 替换为你本机 `dot-bridge` 仓库的实际路径）：

```bash
CLI="node <DOT_BRIDGE_DIR>/src/cli.mjs"
```

用于在本地总控 Agent（如 Claude Code）与 ChatGPT Dot（Astra）之间通过纯 HTTP 与原子文件邮箱派发有界工程任务、多账号池并发扇出、非阻塞唤醒并做跨模型本地验收。

## 1. 前置检查与多账号池管理

首次派单或遇到 `AUTH_EXPIRED` / `CF_CHALLENGE` / `RATE_LIMITED` 时先检查账号池与房间配置（严禁直接读取或打印 `.secrets/auth.json` 原始密钥）：

```bash
# 查看多账号池脱敏状态（name, accountId, roomId, expiresAt, isExpired, maxConcurrency, cooldownUntil, isDefault）
$CLI auth list

# 一条命令导入账号：未传 --room 且具备有效 accessToken 时会自动查询并绑定首个活跃 Dot 的 room_id
$CLI auth add --name default --file ./acc1.json --max-concurrency 5

# 如需手动指定房间或管理多账号
$CLI auth add --name acc2 --file ./acc2.json [--room <room_id>] --max-concurrency 5
$CLI auth use --name <name>
$CLI auth status [--account <name>]
$CLI auth refresh [--account <name>]
$CLI auth remove --name <name>

# 手动列出目标账号下可用 Dots 与 room_id
$CLI dots --limit 20 [--account <name>]
```

若认证过期，让用户从浏览器重新保存 `https://chatgpt.com/api/auth/session` JSON 后执行 `auth add --name <name> --file <json>` 或 `auth import <file> [--account <name>]`。

## 2. 批量并行派单流程（文件总线 + Dot 直拉子代理）

- `dispatch`、`dispatch-batch`、`retry-batch` 采用**文件总线直拉模式**：任务细节全部落在本地硬盘（`shared.md` + `tasks/<task_id>.md`），发给 Dot 主对话框的只是极简路径表；禁止 Dot 自己调用工具或读文件，直接 1 对 1 并发拉起对应数量的 **`Astra 6.3 Ultra`** 子代理各自读盘执行、写盘交差，省去主理人中转延迟与 token。
- `send`（无本地任务单的纯聊天单句问答）默认仍套用纯传话筒外框转给房间内唯一的 `Astra 6.3 Ultra` 主理人（加 `--raw` 可直发 Dot 主对话框）。

当有多个写边界互不重叠的独立子任务需要并行交给 Astra（默认 `Astra 6.3 Ultra`）时，使用 `dispatch-batch` + `watch-batch`：

### Step 1：准备 Batch Spec JSON

构造 spec（确保每个任务的 `write_scope` 严格互斥，`dispatch-batch` 会自动做路径与父子目录重叠校验，冲突即报 `WRITE_SCOPE_CONFLICT`）。`model_hint` 默认 `"Astra 6.3 Ultra"`，也可按任务难度覆盖为其他档位（如 `"Astra 6.3 high"`、`"Astra 6.3 max"`）：

```json
{
  "batch_id": "batch-01",
  "model_hint": "Astra 6.3 Ultra",
  "shared_context": "可选：所有子任务共享的项目背景、约束与验收口径（自动落盘为 shared.md）",
  "tasks": [
    {
      "task_id": "task-a",
      "title": "...",
      "goal": "单一、可观测的完成态",
      "write_scope": ["src/module-a.mjs"],
      "context": "权威参考文件与不可破坏的不变量",
      "verification": "必跑的编译/lint/指定单测命令与验证预算",
      "non_goals": "本轮不做顺手重构与额外抽象"
    }
  ]
}
```

### Step 2：落盘契约、自动分波并派发（支持 `--dry-run` 预检与 `--shared-file`）

`dispatch-batch` 会自动在 `<cwd>/.agent-bridge/` 下生成 `batches/<batch_id>/manifest.json`、可选的 `batches/<batch_id>/shared.md`（来自 `spec.shared_context` 或 `--shared-file`）、`batches/<batch_id>/tasks/<task_id>.md`（5 段式契约，含可选长报告落盘路径 `results/<batch_id>/<task_id>.md`）与 `results/<batch_id>/`，按 Least-In-Flight 策略分配给健康账号池，并按每账号 `min(maxConcurrency, 6)`（硬上限 `<= 6`）自动分波派发（每波只发 **1 条**带纯传话筒外框的极简路径指针，由房间内唯一主理人接手并统筹执行或再拆下级子代理）。若某波遇到 `429`/`401`，自动冷却该账号并将该波及后续未发波次整体故障转移到健康账号并按目标账号上限重新分波：

```bash
# 先 dry-run 检查路径、账号分配与每账号分波计划
$CLI dispatch-batch --spec "<spec.json>" --cwd "<cwd>" [--shared-file "<shared.md>"] --dry-run

# 正式派发（可指定 --accounts a,b 或使用全部健康账号）
$CLI dispatch-batch --spec "<spec.json>" --cwd "<cwd>" [--shared-file "<shared.md>"] [--accounts a,b] [--room <room_id>]

# 局部超时/失败/未发送时，仅补跑未完成任务（或用 --tasks 指定单个/多个 task_id），已完成项自动跳过
$CLI retry-batch --batch "<batch_id>" --cwd "<cwd>" [--tasks id1,id2] [--accounts a,b] [--dry-run]
```

### Step 3：非阻塞监听批次原子回执与拒派早停

通过 Claude Code 的 `Monitor`（或后台进程）启动 `watch-batch`：
- 每到达 1 个子任务回执输出 1 行紧凑 JSONL（`event: "task_receipt"`）。
- 默认收齐 `N/N` 回执即输出 `batch_complete`，退出码 `0`，不代表任务都成功。
- 单账号和多账号批次都可给 `watch-batch` 加 `--strict`。使用正式且完整的清单（非 dry-run、非部分派发、无未发送任务），每项使用合法且唯一的字符串 `task_id`；`write_scope` 仅用安全相对路径，不用通配符（如 `*`）、`.`、`..`、绝对路径或含 `.git`、`.secrets`、`.agent-bridge` 的路径，只读填 `[]`。
- 严格校验通过时，`batch_complete` 带 `review_required: true`。遇清单异常，或回执为 `BLOCKED`、`PLAN_DEVIATION`、越界或无通过的验证证据，返回 `batch_failed`、退出码 `1`，分别看 `code` 或 `failures`，原回执保留。
- 启用 `--fallback-chat` 时，除了超时拉取房间消息排错外，还会定期轻检 Dot 聊天记录；若检测到显式拒派/未启动（如“未启动 / 未派发 / 无法执行 / cannot dispatch”）且对应波次尚无回执落盘，立即清理监听并输出 `event: "batch_refused"`、退出码 `1`，避免白等超时。

```bash
$CLI watch-batch --batch "<batch_id>" --cwd "<cwd>" --timeout 1500 --fallback-chat [--strict]
```

## 3. 单任务派单流程

单个独立任务可使用 `dispatch` / `wait`：

1. 将完整 5 段式任务单写入 `<worktree>/.agent-bridge/tasks/<task_id>.md`（目标、写边界、上下文与不变量、验收与验证预算、非目标与原子回执要求）。
2. 启动 `--wait --jsonl` 监听：

```bash
$CLI dispatch \
  --room "<room_id>" \
  --worktree "<worktree>" \
  --task-file "<worktree>/.agent-bridge/tasks/<task_id>.md" \
  --task-id "<task_id>" \
  [--account "<name>"] \
  --wait --jsonl --timeout 1500
```

## 4. 三种协作与审查模式

底层统一走 `dispatch-batch` + `watch-batch`，**写任务带 `write_scope`，只读审查任务固定 `write_scope: []`**：

| 模式 | 流程 | 触发方式 |
| --- | --- | --- |
| **模式 1（默认）** | Astra 写 → **本地 Agent 审** | 核心代码、架构改动、安全/线上相关；或未指定审查方式时的默认模式。 |
| **模式 2（全托管）** | Astra 写 → **新 Astra 审** → 按需回修 | 大批量常规任务。写批次 `batch_complete` 后，总控自动发起第二批全新只读 Review 任务（只给 diff 与目标，不带写代码上下文；多账号时优先派给另一账号）。若审查回执存在可复现真 Bug，自动派修复任务重测；无阻塞问题则直接汇总结论。 |
| **模式 3（独立复审）** | 本地 Agent 写 → **Astra 并发审** | 本地 Agent 改完复杂代码后，按维度（如 `R01` 逻辑正确性、`R02` 并发与安全、`R03` 测试缺口）拆成多条只读任务并发派发，总控复核回执后处理真问题。 |

### 只读 Review 任务契约约束
- `write_scope` 必须为空 `[]`，严禁修改源码或运行破坏性命令。
- 仅报告能给出**精确 `file:line`、具体触发/复现路径与严重级别（`high`/`medium`/`low`）**的真实问题；没有问题时明确返回空发现列表，不输出泛泛风格建议。
- 审查结果直接写入原子回执 JSON（`summary` + `verification` 给出发现清单与核对命令）。

## 5. 本地验收与停机红线

- **模式 1** 收到 `batch_complete` 或 `event: "done"` 后，绝不盲信回执口头声明——总控必须在本地独立运行 `git -C "<cwd>" status`、`git -C "<cwd>" diff` 与任务单要求的编译/测试命令，确认改动严格落在 `write_scope` 内、退出码为 0 且无遗留 `.tmp` 文件。
- **模式 2** 下总控不必逐行通读全部源码，但仍需核对 `git status` 未越界、审查回执无未解 `high` 问题且最终测试通过。

当回执为 `PLAN_DEVIATION`、`BLOCKED`，或收到 `NEEDS_CLARIFICATION`、`batch_refused`、`batch_failed` 时：
- **严禁破坏现场**：不要执行 `git checkout -- .`、`git reset --hard` 或自动提交半成品。
- **计划证伪 / 越界 / 连续 2 次根因修复失败**：核对代码证据，由总控缩小或重写任务单后重新派发，或转由本地处理。
- **破坏性操作 / 数据迁移 / 安全权衡 / 产品取舍**：立即暂停派单，将代码证据与 1–2 个最小选项呈现给用户决策，获批后再继续。
