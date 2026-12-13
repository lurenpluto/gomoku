import { createHash } from "node:crypto";
import type { buckyos } from "./sdk.ts";
import type { Room } from "./game.ts";
import { modelInfo } from "./models.ts";

type Client = ReturnType<typeof buckyos.getAiccClient>;
export type Chat = (
  request: Parameters<
    Client["helperLlmChat"] | Client["chatCompletionsCreate"]
  >[0],
) => ReturnType<Client["helperLlmChat"]>;
const intentions = ["进攻", "防守", "连接", "牵制", "布局"];
export type Decision = {
  source: "aicc" | "tactic" | "local" | "fallback";
  reason?: string;
  callMs?: number;
  model?: string;
  providerTag?: string;
  requested?: string;
  requestedProvider?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  intent?: string;
  totalTokens?: number;
};

export function shortlist(moves: number[]) {
  const board = new Uint8Array(225);
  moves.forEach((p, i) => board[p] = 1 + i % 2);
  const score = new Int32Array(225);
  const win = new Set<number>(), block = new Set<number>();
  for (let first = 0; first < 225; first++) {
    const x = first % 15, y = Math.floor(first / 15);
    for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 1]]) {
      if (x + dx * 4 < 0 || x + dx * 4 >= 15 || y + dy * 4 >= 15) continue;
      let black = 0, white = 0;
      const empty: number[] = [];
      for (let offset = 0; offset < 5; offset++) {
        const p = first + (dy * 15 + dx) * offset;
        if (board[p] === 1) black++;
        else if (board[p] === 2) white++;
        else empty.push(p);
      }
      if (black && white) continue;
      for (const p of empty) {
        if (white === 4) win.add(p);
        if (black === 4) block.add(p);
        score[p] += [0, 2, 20, 300, 5000][white] + [0, 1, 18, 250, 4500][black];
      }
    }
  }
  const center = (p: number) =>
    (p % 15 - 7) ** 2 + (Math.floor(p / 15) - 7) ** 2;
  const forced = win.size ? win : block;
  const options = forced.size
    ? [...forced]
    : Array.from(board.keys()).filter((p) => !board[p]);
  const choices = options.sort((a, b) =>
    score[b] - score[a] || center(a) - center(b)
  ).slice(0, 8);
  return {
    choices,
    tactic: win.size ? "win" : block.size ? "block" : undefined,
  };
}

function request(
  room: Room,
  choices: number[],
  exact?: string,
): Parameters<Chat>[0] {
  return {
    ...(exact ? { exact_model: exact, web_search: false } : {
      logical_model: "llm.chat",
      requirements: { json_schema: true },
      disable: { web_search: true },
    }),
    execution_mode: "immediate",
    idempotency_key: createHash("sha256").update(
      "gomoku:" + room.id + ":" + room.revision,
    ).digest("hex"),
    max_output_tokens: 192,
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

async function ask(
  room: Room,
  chat: Chat,
  choices: number[],
  start: number,
  exact?: string,
): Promise<Choice> {
  const point = choices[0];
  const ai: Decision = { source: "fallback" };
  try {
    const result = await chat(request(room, choices, exact));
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
      return { point, ai };
    }
    const text = result.message?.content.filter((c) => c.type === "text").map(
      (c) => c.text,
    ).join("");
    let answer;
    try {
      answer = JSON.parse(text ?? "");
    } catch {
      ai.reason = "invalid_json";
      return { point, ai };
    }
    if (
      !choices.includes(answer?.point) ||
      Object.keys(answer).some((k) => k !== "point" && k !== "intent")
    ) {
      ai.reason = "invalid_move";
      return { point, ai };
    }
    ai.source = "aicc";
    if (intentions.includes(answer.intent)) ai.intent = answer.intent;
    return { point: answer.point, ai };
  } catch (error) {
    ai.reason = reason(error);
    return { point, ai };
  } finally {
    ai.callMs = Math.round((performance.now() - start) * 100) / 100;
  }
}

export async function decide(
  room: Room,
  chat?: Chat,
  signal?: AbortSignal,
  timeoutMs = 15000,
  onLate?: (answer: Choice) => void,
  exact?: string,
): Promise<Choice> {
  const { choices, tactic } = shortlist(room.moves);
  const point = choices[0];
  if (tactic) return { point, ai: { source: "tactic", reason: tactic } };
  if (!chat) return { point, ai: { source: "local" } };
  const start = performance.now();
  const interrupted = Promise.withResolvers<"timeout" | "cancelled">();
  const cancel = () => interrupted.resolve("cancelled");
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = timeoutMs === 0
    ? undefined
    : setTimeout(() => interrupted.resolve("timeout"), timeoutMs);
  try {
    const target = modelInfo(exact);
    const selection = target &&
      { requested: target.model, requestedProvider: target.providerTag };
    const pending = ask(room, chat, choices, start, exact);
    const result = await Promise.race([pending, interrupted.promise]);
    if (typeof result !== "string") {
      Object.assign(result.ai, selection);
      return result;
    }
    if (result === "timeout" && onLate) {
      void pending.then(onLate).catch(() =>
        console.warn("迟到的 AI 用量未保存")
      );
    }
    return {
      point,
      ai: {
        source: "fallback",
        ...selection,
        reason: result,
        callMs: Math.round((performance.now() - start) * 100) / 100,
      },
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
