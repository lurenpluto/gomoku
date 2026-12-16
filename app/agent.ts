import { bucket, buckyos } from "./sdk.ts";
import { Problem, type Room } from "./game.ts";
import { shortlist } from "./ai.ts";

export type Opponent = {
  id: string;
  did: string;
  name: string;
  writable: boolean;
  main: boolean;
};
export type AgentError =
  | "skill"
  | "timeout"
  | "writer"
  | "invalid"
  | "access"
  | "missing"
  | "storage";
export type AgentTurn = {
  request: string;
  attempt: number;
  started: number;
  sent?: number;
  error?: AgentError;
};
export type AgentResult = {
  source: "agent" | "local";
  via: "kevent" | "poll" | "takeover";
  attempt: number;
  elapsedMs: number;
  deliveryMs?: number;
  reason?: AgentError;
  skill?: string;
};
export type AgentGame = {
  opponent: Opponent;
  challenge?: { did: string; limit: number; used: number };
  away?: {
    origin: string;
    board: string;
    revision: number;
    imported: number;
    limit: number;
    used: number;
  };
  skill?: string;
  waitMs: number;
  sequence: number;
  pending?: AgentTurn;
  results: AgentResult[];
};
export interface AgentBridge {
  bucketId: string;
  list(): Promise<Opponent[]>;
  skill?(id: string): Promise<SkillStatus>;
  read(key: string, agent: string): Promise<unknown>;
}
type Entry = {
  owner_user_id?: string;
  agent_id?: string;
  agent_did?: string;
  display_name?: string;
  install?: { state?: string };
  permission_mode?: string;
};

export function directory(
  rows: Entry[],
  owner: string,
  primary?: string,
): Opponent[] {
  const available: Opponent[] = [];
  for (const item of rows) {
    if (item?.owner_user_id !== owner || item.install?.state !== "ready") {
      continue;
    }
    const { agent_id: id, agent_did: did, display_name } = item;
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(id) ||
      typeof did !== "string" || !/^did:[a-z0-9]+:\S{1,480}$/i.test(did)
    ) continue;
    const name = typeof display_name === "string" && display_name.trim()
      ? display_name.trim().slice(0, 64)
      : id.split(".")[0];
    available.push({
      id,
      did,
      name,
      writable: item.permission_mode === "read_write",
      main: primary === id,
    });
  }
  return available.sort((a, b) =>
    Number(b.writable) - Number(a.writable) || Number(b.main) - Number(a.main)
  );
}

export async function bounded<T>(
  job: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T> {
  const limit = Promise.withResolvers<never>();
  const stop = () => limit.reject(new Error("timeout"));
  const timer = setTimeout(stop, ms);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([job, limit.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

export async function listAgents(bridge?: AgentBridge) {
  if (!bridge) throw new Problem(503, "当前环境未连接 BuckyOS Agent");
  try {
    return await bounded(bridge.list(), 10000);
  } catch {
    throw new Problem(503, "无法读取 Agent 列表，请检查控制面板连接和权限");
  }
}

export class InvalidReply extends Error {
  constructor(public reason: AgentError) {
    super(reason);
  }
}
export function bucketError(error: unknown) {
  if (error instanceof InvalidReply) return error.reason;
  const e = error as { code?: string; message?: string };
  const description = [e?.code, e?.message].join(" ");
  if (/\bno_such_key\b/i.test(description)) return null;
  if (/\bbucket_not_found\b/i.test(description)) return "missing";
  if (/permission_denied|no_?permission|forbidden/i.test(description)) {
    return "access";
  }
  return "storage";
}

async function readJSON(response: Response, size: number, etag: string) {
  const header = response.headers.get("x-bucky-obj-id") ??
    response.headers.get("etag")?.replace(/^"|"$/g, "");
  if (!response.ok || !response.body || header !== etag) {
    await response.body?.cancel();
    throw new InvalidReply("invalid");
  }
  const bytes = new Uint8Array(size);
  let total = 0;
  for await (const chunk of response.body) {
    if (total + chunk.length > size) throw new InvalidReply("invalid");
    bytes.set(chunk, total);
    total += chunk.length;
  }
  if (total !== size) throw new InvalidReply("invalid");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new InvalidReply("invalid");
  }
}

export type SkillStatus =
  | "configured"
  | "missing"
  | "disabled"
  | "mismatch"
  | "not_selected"
  | "unknown";
export const skillVersion = "0.1.0";
export const skillMarker = "pine-1";
const skillApp = "gomoku-skill.lurenpluto.bns.did";

export function skillStatus(list: unknown, ui: unknown): SkillStatus {
  if (!Array.isArray(list)) return "unknown";
  const matches = list.filter((item) =>
    item?.name === "gomoku" && item.kind === "work"
  );
  if (!matches.length) return "missing";
  const item = matches[0];
  const pkg = item.install?.pikg;
  if (
    matches.length !== 1 || pkg?.app_id !== skillApp ||
    pkg.version !== skillVersion ||
    item.scope !== "ui" ||
    pkg.pikg_digest !==
      "sha256:f7a6fb62e19d1e613393a451b3bbe6613415f1f031c95d5e4c41eb6f7c33f608"
  ) return "mismatch";
  if (item.enabled === false) return "disabled";
  const names = (ui as { names?: unknown })?.names;
  if (item.enabled !== true || !Array.isArray(names)) return "unknown";
  return names.includes("gomoku") ? "configured" : "not_selected";
}

export async function discover(
  bridge: AgentBridge,
  opponent: Opponent,
): Promise<SkillStatus> {
  if (!bridge.skill) return "unknown";
  try {
    return await bounded(bridge.skill(opponent.id), 5000);
  } catch {
    return "unknown";
  }
}

function manualBucketOwner(bucketId: string) {
  return /^user\/gomoku\.lurenpluto\.bns\.did\/([A-Za-z0-9_-]{1,64})\/moves$/.exec(
    bucketId,
  )?.[1];
}

export function skillOwner(bucketId: string) {
  const owner = manualBucketOwner(bucketId);
  if (!owner) throw new Problem(400, "对战手册与当前应用或用户名不匹配");
  return owner;
}

export function usesSkill(room: Room) {
  return room.agent?.skill === skillVersion &&
    room.agent.pending?.attempt === 1;
}

export function agentBridge(app: string, owner: string): AgentBridge {
  const bucketId = bucket.userBucketId(app, owner, "moves");
  return {
    bucketId,
    async list() {
      const control = buckyos.getServiceRpcClient("control-panel");
      const [list, main] = await Promise.all([
        control.call<{ agents: Entry[] }, Record<string, never>>(
          "agent.list",
          {},
        ),
        bounded(
          control.call<{ agent_id?: string }, Record<string, never>>(
            "user.main_agent.get",
            {},
          ),
          2500,
        ).catch(() => null),
      ]);
      return directory(list.agents, owner, main?.agent_id);
    },
    async skill(id) {
      const rpc = buckyos.getServiceRpcClient(id);
      const [list, ui] = await Promise.all([
        rpc.call("skills.list", { kind: "work" }),
        rpc.call("skills.ui_get", {}).catch(() => null),
      ]);
      return skillStatus(list, ui);
    },
    async read(key, agent) {
      const client = buckyos.getBucketClient();
      const binding = await client.get(bucketId, key);
      if (binding.created_by !== owner + "|" + agent) {
        throw new InvalidReply("writer");
      }
      if (
        binding.bucket_id !== bucketId || binding.key !== key ||
        !binding.is_current || binding.is_delete_marker ||
        !Number.isSafeInteger(binding.version) || binding.version < 1 ||
        !Number.isSafeInteger(binding.size) || binding.size < 1 ||
        binding.size > 1024 ||
        !binding.etag
      ) throw new InvalidReply("invalid");
      const response = await client.fetchObject(bucketId, key, {
        version: binding.version,
      });
      return readJSON(response, binding.size, binding.etag);
    },
  };
}

export function beginTurn(previous?: AgentTurn): AgentTurn {
  return {
    request: crypto.randomUUID(),
    started: previous?.started ?? Date.now(),
    attempt: (previous?.attempt ?? 0) + 1,
  };
}
export const turnKey = (request: string) => "turns/" + request + ".json";

export function instruction(
  room: Room,
  bucketId: string,
  previousAttempt?: unknown,
) {
  const { request, attempt } = room.agent!.pending!;
  const last = room.agent!.results.at(-1);
  const { choices } = shortlist(room.moves);
  const skill = usesSkill(room);
  const owner = skill ? skillOwner(bucketId) : manualBucketOwner(bucketId);
  if (owner && owner !== room.host) {
    throw new Problem(400, "落子桶和房主账号不匹配");
  }
  const id = room.id.slice(0, 8);
  const header = owner ? `松间五子棋 / gomoku / ${id} / 第` : `松间五子棋 · 局 ${id} · 第`;
  const lines = [
    header + " " + (room.moves.length + 1) + (skill
      ? " 手。按当前对话中的 gomoku 手册执行。缺手册仅回复缺失，勿写入。"
      : " 手，执白选点并提交。"),
    JSON.stringify({ moves: room.moves, choices, request, revision: room.revision, owner }),
  ];
  if (skill) return { prompt: lines.join("\n"), promptMode: "skill" };
  const afterUndo = room.rules.undos.at(-1)?.revision === room.revision - 1;
  if (
    attempt === 1 && !afterUndo && last?.source === "agent" &&
    previousAttempt === last.attempt
  ) {
    return { prompt: lines.join("\n"), promptMode: "compact" };
  }
  const target = bucket.bucketObjUrl(bucketId, turnKey(request));
  lines.push(
    "以下约定只用于本局，后续同局消息沿用。15×15 黑先，黑白交替，五连或长连获胜。左上角为 0，逐行编号到 224。每手以最新完整棋谱 moves 为准，忽略其他局。",
    "从本手 choices 选一个整数作为 point。用工具在工作目录新建以本手 request 命名的 .json 文件。request、revision 原样复制。",
    owner
      ? "本对话已加载 gomoku 手册时按手册写四项，含手册约定的 skill。未加载时只写 request、revision 和 point。owner 只用于定位桶。"
      : "文件只写 request、revision 和 point。",
    "本手只提交一次。下方是本手命令，后续每手将对象路径和文件名中的两处 UUID 换成新 request。",
    "buckyos bucket put " + target + " " + request +
      ".json --content-type application/json --if-absent",
    "成功后简短告诉我落点和棋招。若工具或权限不可用，请说明原因，不要更改权限或尝试其他写入方式。",
  );
  return { prompt: lines.join("\n"), promptMode: "full" };
}

export function validateMove(value: unknown, room: Room) {
  const move = value as {
    point: number;
    request: string;
    revision: number;
    skill?: string;
  };
  const marked = move?.skill === skillMarker;
  if (usesSkill(room) && !marked) throw new InvalidReply("skill");
  if (
    !move || typeof move !== "object" ||
    Object.keys(move).length !== (marked ? 4 : 3) ||
    move.request !== room.agent?.pending?.request ||
    move.revision !== room.revision ||
    !Number.isInteger(move.point) ||
    !shortlist(room.moves).choices.includes(move.point)
  ) throw new InvalidReply("invalid");
  return move.point;
}
