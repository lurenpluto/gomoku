import { createHash } from "node:crypto";
import type { Call, Choice, Client, Decision } from "./ai.ts";
import type { Room } from "./game.ts";

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export function modelInfo(exact?: string) {
  if (!exact || typeof exact !== "string" || exact.length > 512) return;
  const [model, provider, extra] = exact.split("@");
  if (
    extra !== undefined || model.length > 160 ||
    !/^[a-zA-Z0-9_./+-]+(?::[a-zA-Z0-9_.+-]+)?$/.test(model)
  ) return;
  return {
    model,
    providerTag: provider ? digest(provider).slice(0, 8) : undefined,
  };
}

export function catalog(value: unknown) {
  const rows = (value as { models?: unknown })?.models;
  if (!Array.isArray(rows)) throw Error("无法读取 AICC 模型目录");
  const entries = new Map<string, string>();
  const models = [];
  for (const row of rows) {
    if (
      !Array.isArray(row?.api_types) || !row.api_types.includes("llm") ||
      row.capabilities?.json_schema !== true || row.accessible === false ||
      row.usable === false || row.credit_price?.state === "unpriced"
    ) continue;
    const exact = row.exact_model;
    const info = modelInfo(exact);
    if (!info?.providerTag) continue;
    const id = digest(exact);
    if (entries.has(id)) continue;
    const tools = typeof row.capabilities.tool_call === "boolean" ? row.capabilities.tool_call : undefined;
    entries.set(id, exact);
    const profile = row.provider_profile_id;
    models.push({
      id,
      tools,
      ...info,
      profile:
        typeof profile === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(profile)
          ? profile
          : undefined,
    });
  }
  return { entries, models };
}

export type Routing = {
  list: Client["listRoutingGroups"];
  resolve: (id: string, tools?: boolean) => Promise<string>;
};

export async function groupCatalog(routing: Routing) {
  const { groups } = await routing.list();
  const entries = new Map<string, { group: string; configured?: string }>();
  const options = [];
  for (const group of groups) {
    if (
      !group || typeof group.group_id !== "string" || !group.group_id.trim() ||
      typeof group.name !== "string" || !group.name.trim() ||
      !Number.isSafeInteger(group.version)
    ) continue;
    const id = digest(JSON.stringify([group.group_id, group.version]));
    if (entries.has(id)) continue;
    const cell = group.usecases?.["llm.chat"]?.model;
    const configured = typeof cell === "string" ? cell : cell?.value;
    const info = modelInfo(configured);
    if (cell !== undefined && !info?.providerTag) continue;
    entries.set(id, { group: group.group_id, configured });
    options.push({ id, name: group.name, model: info?.model });
  }
  return { entries, groups: options };
}

type Sample = { ai: Decision; late?: Choice };
type Match = {
  room: Room;
  turns: Sample[];
};

function group(result: Call, original: Decision) {
  return {
    ...(original.loop && { xllm: true }),
    ...(original.autoTactics === false && { autoTactics: false }),
    model: result.model,
    requested: !result.model ? original.requested : undefined,
    groupTag: !result.model ? original.groupTag : undefined,
    planned: !result.model ? original.planned : undefined,
    providerTag: result.model ? result.providerTag : original.requestedProvider,
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    calls: 0,
    adopted: 0,
    timeouts: 0,
    late: 0,
    failures: {} as Record<string, number>,
    times: [] as number[],
    usage: 0,
    tokens: undefined as number | undefined,
    input: undefined as number | undefined,
    output: undefined as number | undefined,
    reasoning: undefined as number | undefined,
  };
}

export function compareModels(matches: Iterable<Match>) {
  const groups = new Map<string, ReturnType<typeof group>>();
  let games = 0, tactics = 0, calls = 0;
  for (const { room, turns } of matches) {
    const played = new Set<string>();
    let clean = !room.resigned && room.winner !== "ended" &&
      !room.rules.undos.length &&
      turns.length === Math.floor(room.moves.length / 2) &&
      turns.every(({ ai }) => ai.autoTactics === turns[0].ai.autoTactics);
    for (const { ai, late } of turns) {
      if (ai.source === "tactic") {
        tactics++;
        continue;
      }
      if (ai.source !== "aicc" || !ai.model) clean = false;
      if (ai.callMs === undefined) continue;
      const outcome = late?.ai ?? ai;
      const requests = outcome.loop?.calls ?? [outcome];
      for (const [index, result] of requests.entries()) {
        const last = index === requests.length - 1;
        if (!result.model) clean = false;
        const key = JSON.stringify([
          !!ai.loop,
          ai.autoTactics !== false,
          ...(result.model ? [result.model, result.providerTag] : [
            null, ai.requested, ai.requestedProvider, ai.groupTag, ai.planned, ai.plannedProvider,
          ]),
        ]);
        const row = groups.get(key) ?? group(result, ai);
        groups.set(key, row);
        if (!played.has(key)) row.games++;
        played.add(key);
        calls++;
        row.calls++;
        if (last) {
          if (ai.source === "aicc") row.adopted++;
          if (ai.reason === "timeout") row.timeouts++;
          if (ai.source === "fallback" && ai.reason) {
            row.failures[ai.reason] = (row.failures[ai.reason] ?? 0) + 1;
          }
          if (late) row.late++;
        }
        if (
          result.callMs !== undefined && result.model &&
          (!last || outcome.source === "aicc" || outcome.reason === "invalid_json" ||
            outcome.reason === "invalid_move" || outcome.loop && !result.reason)
        ) {
          row.times.push(result.callMs);
        }
        if (result.totalTokens !== undefined) {
          row.usage++;
          row.tokens = (row.tokens ?? 0) + result.totalTokens;
        }
        for (const key of ["input", "output", "reasoning"] as const) {
          const n = result[`${key}Tokens`];
          if (n !== undefined) row[key] = (row[key] ?? 0) + n;
        }
      }
    }
    if (played.size) games++;
    if (clean && room.winner && played.size === 1) {
      const row = groups.get([...played][0])!;
      if (room.winner === "white") row.wins++;
      else if (room.winner === "black") row.losses++;
      else row.draws++;
    }
  }
  const rows = [...groups.values()].map(({ times, ...row }) => {
    times.sort((a, b) => a - b);
    const n = times.length;
    return {
      ...row,
      responses: n,
      meanMs: n ? times.reduce((a, b) => a + b, 0) / n : undefined,
      medianMs: n ? (times[(n - 1) >> 1] + times[n >> 1]) / 2 : undefined,
      maxMs: times.at(-1),
    };
  }).sort((a, b) => Number(!a.model) - Number(!b.model) || b.calls - a.calls);
  return { games, calls, tactics, rows };
}
