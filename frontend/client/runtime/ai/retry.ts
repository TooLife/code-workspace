/**
 * @module runtime/ai/retry
 * @description 面向 LLM 网关与幂等 MCP 调用的受控指数退避重试器（Exponential Backoff + Jitter）。
 *
 * 对应《Agent 工程风险与踩坑台账》中的 `[P-20]`（LLM 网关或幂等 MCP 遇到 429/5xx 瞬态抖动直接中断多轮长任务）。
 *
 * 核心设计原则：
 * 1. **精准错误分类**：仅对瞬态可恢复错误重试（HTTP `408` 超时、`429` 限流、`5xx` 服务端抖动，以及底层连接断开/DNS 瞬态失败）；
 *    严禁重试 `400/401/403/404` 等客户端确定性错误，避免浪费时间或触发封禁。
 * 2. **尊重限流与抖动防雪崩**：优先遵循网关 `Retry-After` 响应头（支持秒数与 HTTP-date 两种 RFC 格式，封顶 30s）；
 *    无 `Retry-After` 时采用 `[0.75x, 1.0x]` 有界随机抖动的指数退避，避免多仓并发 Sub-Agent 同步重撞网关形成惊群效应。
 * 3. **严格遵守取消信号与墙钟截止时间**：调用方已 `AbortSignal` 中止时绝不重试且睡眠可瞬时中断；
 *    若退避等待时间 + 最小请求余量（`1_500ms`）将越过 `deadlineMs`，立即放弃重试快速抛出，防止拖穿整体预算。
 * 4. **全链路可观测**：每次退避通过 `onRetry` 回调向调用方和 X-Ray 透视台报告 `P-20_llm_backoff_retry` 护栏事件。
 */

/**
 * 即将触发下一次重试时回调给 `onRetry` 的上下文信息（供透视台 `guardrail_event` 录制）。
 */
export type RetryContext = {
  /** 刚刚失败的尝试序号（从 1 开始，第 1 次失败准备进入第 2 次尝试时 `attempt === 1`）。 */
  attempt: number;
  /** 本次调用允许的最大总尝试次数（等于 `maxRetries + 1`）。 */
  maxAttempts: number;
  /** 即将休眠等待的退避时长（毫秒）。 */
  delayMs: number;
  /** 可选，触发重试的 HTTP 状态码（例如 `429`、`502`、`503`）。 */
  status?: number;
  /** 触发重试的简短原因描述（如 `"HTTP 429"` 或底层网络错误文案）。 */
  reason: string;
  /**
   * 实际采用的退避策略：
   * - `"retry_after"`：遵循了服务端响应头 `Retry-After` 给出的等待时长；
   * - `"exponential_jitter"`：基于 `baseDelayMs * 2^(attempt-1)` 与有界抖动计算得到。
   */
  backoffStrategy: "exponential_jitter" | "retry_after";
};

/**
 * 错误分类器的判定结果，决定本次异常是否允许重试以及建议等待时长。
 */
export type RetryDecision = {
  /** 是否允许进入下一次重试。 */
  retryable: boolean;
  /** 可选，识别到的 HTTP 状态码。 */
  status?: number;
  /** 可选，从 `Retry-After` 解析出的建议等待毫秒数。 */
  retryAfterMs?: number;
  /** 判定依据说明（用于日志、透视台与诊断）。 */
  reason: string;
};

/**
 * `executeWithBackoffRetry()` 的可配置重试策略选项。
 */
export type RetryPolicy = {
  /** 允许的最大重试次数（不含首次尝试），内部硬夹逼在 `[0, 5]` 区间，默认 `2`（最多共 3 次尝试）。 */
  maxRetries?: number;
  /** 第 1 次重试的基础退避时长（毫秒），默认 `500`。 */
  baseDelayMs?: number;
  /** 单次重试等待的硬上限（毫秒），默认 `4_000`。 */
  maxDelayMs?: number;
  /** 可选，调用方整体任务的墙钟截止时间戳（`Date.now()` 毫秒级）；若等待后剩余不足 1.5s 则不再重试。 */
  deadlineMs?: number;
  /** 可选，外部取消信号；触发时立即中止重试与当前休眠。 */
  signal?: AbortSignal;
  /** 可选，自定义错误可重试判定器；未提供时默认使用 `classifyTransientError()`。 */
  shouldRetry?: (error: unknown) => RetryDecision;
  /** 可选，每次确认退避重试前触发的观测钩子。 */
  onRetry?: (context: RetryContext) => void;
  /** 可选，可注入的休眠实现（主要用于单元测试跳过真实等待）；默认使用 `defaultAbortableSleep`。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * 表示收到可分类 HTTP 错误响应（通常是 `408/429/5xx`）的专用异常类。
 * 携带 `status` 与已解析的 `retryAfterMs`，供 `classifyTransientError()` 精确决策。
 */
export class RetryableHttpError extends Error {
  /** 网关返回的 HTTP 状态码。 */
  readonly status: number;
  /** 可选，从响应头 `Retry-After` 解析出的建议等待毫秒数。 */
  readonly retryAfterMs?: number;

  /**
   * 构造可重试 HTTP 异常实例。
   *
   * @param message - 面向排查的完整错误描述（通常包含状态码与网关响应摘录）。
   * @param status - HTTP 响应状态码。
   * @param retryAfterMs - 可选，`parseRetryAfterMs()` 解析后的等待毫秒数。
   */
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = "RetryableHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * 判断 HTTP 状态码是否属于瞬态可重试类别。
 *
 * 规则：
 * - `408 Request Timeout`：服务端等待请求超时，可重试；
 * - `429 Too Many Requests`：触发限流，退避后可重试；
 * - `500 ~ 599`：上游网关或模型推理节点临时故障（如 `502`/`503`/`504`），可重试；
 * - 其余 `4xx`（如 `400` 参数错、`401`/`403` 密钥错、`404` 模型不存在）绝不重试。
 *
 * @param status - HTTP 状态码。
 * @returns 是否允许重试。
 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * 解析 HTTP `Retry-After` 响应头为毫秒等待时长。
 *
 * 兼容 RFC 9110 定义的两种格式：
 * 1. 非负整数/浮点秒数（如 `"2"`、`"1.5"`）：转换为毫秒并封顶至 `30_000ms`；
 * 2. HTTP-date 绝对时间（如 `"Wed, 21 Oct 2026 07:28:00 GMT"`）：计算距当前时刻差值，仅正值有效并封顶至 `30_000ms`。
 *
 * 为什么要做 `30_000ms` 硬封顶：
 * - 防止异常代理返回极长等待时间（如数小时）把本机 Agent 任务永久挂死。
 *
 * @param headerValue - 响应头 `Retry-After` 原始值。
 * @returns 有效等待毫秒数；缺失或无法解析时返回 `undefined`。
 */
export function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  // 格式 1：相对延迟秒数（delay-seconds）
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.round(seconds * 1000));
  }

  // 格式 2：绝对时间戳（HTTP-date）
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(30_000, delta);
  }
  return undefined;
}

/**
 * 常见 Node.js `fetch` / Undici 底层瞬态网络故障特征正则。
 * 覆盖连接被重置、超时、拒绝连接、DNS 临时失败、对端提前关闭 Socket 等非业务性网络抖动。
 */
const TRANSIENT_ERROR_PATTERN =
  /(?:fetch failed|econnreset|etimedout|econnrefused|eai_again|socket hang up|network\s*error|und_err_socket|other side closed|temporarily unavailable)/i;

/**
 * 默认异常分类器：判断捕获到的异常是否属于瞬态可重试故障。
 *
 * 判定顺序：
 * 1. 若调用方外部 `signal` 已被中止：直接返回 `retryable: false`（绝不违背用户取消意愿）；
 * 2. 若为 `RetryableHttpError`：按 `isRetryableHttpStatus(status)` 精确判定并透传 `retryAfterMs`；
 * 3. 若为普通 `Error`：再次拦截由外部中止引起的 `AbortError`，随后拼接 `name + message + cause` 匹配瞬态网络故障模式；
 * 4. 其余一切未知异常默认视为不可重试（Fail-Fast），防止隐藏编程缺陷。
 *
 * @param error - 捕获到的异常对象。
 * @param signal - 可选，调用方传入的外部取消信号。
 * @returns 结构化重试判定结果。
 */
export function classifyTransientError(error: unknown, signal?: AbortSignal): RetryDecision {
  // 最高优先级：一旦外部调用方已取消（如前端关闭 SSE），立即停止重试
  if (signal?.aborted) {
    return { retryable: false, reason: "aborted_by_caller" };
  }
  if (error instanceof RetryableHttpError) {
    return {
      retryable: isRetryableHttpStatus(error.status),
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      reason: `HTTP ${error.status}`,
    };
  }
  if (error instanceof Error) {
    if (error.name === "AbortError" && signal?.aborted) {
      return { retryable: false, reason: "aborted_by_caller" };
    }
    // Node.js 原生 fetch（Undici）常将真实错误（如 ECONNRESET / UND_ERR_SOCKET）包在 `error.cause` 中，
    // 因此必须把 `error.cause` 拼进来一起检测，否则会漏判网络抖动。
    const causeMsg =
      error.cause instanceof Error
        ? error.cause.message
        : typeof error.cause === "string"
          ? error.cause
          : "";
    const combined = `${error.name} ${error.message} ${causeMsg}`;
    if (TRANSIENT_ERROR_PATTERN.test(combined)) {
      return { retryable: true, reason: error.message || "transient_network_error" };
    }
  }
  return {
    retryable: false,
    reason: error instanceof Error ? error.message : "non_retryable_error",
  };
}

/**
 * 支持 `AbortSignal` 实时中断的 Promise 休眠函数。
 *
 * 内存与生命周期安全：
 * - 定时器正常到期时会主动 `removeEventListener("abort", onAbort)` 解除监听，防止长生命周期共享 `signal` 产生监听器泄漏；
 * - 休眠期间若 `signal` 触发中止，立即 `clearTimeout` 并以取消原因 reject，不空等完整退避周期。
 *
 * @param ms - 休眠毫秒数（小于等于 0 时立即 resolve）。
 * @param signal - 可选的取消信号。
 * @returns 休眠完成的 Promise；被取消时 reject。
 */
export function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("任务已取消"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("任务已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 计算单次重试的实际退避等待时长（毫秒）与所选策略。
 *
 * 计算逻辑：
 * - 若服务端给出了有效的 `retryAfterMs`：优先采用之，并夹逼到 `[10ms, maxDelayMs]`；
 * - 否则计算指数退避 `min(maxDelayMs, baseDelayMs * 2^(attempt - 1))`，
 *   再乘以 `[0.75, 1.0)` 范围内的有界随机抖动系数：
 *   相比 `[0, 1]` 全量随机抖动，有界抖动既能打散多仓并发 Worker 的同步重试尖峰，又避免抖动过小导致立刻再次撞上限流窗口。
 *
 * @param attempt - 当前失败的尝试次数（1 表示第 1 次失败）。
 * @param baseDelayMs - 基础退避毫秒数。
 * @param maxDelayMs - 单次最大退避毫秒数。
 * @param retryAfterMs - 可选，服务端 `Retry-After` 建议等待毫秒数。
 * @returns 计算得到的等待毫秒数与策略标签。
 */
export function computeExponentialBackoffDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
): { delayMs: number; strategy: "exponential_jitter" | "retry_after" } {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return { delayMs: Math.min(maxDelayMs, Math.max(10, retryAfterMs)), strategy: "retry_after" };
  }
  const exp = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(maxDelayMs, exp);
  // 有界随机抖动区间 [0.75x, 1.0x]，兼顾退避确定性与并发错峰
  const jitterFactor = 0.75 + Math.random() * 0.25;
  return {
    delayMs: Math.max(1, Math.round(capped * jitterFactor)),
    strategy: "exponential_jitter",
  };
}

/**
 * 以「指数退避 + 有界抖动」策略执行受控异步操作（如单轮 LLM HTTP 请求或幂等 MCP 调用）。
 *
 * 执行不变量（对应 `[P-20]`）：
 * - 绝不重试非瞬态 4xx 客户端错误或已被 `AbortSignal` 取消的操作；
 * - 每次重试前检查 `deadlineMs`：若 `Date.now() + delayMs + 1_500 >= deadlineMs`，说明等完退避后已不足以完成一次完整网络往返，
 *   立即抛出原始错误而非无效空等；
 * - 重试次数硬上限封顶为 `5`（总计最多 6 次尝试），避免错误配置导致无限重试风暴。
 *
 * @template T - 异步操作的返回值类型。
 * @param operation - 接收当前尝试序号 `attempt`（从 1 开始）的异步执行体。
 * @param policy - 可选的重试策略配置。
 * @returns 操作成功后的返回值以及实际消耗的尝试次数 `attempts`。
 * @throws 当不可重试、达到重试上限、触发取消信号或超出 `deadlineMs` 时，抛出最后一次捕获的异常。
 */
export async function executeWithBackoffRetry<T>(
  operation: (attempt: number) => Promise<T>,
  policy: RetryPolicy = {},
): Promise<{ value: T; attempts: number }> {
  // 对参数做安全边界归一化，防止外部传入负数或极大值
  const maxRetries = Math.max(0, Math.min(5, policy.maxRetries ?? 2));
  const maxAttempts = maxRetries + 1;
  const baseDelayMs = Math.max(1, policy.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(baseDelayMs, policy.maxDelayMs ?? 4_000);
  const sleep = policy.sleep ?? defaultAbortableSleep;
  const shouldRetry =
    policy.shouldRetry ?? ((err: unknown) => classifyTransientError(err, policy.signal));

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // 每次发起尝试前优先检查取消信号，确保已中止的任务不会再发任何上游请求
    if (policy.signal?.aborted) {
      throw policy.signal.reason instanceof Error ? policy.signal.reason : new Error("任务已取消");
    }
    try {
      const value = await operation(attempt);
      return { value, attempts: attempt };
    } catch (error) {
      lastError = error;
      // 已用尽全部允许尝试次数，直接向上抛出原始异常
      if (attempt >= maxAttempts) throw error;
      const decision = shouldRetry(error);
      if (!decision.retryable) throw error;

      const { delayMs, strategy } = computeExponentialBackoffDelayMs(
        attempt,
        baseDelayMs,
        maxDelayMs,
        decision.retryAfterMs,
      );
      // 预留 1.5s 最小网络往返余量：如果退避结束后距离整体 deadline 不足 1.5s，宁可快速失败也不再空等
      if (policy.deadlineMs !== undefined && Date.now() + delayMs + 1_500 >= policy.deadlineMs) {
        throw error;
      }
      // 通知调用方（通常写入 X-Ray 飞行记录仪 P-20_llm_backoff_retry 护栏事件）
      policy.onRetry?.({
        attempt,
        maxAttempts,
        delayMs,
        ...(decision.status === undefined ? {} : { status: decision.status }),
        reason: decision.reason,
        backoffStrategy: strategy,
      });
      await sleep(delayMs, policy.signal);
    }
  }
  throw lastError;
}
