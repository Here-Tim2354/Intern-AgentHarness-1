# 测试与长时浸泡压测

本文档说明项目的三层测试体系，包含离线确定性测试、真实模型集成测试以及长时浸泡压测的架构、命令和实测基线。

源码位置：`src/simulation/invariants.ts`、`src/simulation/chaos.ts`、`src/simulation/soak.ts`、`tests/`

## 一、测试分层总览

| 测试层级 | 命令 | 规模与验证重点 |
| --- | --- | --- |
| 离线确定性测试 | `pnpm check` | 17 个 Vitest 文件 / 90 条用例 + 1 个 Bun OpenTUI 文件 / 5 条用例（零 API Key）。覆盖解析器、核心循环、Hook、压缩写回、Steering / Follow-up 队列、SQLite 记忆、Dream 整理、`app/` 配置与全量落盘恢复、`pwsh` 安全拦截与进程中止、CJK 安全双协议流式输出、32 并发浸泡和 OpenTUI 宽窄屏、详情展开、Markdown 表格与会话键盘切换 |
| 真实模型集成与工程题 | `pnpm test:live` | 3 个测试文件 / 14 条用例（基于 `deepseek-flash` `high` + Responses API）。覆盖真实天气链、记忆替代、跨重启检索、12KB 截断自纠、算子优化与并发 DAG 调度器 |
| 四轨道长时浸泡引擎 | `pnpm soak` | 支持数秒回归到多小时连续运行（`sim` 或 `live` 模式），验证磁盘重启恢复、内存水位、Token 预算熔断和一致性规则 |

## 二、三类压测目标与验证清单

| 压测维度 | 验证重点 | 对应实现 |
| --- | --- | --- |
| 系统健壮性 | 上游 503 故障回滚后恢复与混沌 Hook 异常隔离，同时核查自动压缩写回防膨胀、SQLite WAL 体积受控和摘要缓存 LRU 上限 | `ChaosLLMClient`、`createFlakyChaosHook`、`createAutoCompactionHook`、`SqliteMemoryStore.checkpoint()` |
| 生命周期安全性 | 运行中并发重入 `chat` / `closeSession` / `deleteSession` / `compactSession` 全部阻断，已关闭会话与待办只读冻结，删档零孤儿分桶与 `.jsonl` 残留，多用户多项目严格隔离 | `verifyRuntimeHealth`、`verifyMessageProtocol`、`tests/stress-soak.test.ts` |
| 真实模型长程工程 | 按小时运行的四轨道浸泡引擎与磁盘重启恢复，配合持续内存磁盘遥测和硬 Token 预算熔断，支持每轮节流以及 `SIGINT` 优雅停机 | `runSoakTest`、`pnpm soak`、`tests/live/stress-live.test.ts`、`tests/live/hard-engineering-live.test.ts` |

## 三、长时浸泡四轨道架构

`runSoakTest` 将总时长切分为 `restartCount + 1` 个运行纪元（epoch）。每个纪元内并行运行四条轨道，纪元边界执行 `runtime.dispose()` 落盘检查点，下一纪元重建实例从磁盘恢复全部会话并做健康核验。

```mermaid
flowchart TB
    START["启动 runSoakTest (sim 或 live)"] --> EPOCH["进入运行纪元 epoch"]
    EPOCH --> RESTORE{"epoch > 0 ?"}
    RESTORE -- 否 --> SEED["创建锚点会话 soak-anchor-1 与多用户隔离记忆"]
    RESTORE -- 是 --> RECOVER["重建 Runtime 从磁盘恢复并执行 verifyRuntimeHealth"]
    SEED --> PAR
    RECOVER --> PAR

    subgraph PAR["并发压测轨道"]
        TA["轨道 A: 长程锚点会话持续推进 + 滚动压缩写回 + 周期 Dream 与 WAL 检查点"]
        TB["轨道 B: 高并发临时会话创建 + 运行态四项越界并发调用 + Steering / Follow-up / Abort"]
        TC["轨道 C: 跨用户记忆越权探针 + 关闭只读冻结核验 + 删除资源与文件回收"]
        TD["轨道 D: 周期采样内存、磁盘、Token 与不变量 -> soak-metrics.jsonl"]
    end

    PAR --> RECALL["末纪元执行锚点回忆核验 (9800 / 7654)"]
    RECALL --> HEALTH["排空后执行 verifyRuntimeHealth 全检"]
    HEALTH --> DISPOSE["runtime.dispose() + SQLite WAL TRUNCATE 检查点"]
    DISPOSE --> NEXT{"还有下一纪元 ?"}
    NEXT -- 是 --> EPOCH
    NEXT -- 否 --> REPORT["输出 SoakTestReport 与遥测文件路径"]
```

## 四、长时运行保护机制

为支撑数小时持续运行，系统在内存边界、协议一致性和后台循环控制上具备五项保护机制：

1. **自动压缩结果写回工作历史**：`BeforeLLMRequestHookResult` 支持 `commitWorkingMessages`，`runCoreLoop` 收到后同步替换工作数组并标记 `historyReplaced`，`SessionManager.finishRun` 据此向 `.jsonl` 写入 `messages_replaced`。超长会话由此保持有界窗口，避免越过阈值后每轮重复压缩。
2. **摘要缓存 LRU 上限**：`createAutoCompactionHook` 为内部 `cachedSummaries` 设置 `maxCachedSessions`（默认 500），控制多小时大量会话轮转时的内存占用。
3. **SQLite WAL 定期收缩**：`SqliteMemoryStore` 提供 `checkpoint()` 执行 `PRAGMA wal_checkpoint(TRUNCATE)`，在 `close()` 与周期性 Dream 整理后自动收缩 WAL 文件。
4. **首步 Steering 抢占基线前置**：`runCoreLoop` 在 `runAgentStart` 之前即锁定 `turnSteerBaseline`，覆盖 `submit()` 返回到首步 LLM 请求之间的微任务窗口。
5. **记忆整理循环步数预算感知**：`runMemoryDreamLoop` 在首轮指令中明确告知 `maxSteps` 上限并引导并行批量读写，确保整理循环在步数预算内收尾总结。

## 五、一致性核验与混沌注入

### 1. 不变量核验器（`src/simulation/invariants.ts`）

- `verifyMessageProtocol(sessionId, messages)`：检查首条必为静态 `system` 消息，检查原生 `assistant(toolCalls)` 与紧随的 `role = 'tool'` 严格 1-to-1 配对，检查零孤立 `tool` 消息，同时确认持久化历史中未混入临时的 `[简要长期记忆]` 注入块。
- `verifyRuntimeHealth(runtime, { sessionsDir, expectNoRunning })`：联合核查 `TodoStore` 1-to-1 一致性与所有活跃会话的消息协议，确认排空后无滞留 `running` 会话，并校验磁盘 `sessionsDir/*.jsonl` 文件与内存会话集合完全一致。

### 2. 混沌注入与硬预算熔断（`src/simulation/chaos.ts`）

- `ChaosLLMClient`：可包裹 `SimulationLLMClient` 或真实 `OpenAIAdapter`，支持按确定性种子注入 503 故障与长尾延迟尖刺，实时统计 `responses` / `chat_completions` 协议命中数与 Token 消耗。达到 `maxTotalTokens` 后抛出 `TokenBudgetExceededError` 触发优雅停机。
- `createFlakyChaosHook`：按指定概率在 `before_llm_request` 和 `after_tool_call` 抛错，验证 `HookRunner` 错误隔离在高并发长跑下不影响主循环。

## 六、运行命令（含多小时真实模型浸泡）

```bash
# 1. 运行离线单测与压力测试套件（包含 tests/stress-soak.test.ts）
pnpm test

# 2. 运行真实模型集成、并发压测与高难度工程开发测试（14 题，Responses API）
pnpm test:live

# 3. 运行离线高速浸泡压测（10 分钟，4 并发，中途 2 次磁盘重启恢复）
pnpm soak -- --mode sim --duration 10m --concurrency 4 --restarts 2 --work-dir ./data/soak-sim

# 4. 运行真实模型多小时浸泡压测（4 小时，2 并发，每轮节流 3 秒，硬预算上限 200 万 Token，每 30 分钟整理记忆）
pnpm soak -- --mode live --duration 4h --concurrency 2 --restarts 3 --turn-delay 3000 --max-tokens 2000000 --dream-every 30m --sample-every 30s --work-dir ./data/soak-live
```

多小时运行期间可随时按 `Ctrl+C`（`SIGINT`），浸泡引擎会等待在途轮次收尾、执行最终健康全检与 SQLite 检查点，再输出完整的 `SoakTestReport` 与 `soak-metrics.jsonl` 遥测文件。

## 七、已实测基线结果

| 压测项 | 模式与规模 | 关键实测指标 |
| --- | --- | --- |
| 离线全量回归（`pnpm check`） | 17 个 Vitest 文件 / 90 条用例 + 1 个 Bun OpenTUI 文件 / 5 条用例（含 32 并发调用与 24 轮滚动压缩，外加混沌回滚和多纪元浸泡） | 全部通过，0 协议异常，0 孤儿文件，0 跨用户泄漏 |
| 离线 CLI 浸泡冒烟（`pnpm soak`） | `sim` 模式 3 秒（4 并发、中途 1 次磁盘重启） | 创建 120 / 销毁 119 会话，拦截 714 次非法操作，完成 171 轮对话，锚点回忆 PASS，堆净增 +4.62 MB |
| 真实模型集成与抗压（`pnpm test:live`） | `deepseek-flash`（`high` 思考，Responses API）12 条用例，含 12KB 日志截断 + 503 自纠重试、双纪元浸泡与多轮项目演进跨重启验收 | 12 / 12 全部通过，100% 命中 Responses API，跨压缩、双次 Steering 与磁盘重启后目标准确召回 |
| 真实模型算子优化（`hard-engineering-live` #1） | 隔离工作区优化 `256×256` GEMM 与数值稳定 Softmax，只读防作弊 `bench.mjs` 独立复跑 | 两次独立实跑均通过，实测加速 **3.32x–4.61x**（`21.38ms -> 6.44ms` / `33.35ms -> 7.24ms`），最大误差 `<= 2.22e-15`，极端 logits 零溢出 |
| 真实模型工程开发（`hard-engineering-live` #2） | 从零实现并发 DAG 调度器（支持环检测与并发信号量，以及失败重试、局部隔离和 AbortSignal），中途 Steering 强插优先级调度需求 | 阶段 1（7/7）与 Steering 变更后阶段 2（8/8）全部通过宿主侧独立 `node --test` 验真，不变量全绿 |
