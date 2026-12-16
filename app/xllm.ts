import { createHash } from "node:crypto";
import * as sdk from "./sdk/xllm.mjs";
import type { SiteTool } from "../.local/types/xllm/runtime/types.d.ts";
import type { Call, Chat, Client } from "./ai.ts";
import { evaluate, shortlist } from "./tactics.ts";

const { AiccLlmClient, createSiteRuntime, MemoryRunStore, XllmRun, XllmTask } =
  sdk as unknown as
    & typeof import("../.local/types/xllm/providers/aicc.d.ts")
    & typeof import("../.local/types/xllm/runtime/site.d.ts")
    & typeof import("../.local/types/xllm/core/store.d.ts")
    & typeof import("../.local/types/xllm/core/run.d.ts");

type Inspection =
  | { name: "compare_moves"; rows: ReturnType<typeof evaluate>[] }
  | {
    name: "simulate_reply";
    point: number;
    reply: number;
    choices: number[];
    tactic?: string;
  };

export type Loop = {
  calls: Call[];
  tools: Inspection[];
  error?: string;
};

function toolsFor(
  moves: number[],
  choices: number[],
  loop: Loop,
  signal: AbortSignal,
) {
  function reject(): never {
    loop.error = "invalid_tool";
    throw Error("无效的战术查询");
  }
  const candidate = { type: "integer", enum: choices };
  const tools: Record<string, SiteTool> = {
    compare_moves: {
      spec: {
        description:
          "比较候选点。attack 为落白后无黑五格内最多白子数，block 为封住的无白五格内最多黑子数，threes 为形成三白的无黑五格数，wins 为白下手胜点。均不要求棋子连续。",
        args_schema: {
          type: "object",
          additionalProperties: false,
          required: ["points"],
          properties: {
            points: {
              type: "array",
              items: candidate,
              minItems: 1,
              maxItems: choices.length,
              uniqueItems: true,
            },
          },
        },
      },
      call(args) {
        signal.throwIfAborted();
        const points = args.points;
        if (
          loop.tools.length >= 2 || Object.keys(args).length !== 1 ||
          !Array.isArray(points) ||
          !points.length || points.length > choices.length ||
          new Set(points).size !== points.length
        ) return reject();
        const rows = points.map((p) => {
          if (typeof p !== "number" || !choices.includes(p)) return reject();
          return evaluate(moves, p);
        });
        loop.tools.push({ name: "compare_moves", rows });
        return JSON.stringify(rows);
      },
    },
    simulate_reply: {
      spec: {
        description:
          "试走白方候选 point 与黑方空位 reply，返回白方下一手战术分类和候选点。未发现强制战术时仅返回候选。",
        args_schema: {
          type: "object",
          additionalProperties: false,
          required: ["point", "reply"],
          properties: {
            point: candidate,
            reply: { type: "integer", minimum: 0, maximum: 224 },
          },
        },
      },
      call(args) {
        signal.throwIfAborted();
        const { point, reply } = args;
        if (
          loop.tools.length >= 2 || Object.keys(args).length !== 2 ||
          typeof point !== "number" ||
          !choices.includes(point) || typeof reply !== "number" ||
          !Number.isInteger(reply) ||
          reply < 0 || reply >= 225 || reply === point || moves.includes(reply)
        ) return reject();
        const next = shortlist([...moves, point, reply]);
        loop.tools.push({ name: "simulate_reply", point, reply, ...next });
        return JSON.stringify(next);
      },
    },
  };
  return tools;
}

const guide =
  "你是松间棋手，执白。15×15 自由五子棋，黑先，五连或长连获胜。moves 按时间交替，位置从左上起为 15*y+x。优先调用 compare_moves 一次比较候选点，必要时可同轮调用 simulate_reply 试一条变化。仅有一轮，至多两次只读查询。最终只输出 JSON，point 从原始 choices 选一个整数，intent 从进攻、防守、连接、牵制、布局中选一个。";

export async function runPine(
  base: Parameters<Chat>[0],
  moves: number[],
  choices: number[],
  chat: Chat,
  loop: Loop,
  signal: AbortSignal,
) {
  const tools = toolsFor(moves, choices, loop, signal);
  const scene = "gomoku.turn";
  const runtime = createSiteRuntime({
    scene,
    origin: "https://gomoku.invalid",
    hostname: "gomoku.invalid",
    tools,
  });
  const fail = (code: string): never => {
    loop.error ??= code;
    throw Error(code);
  };
  let inflight: ReturnType<Chat> | undefined;
  const invoke: Chat = async (q) => {
    signal.throwIfAborted();
    const index = loop.calls.length;
    if (loop.error || index >= 2) return fail("loop_limit");
    if (index && !loop.tools.length) return fail("invalid_move");
    const idempotency_key = createHash("sha256").update(
      base.idempotency_key + ":xllm:" + index,
    ).digest("hex");
    const request = {
      ...q,
      ...("exact_model" in q
        ? { web_search: false }
        : { disable: { web_search: true } }),
      idempotency_key,
      response_format: base.response_format,
    };
    inflight = chat(request);
    const result = await inflight;
    signal.throwIfAborted();
    if (result.status !== "succeeded") return result;
    const uses =
      result.message?.content.filter((part) => part.type === "tool_use") ?? [];
    if (uses.length > 2 || index && uses.length) return fail("loop_limit");
    if (uses.some((t) => !Object.hasOwn(tools, t.name))) {
      return fail("invalid_tool");
    }
    return result;
  };
  const llm = new AiccLlmClient({
    helperLlmChat: invoke,
    chatCompletionsCreate: invoke,
  } as Client, "route_group" in base ? { route_group: base.route_group } : {});
  const deps = {
    llm,
    runtime,
    store: new MemoryRunStore(),
    hostPromptSections: "NONE" as const,
  };
  const task = await XllmTask.prepareHosted(
    {
      provider: { type: "buckyos" },
      model: "exact_model" in base ? base.exact_model : base.logical_model,
      loop_model: "function_call",
      max_tool_iterations: 1,
      max_tokens: base.max_output_tokens!,
      json: true,
      json_schema: base.response_format!.json_schema!.schema,
      timeout: 86400,
      llm_timeout: 86400,
      context_window: 32000,
      max_consecutive_errors: 1,
      tools: {
        enabled: true,
        tools: Object.keys(tools).map((name) => ({ name })),
      },
    },
    scene,
    guide,
    deps,
  );
  signal.throwIfAborted();
  const run = await XllmRun.start(task, deps, {
    input: JSON.stringify({ moves, choices }),
  });
  signal.throwIfAborted();
  const interrupt = () => run.interrupter().interrupt("本手已停止");
  signal.addEventListener("abort", interrupt, { once: true });
  try {
    const result = await run.execute();
    if (loop.error || result.status !== "completed") {
      return fail(
        result.status === "limit_reached" ? "loop_limit" : "loop_failed",
      );
    }
    return result.record.result?.raw;
  } finally {
    signal.removeEventListener("abort", interrupt);
    await inflight?.catch(() => undefined);
  }
}
