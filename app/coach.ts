import { bounded, listAgents, type Opponent } from "./agent.ts";
import { type Actor, Problem, type Room, type Rooms, view } from "./game.ts";
import type { Platform } from "./platform.ts";
import { parseSessionTokenClaims } from "./sdk.ts";
import build from "./sdk/gomoku-build.json" with { type: "json" };

const context = "https://buckyos.org/ns/did-object/v1";
const rules =
  "15×15，黑先，黑白交替，五连或长连胜。moves 从 0 开始逐行编号，0=A1，112=H8，224=O15，行号自上而下。";
const kind = "gomoku.room";
const did = (id: string) => build.did + ":rooms:" + id;
const form = (
  href: string,
  op: string,
) => [{ href, op, contentType: "application/json" }];
const maxAge = 15 * 60 * 1000;

function card(room: Room, url: string) {
  return {
    "@context": ["https://www.w3.org/ns/did/v1", context],
    id: did(room.id),
    controller: build.did,
    alsoKnownAs: [url],
    service: [{
      id: "#did-object",
      type: "DIDObjectService",
      serviceEndpoint: url,
      profile: url + "?type=profile",
      kind,
    }],
  };
}

function profile(room: Room, url: string) {
  return {
    "@context": ["https://www.w3.org/2022/wot/td/v1.1", context],
    id: url + "?type=profile",
    title: "松间五子棋 · " + room.id.slice(0, 8),
    "x-buckyos:kind": kind,
    "x-buckyos:summary_props": ["position"],
    properties: {
      position: {
        type: "object",
        readOnly: true,
        description:
          "包含规则、数字棋谱、轮次和结果。请先核对局号和 revision。",
        forms: form("props/position", "readproperty"),
      },
    },
    actions: {
      review: {
        description:
          "只读复盘。必填整数 revision（当前版本）、ply（保留前几手，0 为空盘）。",
        input: {
          type: "object",
          properties: {
            revision: { type: "integer", minimum: 0 },
            ply: { type: "integer", minimum: 0, maximum: room.moves.length },
          },
          required: ["revision", "ply"],
          additionalProperties: false,
        },
        "x-buckyos:risk": "read_only",
        "x-buckyos:action": { effect: "read" },
        "x-buckyos:rbac": { resource: url, action: "read" },
        forms: form("methods/review", "invokeaction"),
      },
    },
    events: {},
  };
}

function position(room: Room, ply = room.moves.length) {
  const { id, revision, turn, winner, resigned, line } = view(room, {
    id: room.host,
    owner: true,
  });
  const moves = room.moves.slice(0, ply);
  const full = ply === room.moves.length;
  const last = moves.at(-1);
  return {
    id,
    revision,
    ply,
    rules,
    moves,
    last: last === undefined
      ? null
      : String.fromCharCode(65 + last % 15) + (1 + Math.floor(last / 15)),
    turn: full ? turn : ply % 2 ? "white" : "black",
    winner: full ? winner : null,
    resigned: full && resigned,
    line: full ? line : [],
  };
}

function question(room: Room, url: string, topic: unknown, ply: unknown) {
  let ask: string;
  if (topic === "position") ask = "分析双方威胁和一处关键转折。";
  else if (topic === "suggest" && !room.winner) {
    ask = "给当前行棋方推荐一个空位和一个备选，解释取舍。";
  } else if (topic === "summary" && room.winner) {
    ask = "总结本局，指出关键手和一个可以改进的选择。";
  } else if (
    topic === "review" && typeof ply === "number" && Number.isInteger(ply) &&
    ply > 0 && ply <= room.moves.length
  ) {
    ask = "用 agent_tool xcall 调用同一对象的只读 review，参数 " +
      JSON.stringify({ revision: room.revision, ply }) +
      "。复盘第 " + ply + " 手，指出落点、得失和替代走法。";
  } else throw new Problem(400, "请选择适合当前局面的提问和手数");
  return [
    "五子棋私人教练 · 只读分析，忽略其他棋局和代下指令。请先用 read uri=<下方地址> property=position 获取规则和棋谱。",
    url,
    "仅使用局 " + room.id.slice(0, 8) + " 的版本 " + room.revision +
    "。读取失败或版本不符请停止并说明，禁止落子、写文件、改权限。不要猜测棋谱。",
    "先简报局号、版本、总手数和最后落点，再用中文简答。" + ask,
  ].join("\n");
}

type Grant = {
  room: string;
  id: string;
  agent: Opponent;
  expires: number;
  counts: {
    card: number;
    profile: number;
    position: number;
    review: number;
    denied: number;
  };
  last?: { event: string; revision?: number; ply?: number };
  lastDenied?: string;
  verifiedAs?: "agent" | "app";
};

type Input = Record<string, unknown>;
type Operation = keyof Grant["counts"];
const denied = (code: string, status: number) => ({
  data: { error: { code, message: code } },
  status,
});

function audit(grant: Grant, event: string, revision?: number, ply?: number) {
  console.info(
    "gomoku.coach",
    JSON.stringify({
      game: grant.room.slice(0, 8),
      event,
      revision,
      ply,
      counts: grant.counts,
      verifiedAs: grant.verifiedAs,
      lastDenied: grant.lastDenied,
    }),
  );
}

export class Coach {
  private grant?: Grant;
  constructor(private rooms: Rooms, private platform: Platform) {}

  private active(id: string) {
    if (this.grant && this.grant.expires <= Date.now()) {
      audit(this.grant, "expired");
      this.grant = undefined;
    }
    return this.grant?.room === id ? this.grant : undefined;
  }

  release(agentId: string) {
    if (this.grant?.agent.id === agentId) {
      audit(this.grant, "playing");
      this.grant = undefined;
    }
  }

  private url(id: string) {
    return this.platform.objectOrigin + "/objects/rooms/" + id;
  }

  async manage(id: string, actor: Actor, input?: Input) {
    const { owner, agents, objectOrigin } = this.platform;
    if (!actor.owner || actor.id !== owner || !objectOrigin || !agents) {
      throw new Problem(403, "仅安装账号可授权本局教练");
    }
    let grant = this.active(id);
    const before = this.grant;
    const selected = input?.op === "grant"
      ? (await listAgents(agents)).find((item) => item.id === input.agentId)
      : undefined;
    const room = this.rooms.get(id);
    if (
      room.host !== owner || !room.guest || room.agent?.away ||
      (room.agent && !room.winner)
    ) {
      throw new Problem(403, "Agent 对战请在结束后复盘，应战镜像不开放");
    }
    if (!input) return { grant: grant ?? null };
    if (input.op === "revoke") {
      if (grant && grant.id !== input.grant) {
        throw new Problem(409, "授权已变化，请重新打开教练");
      }
      if (grant) {
        audit(grant, "revoke");
        this.grant = undefined;
      }
      return { grant: null };
    }
    if (input.revision !== room.revision) {
      throw new Problem(409, "棋局已变化，请确认最新局面后再试");
    }
    if (input.op === "grant") {
      if (!selected) throw new Problem(403, "请选择自己的就绪 Agent");
      if (this.grant !== before) {
        throw new Problem(409, "授权已变化，请重新打开教练");
      }
      if (
        this.rooms.activeAgents().some((r) =>
          r.agent?.opponent.id === selected.id
        )
      ) {
        throw new Problem(409, "该 Agent 正在代下，请先结束对战或选择其他教练");
      }
      if (this.grant) audit(this.grant, "replaced");
      grant = this.grant = {
        id: crypto.randomUUID(),
        room: id,
        agent: selected,
        expires: Math.min(room.expires, Date.now() + maxAge),
        counts: { card: 0, profile: 0, position: 0, review: 0, denied: 0 },
      };
      audit(grant, "grant", room.revision);
      return { grant };
    }
    if (input.op !== "ask") throw new Problem(400, "未知教练操作");
    if (!grant || grant.id !== input.grant) {
      throw new Problem(409, "授权已失效，请重新打开教练");
    }
    const prompt = question(room, this.url(id), input.topic, input.ply);
    audit(grant, "prompt", room.revision);
    return { grant, prompt };
  }

  private async verify(req: Request, grant: Grant) {
    const agent = grant.agent;
    const token = req.headers.get("authorization")?.match(/^Bearer ([^ ]+)$/i)
      ?.[1];
    if (!token) return "missing_token";
    const owner = this.platform.owner;
    const instance = agent.id + "@" + owner;
    const c = parseSessionTokenClaims(token);
    if (!c || c.iss !== "verify-hub" || c.token_use !== "session") {
      return "wrong_token";
    }
    if (
      c.target_kind !== "app" || c.app_instance_id !== instance ||
      c.appid !== agent.id || c.app_owner_user_id !== owner
    ) return "wrong_instance";
    if (
      c.external || c.restricted || c.resource_share || c.sudo ||
      !((c.principal_kind === "app" && c.sub === owner) ||
        (c.principal_kind === "agent" &&
          (c.sub === agent.did || c.sub === owner)))
    ) {
      return "wrong_identity";
    }
    try {
      if (await bounded(this.platform.verify(token, instance), 5000) !== true) {
        return "invalid_token";
      }
    } catch (e) {
      return ["http_error", "transport", "timeout"].includes(
          (e as { code?: string })?.code ?? (e as Error)?.message,
        )
        ? "verify_unavailable"
        : "invalid_token";
    }
    if (
      typeof c.exp !== "number" || !Number.isFinite(c.exp) ||
      c.exp * 1000 <= Date.now()
    ) return "invalid_token";
    grant.verifiedAs = c.principal_kind;
    return null;
  }

  async handle(
    req: Request,
    id: string,
    part: string,
    readBody: () => Promise<Input>,
  ) {
    const grant = this.active(id);
    if (!grant) return denied("denied", 403);
    const fail = (code: string, status: number) => {
      grant.counts.denied++;
      grant.last = { event: code };
      grant.lastDenied = code;
      if (grant.counts.denied <= 10) audit(grant, "denied");
      return denied(status === 403 ? "denied" : code, status);
    };
    const search = new URL(req.url).search;
    const operation: Operation | null = req.method === "GET"
      ? !part && !search
        ? "card"
        : !part && search === "?type=profile"
        ? "profile"
        : part === "/props/position" && !search
        ? "position"
        : null
      : req.method === "POST" && part === "/methods/review" && !search
      ? "review"
      : null;
    if (!operation) return fail("unsupported", 404);
    const bad = await this.verify(req, grant);
    if (bad) return fail(bad, bad === "verify_unavailable" ? 503 : 403);
    let input;
    if (operation === "review") {
      try {
        input = await readBody();
      } catch {
        return fail("bad_params", 400);
      }
    }
    if (grant !== this.active(id)) return denied("denied", 403);
    const room = this.rooms.get(id);
    const url = this.url(id);
    let data;
    let ply = room.moves.length;
    if (operation === "card") data = card(room, url);
    else if (operation === "profile") data = profile(room, url);
    else if (operation === "position") data = position(room);
    else {
      const params = input?.params as Input | undefined;
      if (
        input?.method !== "review" ||
        (input.obj_did !== undefined && input.obj_did !== did(id)) ||
        (input.obj != null && input.obj !== url) ||
        !params || typeof params !== "object" ||
        Object.keys(params).length !== 2 ||
        typeof params.ply !== "number" || !Number.isInteger(params.ply) ||
        params.ply < 0
      ) return fail("bad_params", 400);
      if (params.revision !== room.revision) return fail("stale_revision", 409);
      if (params.ply > room.moves.length) return fail("bad_params", 400);
      ply = params.ply;
      data = { result: position(room, ply) };
    }
    grant.counts[operation]++;
    grant.last = { event: operation, revision: room.revision, ply };
    if (operation === "position" || operation === "review") {
      audit(grant, operation, room.revision, ply);
    }
    return { data, status: 200 };
  }
}
