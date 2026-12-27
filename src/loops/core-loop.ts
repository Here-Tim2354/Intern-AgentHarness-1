import { type HookRegistry, HookRunner } from '../hooks/runner.js';
import { parseModelOutput } from '../llm/parser.js';
import type { ToolRegistry } from '../tools/registry.js';
import { TraceLogger, type TraceSink } from '../trace/logger.js';
import type {
  AgentRunResult,
  AgentStreamSink,
  AssistantMessage,
  LLMClient,
  LoopQueueBridge,
  Message,
  RawLLMResponse,
  ToolCall,
  ToolResult,
  UserMessage,
} from '../types/index.js';
import { DEFAULT_SYSTEM_PROMPT } from './prompts.js';

export const CORE_LOOP_NAME = 'core';

export interface CoreLoopParams {
  sessionId?: string;
  userId?: string;
  projectPath?: string;
  messages?: readonly Message[];
  userInput: string;
  llm: LLMClient;
  registry: ToolRegistry;
  systemPrompt?: string;
  maxSteps?: number;
  temperature?: number;
  signal?: AbortSignal;
  hooks?: HookRegistry;
  queues?: LoopQueueBridge;
  onTrace?: TraceSink;
  /** 可选流式事件回调；配置且 llm.stream 可用时自动启用流式输出 */
  onStream?: AgentStreamSink;
}

export function createInitialMessages(systemPrompt = DEFAULT_SYSTEM_PROMPT): Message[] {
  return [{ role: 'system', content: systemPrompt }];
}

function formatFallbackObservations(results: ToolResult[]): string {
  return results
    .map((r) => `[Observation][tool=${r.toolName}][ok=${r.ok}]\n${r.content}`)
    .join('\n\n');
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'AbortError' || err.message.includes('aborted') || err.message.includes('取消')
  );
}

/**
 * 结合外部取消信号与 CST-Pilot 风格的 SteeringPreemptHandle，
 * 在 LLM 请求或长耗时工具执行期间实现即时强打断。
 */
async function raceWithPreempt<T>(
  task: (stepSignal: AbortSignal) => Promise<T>,
  options: {
    externalSignal?: AbortSignal;
    queues?: LoopQueueBridge;
    steerBaseline?: number;
  },
): Promise<{ kind: 'ok'; value: T } | { kind: 'steered' } | { kind: 'aborted' }> {
  const { externalSignal, queues, steerBaseline } = options;
  const preempt = queues?.steeringPreempt;

  if (externalSignal?.aborted) {
    return { kind: 'aborted' };
  }
  if (preempt && steerBaseline !== undefined && preempt.hasNewSince(steerBaseline)) {
    return { kind: 'steered' };
  }

  const stepController = new AbortController();
  const onExternalAbort = () => stepController.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const taskPromise = task(stepController.signal);
  const racers: Promise<'task' | 'steered' | 'aborted'>[] = [
    taskPromise.then(
      () => 'task',
      () => 'task',
    ),
  ];

  if (externalSignal) {
    racers.push(
      new Promise<'aborted'>((resolve) => {
        if (externalSignal.aborted) {
          resolve('aborted');
          return;
        }
        externalSignal.addEventListener('abort', () => resolve('aborted'), { once: true });
      }),
    );
  }

  if (preempt && steerBaseline !== undefined) {
    racers.push(
      preempt.waitForNewSince(steerBaseline, stepController.signal).then(() => {
        if (preempt.hasNewSince(steerBaseline)) {
          stepController.abort();
          return 'steered' as const;
        }
        return 'task' as const;
      }),
    );
  }

  try {
    const winner = await Promise.race(racers);
    if (winner === 'steered') {
      stepController.abort();
      // 静默吞掉已放弃任务的后续 rejection，防止 UnhandledPromiseRejection
      void taskPromise.catch(() => {});
      return { kind: 'steered' };
    }
    if (winner === 'aborted' || externalSignal?.aborted) {
      stepController.abort();
      void taskPromise.catch(() => {});
      return { kind: 'aborted' };
    }

    const value = await taskPromise;
    // 任务刚好返回瞬间若已有新 steering 入队，同样优先转向
    if (preempt && steerBaseline !== undefined && preempt.hasNewSince(steerBaseline)) {
      return { kind: 'steered' };
    }
    return { kind: 'ok', value };
  } catch (err) {
    if (preempt && steerBaseline !== undefined && preempt.hasNewSince(steerBaseline)) {
      return { kind: 'steered' };
    }
    if (externalSignal?.aborted || isAbortError(err)) {
      return { kind: 'aborted' };
    }
    throw err;
  } finally {
    stepController.abort();
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function buildSkippedToolResult(call: ToolCall): ToolResult {
  const error = 'Tool call was skipped because the user sent a new steering instruction.';
  return {
    toolCallId: call.id,
    toolName: call.name || 'unknown',
    ok: false,
    error,
    content: JSON.stringify({ error }),
    durationMs: 0,
  };
}

/**
 * 无状态主对话循环（ReAct Loop）。
 * - 暴露 8 个明确时机供独立纯代码 Hook 系统挂载（类似 Pi）
 * - 支持外层 Follow-up 排队 + 内层 CST-Pilot 风格强打断 Steering
 * - 不原地修改传入的 messages，返回完整 messages 与本轮增量 newMessages
 */
export async function runCoreLoop(params: CoreLoopParams): Promise<AgentRunResult> {
  const sessionId = params.sessionId ?? 'default';
  const userId = params.userId ?? 'default';
  const projectPath = params.projectPath;
  const maxSteps = params.maxSteps ?? 8;
  const logger = new TraceLogger(params.onTrace, CORE_LOOP_NAME);
  const hookRunner = new HookRunner(params.hooks, logger);

  const baseMessages: Message[] =
    params.messages && params.messages.length > 0
      ? params.messages.map((m) => ({ ...m }))
      : createInitialMessages(params.systemPrompt);

  const working: Message[] = [...baseMessages];
  const turnStartIndex = working.length;
  let historyReplaced = false;
  const toolDefinitions = params.registry.getDefinitions();

  let pendingMessages: UserMessage[] = [{ role: 'user', content: params.userInput }];
  let executedSteps = 0;
  let lastAnswer = '';
  let finalStatus: AgentRunResult['status'] = 'completed';
  // 在 runAgentStart 之前即锁定 steering epoch 基线，消除 submit 后到首步 LLM 请求之间的微任务抢占盲区
  let turnSteerBaseline = params.queues?.steeringPreempt?.currentEpoch();

  logger.record(sessionId, 0, 'run_start', {
    inputLength: params.userInput.length,
    historyMessages: working.length,
  });

  await hookRunner.runAgentStart({
    sessionId,
    userId,
    projectPath,
    loopName: CORE_LOOP_NAME,
    step: 0,
    signal: params.signal,
    userInput: params.userInput,
    messages: working,
  });

  try {
    // 外层循环：当前任务彻底结束后，检查并消费 Follow-up 排队消息
    outer: while (true) {
      let hasMoreToolCalls = true;

      // 内层循环：处理本轮工具调用链与高优先级 Steering 强打断消息
      while (hasMoreToolCalls || pendingMessages.length > 0) {
        if (params.signal?.aborted) {
          finalStatus = 'aborted';
          lastAnswer = '本次执行已被取消。';
          break outer;
        }

        if (executedSteps >= maxSteps) {
          const stopAnswer = `已达到最大执行轮次上限（${maxSteps} 轮），流程已安全中止。请缩小任务范围或继续追问。`;
          working.push({ role: 'assistant', content: stopAnswer });
          logger.record(sessionId, executedSteps, 'max_steps_reached', { maxSteps });
          finalStatus = 'max_steps_exceeded';
          lastAnswer = stopAnswer;
          break outer;
        }

        executedSteps += 1;
        const step = executedSteps;

        // 1. 时机: turn_start（合并待投递消息并允许纯代码 Hook 附加消息）
        logger.record(sessionId, step, 'turn_start', {
          pendingCount: pendingMessages.length,
        });
        const hookAppended = await hookRunner.runTurnStart({
          sessionId,
          userId,
          projectPath,
          loopName: CORE_LOOP_NAME,
          step,
          signal: params.signal,
          messages: working,
          pendingMessages,
        });

        for (const msg of [...pendingMessages, ...hookAppended]) {
          working.push(msg);
        }
        pendingMessages = [];

        // 2. 时机: before_llm_request（纯代码 Hook 执行上下文裁剪、压缩、提示词/记忆注入）
        const beforeReq = await hookRunner.runBeforeLLMRequestDetailed({
          sessionId,
          userId,
          projectPath,
          loopName: CORE_LOOP_NAME,
          step,
          signal: params.signal,
          messages: working,
          tools: toolDefinitions,
        });
        if (beforeReq.committedWorkingMessages) {
          working.splice(0, working.length, ...beforeReq.committedWorkingMessages);
          historyReplaced = true;
        }
        const requestMessages = beforeReq.requestMessages;

        logger.record(sessionId, step, 'llm_request', {
          messageCount: requestMessages.length,
          toolCount: toolDefinitions.length,
        });

        const llmStart = Date.now();
        const useStream = Boolean(params.onStream && typeof params.llm.stream === 'function');
        if (useStream) {
          params.onStream?.({ type: 'start', sessionId, step });
        }
        const llmRace = await raceWithPreempt<RawLLMResponse>(
          (stepSignal) => {
            const req = {
              messages: requestMessages,
              tools: toolDefinitions,
              temperature: params.temperature,
              signal: stepSignal,
            };
            if (useStream && params.llm.stream) {
              return params.llm.stream(req, (event) => {
                if (stepSignal.aborted) return;
                if (event.type === 'text_delta') {
                  params.onStream?.({
                    type: 'text_delta',
                    sessionId,
                    step,
                    delta: event.delta,
                  });
                } else {
                  params.onStream?.({
                    type: 'reasoning_delta',
                    sessionId,
                    step,
                    delta: event.delta,
                  });
                }
              });
            }
            return params.llm.chat(req);
          },
          {
            externalSignal: params.signal,
            queues: params.queues,
            steerBaseline: turnSteerBaseline,
          },
        );
        const llmDurationMs = Date.now() - llmStart;

        if (llmRace.kind === 'aborted') {
          if (useStream) {
            params.onStream?.({ type: 'reset', sessionId, step, reason: 'aborted' });
          }
          finalStatus = 'aborted';
          lastAnswer = '本次执行已被取消。';
          break outer;
        }

        // 抢占点 A: LLM 响应期间被新 Steering 强打断（参照 CST-Pilot 干净写入 steered 标记并立刻转向）
        if (llmRace.kind === 'steered') {
          if (useStream) {
            params.onStream?.({ type: 'reset', sessionId, step, reason: 'steered' });
          }
          const steeredAssistant: AssistantMessage = {
            role: 'assistant',
            content: '（已转向新指令）',
            steered: true,
          };
          working.push(steeredAssistant);
          logger.record(sessionId, step, 'steered', { phase: 'llm_request' }, llmDurationMs);
          await hookRunner.runTurnEnd({
            sessionId,
            userId,
            projectPath,
            loopName: CORE_LOOP_NAME,
            step,
            signal: params.signal,
            assistantMessage: steeredAssistant,
            toolResults: [],
            messages: working,
          });
          logger.record(sessionId, step, 'turn_end', { steered: true, toolResultCount: 0 });
          hasMoreToolCalls = false;
          turnSteerBaseline = params.queues?.steeringPreempt?.currentEpoch();
          pendingMessages = (await params.queues?.drainSteering?.()) ?? [];
          continue;
        }

        const rawResponse = llmRace.value;
        const initialParsed = parseModelOutput(rawResponse);

        // 3. 时机: after_llm_response
        const parsed = await hookRunner.runAfterLLMResponse({
          sessionId,
          userId,
          projectPath,
          loopName: CORE_LOOP_NAME,
          step,
          signal: params.signal,
          raw: rawResponse,
          parsed: initialParsed,
        });

        logger.record(
          sessionId,
          step,
          'llm_response',
          {
            api: rawResponse.api,
            kind: parsed.kind,
            protocol: parsed.kind === 'tool_call' ? parsed.protocol : 'text',
            hasThought: Boolean(parsed.thought),
            toolCallCount: parsed.kind === 'tool_call' ? parsed.toolCalls.length : 0,
            usage: rawResponse.usage,
          },
          llmDurationMs,
        );

        // 分支 A: 模型给出最终答案
        if (parsed.kind === 'final_answer') {
          if (useStream) {
            params.onStream?.({ type: 'end', sessionId, step, status: 'completed' });
          }
          const assistantMsg: AssistantMessage = {
            role: 'assistant',
            content: parsed.answer,
            thought: parsed.thought,
            reasoningItems: parsed.reasoningItems,
          };
          working.push(assistantMsg);
          lastAnswer = parsed.answer;
          hasMoreToolCalls = false;

          const turnEndRes = await hookRunner.runTurnEnd({
            sessionId,
            userId,
            projectPath,
            loopName: CORE_LOOP_NAME,
            step,
            signal: params.signal,
            assistantMessage: assistantMsg,
            toolResults: [],
            messages: working,
          });
          logger.record(sessionId, step, 'turn_end', {
            kind: 'final_answer',
            action: turnEndRes.action,
          });

          if (turnEndRes.action === 'end') {
            break outer;
          }

          turnSteerBaseline = params.queues?.steeringPreempt?.currentEpoch();
          pendingMessages = (await params.queues?.drainSteering?.()) ?? [];
          if (turnEndRes.action === 'continue' && pendingMessages.length === 0) {
            hasMoreToolCalls = true;
          }
          continue;
        }

        // 分支 B: 模型请求工具调用
        if (useStream) {
          params.onStream?.({ type: 'reset', sessionId, step, reason: 'tool_call' });
          params.onStream?.({ type: 'end', sessionId, step, status: 'tool_call' });
        }
        const assistantActionMsg: AssistantMessage = {
          role: 'assistant',
          content: parsed.content ?? null,
          thought: parsed.thought,
          reasoningItems: parsed.reasoningItems,
          toolCalls: parsed.toolCalls,
          protocol: parsed.protocol,
        };
        working.push(assistantActionMsg);

        const toolResults: ToolResult[] = [];
        let steeredDuringTools = false;

        for (let idx = 0; idx < parsed.toolCalls.length; idx += 1) {
          const rawCall = parsed.toolCalls[idx]!;

          // 抢占点 B: 已被 Steering 强打断，跳过剩余未执行工具并补齐合法 tool_result
          if (
            steeredDuringTools ||
            (params.queues?.steeringPreempt &&
              turnSteerBaseline !== undefined &&
              params.queues.steeringPreempt.hasNewSince(turnSteerBaseline))
          ) {
            steeredDuringTools = true;
            const skipped = buildSkippedToolResult(rawCall);
            toolResults.push(skipped);
            logger.record(sessionId, step, 'tool_result', {
              toolCallId: skipped.toolCallId,
              toolName: skipped.toolName,
              ok: false,
              skippedBySteering: true,
              error: skipped.error,
              outputPreview: skipped.content.slice(0, 200),
            });
            continue;
          }

          // 4. 时机: before_tool_call（纯代码 Hook 可阻断或改写参数）
          const beforeTool = await hookRunner.runBeforeToolCall({
            sessionId,
            userId,
            projectPath,
            loopName: CORE_LOOP_NAME,
            step,
            signal: params.signal,
            call: rawCall,
          });

          const effectiveCall: ToolCall = beforeTool.arguments
            ? {
                ...rawCall,
                arguments: beforeTool.arguments,
                rawArguments: JSON.stringify(beforeTool.arguments),
              }
            : rawCall;

          logger.record(sessionId, step, 'tool_call', {
            toolCallId: effectiveCall.id,
            toolName: effectiveCall.name,
            arguments: effectiveCall.arguments,
            parseError: effectiveCall.parseError,
            blocked: Boolean(beforeTool.block),
          });

          let rawResult: ToolResult;
          if (beforeTool.block) {
            const reason = beforeTool.blockReason ?? `工具 "${effectiveCall.name}" 已被拦截`;
            rawResult = {
              toolCallId: effectiveCall.id,
              toolName: effectiveCall.name,
              ok: false,
              error: reason,
              content: JSON.stringify({ error: reason }),
              durationMs: 0,
            };
          } else {
            const toolRace = await raceWithPreempt<ToolResult>(
              (stepSignal) =>
                params.registry.execute(effectiveCall, {
                  sessionId,
                  userId,
                  projectPath,
                  step,
                  signal: stepSignal,
                }),
              {
                externalSignal: params.signal,
                queues: params.queues,
                steerBaseline: turnSteerBaseline,
              },
            );

            if (toolRace.kind === 'aborted') {
              finalStatus = 'aborted';
              lastAnswer = '本次执行已被取消。';
              break outer;
            }

            if (toolRace.kind === 'steered') {
              steeredDuringTools = true;
              const error =
                'Tool call was interrupted because the user sent a new steering instruction.';
              rawResult = {
                toolCallId: effectiveCall.id,
                toolName: effectiveCall.name,
                ok: false,
                error,
                content: JSON.stringify({ error }),
                durationMs: 0,
              };
              logger.record(sessionId, step, 'steered', {
                phase: 'tool_execution',
                toolName: effectiveCall.name,
              });
            } else {
              rawResult = toolRace.value;
            }
          }

          // 5. 时机: after_tool_call（纯代码 Hook 可截断输出或改写结果）
          const finalResult = await hookRunner.runAfterToolCall({
            sessionId,
            userId,
            projectPath,
            loopName: CORE_LOOP_NAME,
            step,
            signal: params.signal,
            call: effectiveCall,
            result: rawResult,
          });
          toolResults.push(finalResult);

          logger.record(
            sessionId,
            step,
            'tool_result',
            {
              toolCallId: finalResult.toolCallId,
              toolName: finalResult.toolName,
              ok: finalResult.ok,
              error: finalResult.error,
              outputPreview: finalResult.content.slice(0, 200),
            },
            finalResult.durationMs,
          );
        }

        // 按协议回注 Observation，保障原生 1-to-1 配对或文本兜底合法性
        if (parsed.protocol === 'native') {
          for (const result of toolResults) {
            working.push({
              role: 'tool',
              toolCallId: result.toolCallId,
              toolName: result.toolName,
              content: result.content,
              isError: !result.ok,
            });
          }
        } else {
          working.push({
            role: 'user',
            content: formatFallbackObservations(toolResults),
          });
        }

        // 6. 时机: turn_end
        const turnEndRes = await hookRunner.runTurnEnd({
          sessionId,
          userId,
          projectPath,
          loopName: CORE_LOOP_NAME,
          step,
          signal: params.signal,
          assistantMessage: assistantActionMsg,
          toolResults,
          messages: working,
        });
        logger.record(sessionId, step, 'turn_end', {
          kind: 'tool_call',
          toolResultCount: toolResults.length,
          steeredDuringTools,
          action: turnEndRes.action,
        });

        if (turnEndRes.action === 'end') {
          break outer;
        }

        turnSteerBaseline = params.queues?.steeringPreempt?.currentEpoch();
        pendingMessages = (await params.queues?.drainSteering?.()) ?? [];
        hasMoreToolCalls = !steeredDuringTools;
      }

      // 7. 外层排队检查：当前轮次自然结束后，消费 Follow-up 队列继续推进
      turnSteerBaseline = params.queues?.steeringPreempt?.currentEpoch();
      const followUps = (await params.queues?.drainFollowUp?.()) ?? [];
      if (followUps.length > 0) {
        logger.record(sessionId, executedSteps, 'follow_up_dequeued', {
          count: followUps.length,
        });
        pendingMessages = followUps;
        continue;
      }

      break;
    }

    if (finalStatus === 'completed') {
      logger.record(sessionId, executedSteps, 'run_complete', {
        status: finalStatus,
        answerLength: lastAnswer.length,
      });
    }

    const committedMessages = finalStatus === 'aborted' ? baseMessages : working;
    const newMessages =
      finalStatus === 'aborted'
        ? []
        : historyReplaced
          ? working.slice(1)
          : working.slice(turnStartIndex);

    await hookRunner.runAgentEnd({
      sessionId,
      userId,
      projectPath,
      loopName: CORE_LOOP_NAME,
      step: executedSteps,
      signal: params.signal,
      status: finalStatus,
      messages: committedMessages,
      newMessages,
    });

    return {
      status: finalStatus,
      answer: lastAnswer,
      steps: executedSteps,
      sessionId,
      loopName: CORE_LOOP_NAME,
      messages: committedMessages,
      newMessages,
      ...(historyReplaced ? { historyReplaced: true } : {}),
      traces: logger.getEvents(),
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (params.onStream) {
      params.onStream({ type: 'reset', sessionId, step: executedSteps, reason: 'error' });
    }
    logger.record(sessionId, executedSteps, 'error', { message: errorMessage });

    await hookRunner.runAgentEnd({
      sessionId,
      userId,
      projectPath,
      loopName: CORE_LOOP_NAME,
      step: executedSteps,
      signal: params.signal,
      status: 'error',
      messages: baseMessages,
      newMessages: [],
      error: errorMessage,
    });

    return {
      status: 'error',
      answer: `执行失败：${errorMessage}`,
      steps: executedSteps,
      sessionId,
      loopName: CORE_LOOP_NAME,
      messages: baseMessages,
      newMessages: [],
      traces: logger.getEvents(),
      error: errorMessage,
    };
  }
}
