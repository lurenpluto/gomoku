import { createHash } from "node:crypto";
import type { buckyos } from "./sdk.ts";
import { pine, type Room } from "./game.ts";
import { modelInfo } from "./models.ts";
import { type Loop, runPine } from "./xllm.ts";
import { shortlist } from "./tactics.ts";

export { shortlist };

export type Client = ReturnType<typeof buckyos.getAiccClient>;
export type Chat = (
  request: Parameters<
    Client["helperLlmChat"] | Client["chatCompletionsCreate"]
  >[0],
) => ReturnType<Client["helperLlmChat"]>;
export const chatRoute = {
  logical_model: "llm.chat",
  requirements: { json_schema: true },
  disable: { web_search: true },
} as const;
export const outputLimit = 192;
export type Target = { exact: string } | {
  group: string;
  tag: string;
  routeMs: number;
  planned: string;
};

export function selection(target?: Target) {
  if (!target) return {};
  if ("exact" in target) {
    const item = modelInfo(target.exact);
    return { requested: item?.model, requestedProvider: item?.providerTag };
  }
  const item = modelInfo(target.planned);
  return {
    groupTag: target.tag,
    routeMs: target.routeMs,
    planned: item?.model,
    plannedProvider: item?.providerTag,
  };
}

const intentions = ["进攻", "防守", "连接", "牵制", "布局"];
export type Call = {
  reason?: string;
  callMs?: number;
  model?: string;
  providerTag?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
};

export type Decision = Call & {
  source: "aicc" | "tactic" | "local" | "fallback";
  autoTactics?: false;
  loop?: Loop;
  requested?: string;
  requestedProvider?: string;
  groupTag?: string;
  planned?: string;
  plannedProvider?: string;
  routeMs?: number;
  intent?: string;
};

function request(
  room: Room,
  choices: number[],
  target?: Target,
): Parameters<Chat>[0] {
  return {
    ...(target && "exact" in target
      ? { exact_model: target.exact, web_search: false }
      : {
        ...chatRoute,
        ...(target && { route_group: target.group }),
      }),
    execution_mode: "immediate",
    idempotency_key: createHash("sha256").update(
      "gomoku:" + room.id + ":" + room.revision,
    ).digest("hex"),
    max_output_tokens: outputLimit,
    messages: [{
      role: "user",
      content: [{
        type: "text",
        text:
          "15×15 自由五子棋，黑先白后，五连或长连获胜。你执白。moves 是交替落子历史，位置编号为 15*y+x，左上角为 0。从 choices 选一处，给棋友一个公开的棋招标签。只输出 JSON，point 为落点整数，intent 从进攻、防守、连接、牵制、布局中选一个。\n" +
          JSON.stringify({ moves: room.moves, choices }),
      }],
    }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "gomoku_move",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["point", "intent"],
          properties: {
            point: { type: "integer", enum: choices },
            intent: { type: "string", enum: intentions },
          },
        },
      },
    },
  };
}

const knownErrors = new Set([
  "no_provider_available",
  "no_candidate_model",
  "invalid_model_name",
  "provider_start_failed",
  "provider_error",
  "unsupported_operation",
  "unsupported_execution_mode",
  "context_length_exceeded",
  "schema_validation_failed",
  "policy_denied",
  "budget_exceeded",
  "quota_exhausted",
  "credit_insufficient",
  "quota_unavailable",
  "resource_not_permitted",
  "attribution_unavailable",
  "transport",
  "http_error",
  "timeout",
  "invalid_request",
  "idempotency_conflict",
  "cancelled",
  "internal_error",
  "NoPermission",
]);

function reason(error: unknown) {
  type Failure = { code?: string; details?: { reason?: string } };
  const e = error as Failure & { data?: Failure };
  const code = e?.data?.code ?? e?.code;
  if (
    code === "resource_not_permitted" &&
    (e?.data?.details ?? e?.details)?.reason === "unpriced"
  ) return "unpriced";
  return code && knownErrors.has(code) ? code : "rpc_error";
}

function count(value?: number) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export type Choice = { point: number; ai: Decision };

async function measured(chat: Chat, input: Parameters<Chat>[0], ai: Call) {
  const start = performance.now();
  try {
    const result = await chat(input);
    const usage = result.usage;
    ai.inputTokens = count(usage?.input_tokens);
    ai.outputTokens = count(usage?.output_tokens);
    ai.reasoningTokens = count(usage?.reasoning_tokens);
    ai.totalTokens = count(usage?.total_tokens) ??
      (ai.inputTokens !== undefined && ai.outputTokens !== undefined
        ? ai.inputTokens + ai.outputTokens
        : undefined);
    Object.assign(ai, modelInfo(result.route_trace?.final_model));
    if (result.status !== "succeeded") {
      ai.reason = result.status === "running"
        ? "running"
        : reason(result.error);
    }
    return result;
  } catch (error) {
    ai.reason = reason(error);
    throw error;
  } finally {
    ai.callMs = Math.round((performance.now() - start) * 100) / 100;
  }
}

function summarize(ai: Decision, loop: Loop) {
  ai.loop = structuredClone(loop);
  const last = loop.calls.at(-1);
  ai.model = last?.model;
  ai.providerTag = last?.providerTag;
  for (const key of ["inputTokens", "outputTokens", "reasoningTokens", "totalTokens"] as const) {
    const known = loop.calls.flatMap((call) => call[key] ?? []);
    if (known.length) ai[key] = known.reduce((sum, n) => sum + n, 0);
  }
}

async function ask(
  room: Room, chat: Chat, choices: number[], start: number, target?: Target,
  loop?: Loop, signal?: AbortSignal,
): Promise<Choice> {
  const point = choices[0];
  const ai: Decision = { source: "fallback" };
  try {
    const input = request(room, choices, target);
    let text: string | undefined;
    if (loop) {
      text = await runPine(input, room.moves, choices, (q) => {
        const call: Call = {};
        loop.calls.push(call);
        return measured(chat, q, call);
      }, loop, signal!);
    } else {
      const result = await measured(chat, input, ai);
      if (ai.reason) return { point, ai };
      text = result.message?.content.filter((c) => c.type === "text").map(
        (c) => c.text,
      ).join("");
    }
    let answer;
    try {
      answer = JSON.parse(text ?? "");
    } catch {
      ai.reason = "invalid_json";
      return { point, ai };
    }
    if (
      !choices.includes(answer?.point) || (loop && !intentions.includes(answer?.intent)) ||
      Object.keys(answer).some((k) => k !== "point" && k !== "intent")
    ) {
      ai.reason = "invalid_move";
      return { point, ai };
    }
    ai.source = "aicc";
    if (intentions.includes(answer.intent)) ai.intent = answer.intent;
    return { point: answer.point, ai };
  } catch (error) {
    ai.reason = loop
      ? loop.calls.at(-1)?.reason ?? (signal?.aborted ? "interrupted" : loop.error ?? "loop_failed")
      : reason(error);
    return { point, ai };
  } finally {
    if (loop) summarize(ai, loop);
    ai.callMs = Math.round((performance.now() - start) * 100) / 100;
  }
}

export async function decide(
  room: Room,
  chat?: Chat,
  signal?: AbortSignal,
  timeoutMs = 15000,
  onLate?: (answer: Choice) => void,
  target?: Target,
  progress?: Loop,
): Promise<Choice> {
  const { choices, tactic } = shortlist(room.moves, room.autoTactics);
  const point = choices[0];
  if (tactic) return { point, ai: { source: "tactic", reason: tactic } };
  const mode = room.autoTactics === false ? { autoTactics: false as const } : {};
  if (!chat) return { point, ai: { source: "local", ...mode } };
  const start = performance.now();
  const interrupted = Promise.withResolvers<"timeout" | "cancelled">();
  const loop = room.guest === pine ? progress ?? { calls: [], tools: [] } : undefined;
  const controller = loop && new AbortController();
  const stop = (why: "timeout" | "cancelled") => {
    interrupted.resolve(why);
    controller?.abort();
  };
  const cancel = () => stop("cancelled");
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = timeoutMs === 0
    ? undefined
    : setTimeout(() => stop("timeout"), timeoutMs);
  try {
    const selected = { ...selection(target), ...mode };
    const pending = ask(room, chat, choices, start, target, loop, controller?.signal);
    const result = await Promise.race([pending, interrupted.promise]);
    if (typeof result !== "string") {
      Object.assign(result.ai, selected);
      return result;
    }
    if (result === "timeout" && onLate) {
      void pending.then(onLate).catch(() =>
        console.warn("迟到的 AI 用量未保存")
      );
    }
    const ai: Decision = {
      source: "fallback",
      ...selected,
      reason: result,
      callMs: Math.round((performance.now() - start) * 100) / 100,
    };
    if (loop) summarize(ai, loop);
    return { point, ai };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
