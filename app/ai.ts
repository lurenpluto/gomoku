import { createHash } from "node:crypto";
import type { buckyos } from "./sdk.ts";
import type { Room } from "./game.ts";

export type Chat = ReturnType<typeof buckyos.getAiccClient>["helperLlmChat"];
export type Decision = {
  source: "aicc" | "tactic" | "local" | "fallback";
  reason?: string;
  callMs?: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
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

function request(room: Room, choices: number[]): Parameters<Chat>[0] {
  return {
    logical_model: "llm.chat",
    execution_mode: "immediate",
    requirements: { json_schema: true },
    disable: { web_search: true },
    idempotency_key: createHash("sha256").update(
      "gomoku:" + room.id + ":" + room.revision,
    ).digest("hex"),
    max_output_tokens: 192,
    messages: [{
      role: "user",
      content: [{
        type: "text",
        text:
          '15×15 自由五子棋，黑先白后，五连或长连获胜。你执白。moves 是交替落子历史，位置编号为 15*y+x，左上角为 0。兼顾进攻和防守，从 choices 中选一处。只输出 {"point":整数}。\n' +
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
          required: ["point"],
          properties: { point: { type: "integer", enum: choices } },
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
  const e = error as { code?: string; data?: { code?: string } };
  const code = e?.data?.code ?? e?.code;
  return code && knownErrors.has(code) ? code : "rpc_error";
}

function count(value?: number) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export async function decide(
  room: Room,
  chat?: Chat,
  signal?: AbortSignal,
  timeoutMs = 15000,
): Promise<{ point: number; ai: Decision }> {
  const { choices, tactic } = shortlist(room.moves);
  const point = choices[0];
  if (tactic) return { point, ai: { source: "tactic", reason: tactic } };
  if (!chat) return { point, ai: { source: "local" } };
  const ai: Decision = { source: "fallback" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interrupted = Promise.withResolvers<never>();
  const cancel = () => interrupted.reject({ code: "cancelled" });
  const start = performance.now();
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(
      () => interrupted.reject({ code: "timeout" }),
      timeoutMs,
    );
    const result = await Promise.race([
      chat(request(room, choices)),
      interrupted.promise,
    ]);
    const usage = result.usage;
    ai.inputTokens = count(usage?.input_tokens);
    ai.outputTokens = count(usage?.output_tokens);
    ai.totalTokens = count(usage?.total_tokens) ??
      (ai.inputTokens !== undefined && ai.outputTokens !== undefined
        ? ai.inputTokens + ai.outputTokens
        : undefined);
    const model = result.route_trace?.final_model?.split("@")[0];
    if (model && /^[a-zA-Z0-9._/-]{1,96}$/.test(model)) ai.model = model;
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
    if (!choices.includes(answer?.point) || Object.keys(answer).length !== 1) {
      ai.reason = "invalid_move";
      return { point, ai };
    }
    ai.source = "aicc";
    return { point: answer.point, ai };
  } catch (error) {
    ai.reason = reason(error);
    return { point, ai };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    ai.callMs = Math.round((performance.now() - start) * 100) / 100;
  }
}
