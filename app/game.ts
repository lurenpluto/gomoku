import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { timingSafeEqual } from "node:crypto";
import type { Choice, Decision } from "./ai.ts";
import { compareModels } from "./models.ts";
import type { AgentGame } from "./agent.ts";

export class Problem extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type Color = "black" | "white";
export type Seat = Color | "host";
export type Actor = {
  id: string;
  owner: boolean;
  share?: string;
  expires?: number;
};
export const computer: Actor = { id: "system:aicc", owner: false };
export const pine = "system:xllm";
export const awayBlack: Actor = { id: "system:away-black", owner: false };
export const agentSeat: Actor = { id: "system:agent", owner: false };
type Undo = {
  color: Color;
  revision: number;
  keep: number;
  removed?: { ply: number; ai: Decision; late?: Choice };
};
type Rules = { limit: number; undos: Undo[] };

function rules(limit = 2): Rules {
  if (![1, 2, 3].includes(limit)) {
    throw new Problem(400, "每人可悔棋 1 至 3 次");
  }
  return { limit, undos: [] };
}

function remaining(room: Room, color: Color) {
  return room.rules.limit -
    room.rules.undos.filter((u) => u.color === color).length;
}

function undoCount(room: Room, color: Seat) {
  if (color === "host") return 0;
  const n = room.moves.length;
  const count = (n % 2 ? "black" : "white") === color ? 1 : 2;
  return !room.winner && room.guest && n >= count && remaining(room, color) > 0
    ? count
    : 0;
}

export type Room = {
  rules: Rules;
  agent?: AgentGame;
  autoTactics?: false;
  assisted?: boolean;
  id: string;
  host: string;
  guest: string | null;
  revision: number;
  expires: number;
  moves: number[];
  winner: Color | "draw" | "ended" | null;
  line: number[];
  resigned: boolean;
  secret: string;
  invitation: string;
  share: string;
  pending: string[];
};

export function create(host: string, limit = 2): Room {
  return {
    rules: rules(limit),
    id: crypto.randomUUID(),
    host,
    guest: null,
    revision: 0,
    expires: Date.now() + 86400000,
    moves: [],
    winner: null,
    line: [],
    resigned: false,
    secret: crypto.randomUUID() + crypto.randomUUID(),
    invitation: "",
    share: "",
    pending: [],
  };
}

export function sameSecret(expected: string, value: unknown) {
  return typeof value === "string" && /^[a-f0-9-]{72}$/.test(value) &&
    expected.length === value.length &&
    timingSafeEqual(
      new TextEncoder().encode(value),
      new TextEncoder().encode(expected),
    );
}

export function isComputer(room: Room) {
  return room.guest === computer.id || room.guest === pine;
}

function occupiedSeat(room: Room, player: Actor): Seat | undefined {
  const challenge = room.agent?.challenge;
  if (player.owner && room.host === player.id) return challenge || room.agent?.away ? "host" : "black";
  if (isComputer(room)) return player === computer ? "white" : undefined;
  if (room.agent) {
    if (player === agentSeat) return "white";
    if (room.agent.away && player === awayBlack) return "black";
    if (
      challenge && !player.owner && room.share && room.share === player.share &&
      player.id === challenge.did && room.guest === player.id
    ) return "black";
    return;
  }
  if (
    room.guest === player.id &&
    (room.share ? room.share === player.share : !player.share)
  ) return "white";
}
export function seat(room: Room, player: Actor): Seat {
  const color = occupiedSeat(room, player);
  if (!color) throw new Problem(403, "请从有效的邀请链接进入棋局");
  return color;
}
export function join(room: Room, id: string) {
  if (room.winner === "ended") throw new Problem(409, "本局已结束");
  if (room.agent?.challenge && room.agent.challenge.did !== id) {
    throw new Problem(403, "仅限受邀棋手入座");
  }
  if (id === room.host) throw new Problem(403, "请使用另一个账号接受邀请");
  if (room.guest && room.guest !== id) throw new Problem(409, "已有好友入座");
  if (room.guest) return false;
  room.guest = id;
  room.pending = [];
  room.revision++;
  return true;
}

function challengeState(room: Room) {
  const agent = room.agent;
  if (!agent?.challenge) return;
  const { pending, sequence, challenge } = agent;
  const phase = !pending ? "idle"
    : pending.error ? "paused"
    : pending.sent ? "thinking"
    : challenge.used >= challenge.limit ? "paused"
    : "queued";
  return { phase, sequence };
}

export function view(room: Room, player: Actor) {
  const me = seat(room, player);
  const { id, revision, moves, winner, line, resigned, expires } = room;
  const waiting = !room.guest && !winner;
  const turn = waiting || winner
    ? null
    : moves.length % 2 === 0
    ? "black"
    : "white";
  return {
    id,
    revision,
    me,
    moves,
    winner,
    undo: {
      limit: room.rules.limit,
      black: remaining(room, "black"),
      white: remaining(room, "white"),
      count: undoCount(room, me),
    },
    line,
    resigned,
    expires,
    waiting,
    turn,
    ...(isComputer(room) && { ai: true, ...(room.guest === pine && { xllm: true }) }),
    ...(room.agent && player.owner && { agent: room.agent }),
    ...(room.agent?.challenge && { challenge: challengeState(room) }),
    ...(room.assisted && { assisted: true }),
    ...(me === "white" && player.share && { myDid: player.id }),
    invitation: waiting && player.owner ? room.invitation : undefined,
  };
}

function five(moves: number[]) {
  const last = moves.at(-1)!;
  const stones = new Set(
    moves.filter((_, i) => i % 2 === (moves.length - 1) % 2),
  );
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    const line = [last];
    for (const sign of [-1, 1]) {
      let x = last % 15, y = Math.floor(last / 15);
      for (;;) {
        x += dx * sign;
        y += dy * sign;
        if (x < 0 || x >= 15 || y < 0 || y >= 15 || !stones.has(y * 15 + x)) {
          break;
        }
        if (sign === -1) line.unshift(y * 15 + x);
        else line.push(y * 15 + x);
      }
    }
    if (line.length >= 5) return line;
  }
  return [];
}

export type Command = {
  type: "move" | "resign" | "end" | "undo";
  revision: number;
  point?: number;
  aiWaitMs?: number;
  autoTactics?: boolean;
  aiModel?: string;
  aiGroup?: string;
  assisted?: boolean;
};
export function play(room: Room, player: Actor, input: Command) {
  const me = seat(room, player);
  if (room.winner || (!room.guest && input?.type !== "end")) {
    throw new Problem(409, "当前对局不能操作");
  }
  if (input?.revision !== room.revision) {
    throw new Problem(409, "棋局已更新，请重新确认");
  }
  if (me === "host" && input.type !== "end") {
    throw new Problem(403, "房主只管理挑战，不能替棋手操作");
  }
  if (input.autoTactics !== undefined && (
    typeof input.autoTactics !== "boolean" || input.type !== "move" ||
    me !== "black" || !isComputer(room)
  )) throw new Problem(400, "本地战术接管仅适用于人机对战的黑棋落子");
  if (input.assisted !== undefined && (
    input.assisted !== true || input.type !== "move" || me !== "white" ||
    !player.share || room.agent || isComputer(room)
  )) throw new Problem(400, "只有好友白棋可以标记 Agent 代下");
  if (room.agent?.challenge && player !== agentSeat) {
    const allowed = input.type === "move" ? ["type", "revision", "point"] : ["type", "revision"];
    if (Object.keys(input).some((key) => !allowed.includes(key))) {
      throw new Problem(400, "挑战局只接受棋局操作");
    }
  }
  if (input.type === "end") {
    room.winner = "ended";
    room.invitation = "";
    room.pending = [];
  } else if (input.type === "undo") {
    const count = undoCount(room, me);
    if (!count || me === "host") {
      throw new Problem(409, "没有可撤回的落子或悔棋次数已用完");
    }
    room.moves.length -= count;
    delete room.assisted;
    room.rules.undos.push({
      color: me,
      revision: room.revision + 1,
      keep: room.moves.length,
    });
    if (room.agent) {
      const white = Math.floor(room.moves.length / 2);
      const away = room.agent.away;
      if (away) away.imported = Math.min(away.imported, white);
      room.agent.results.length = white - (away?.imported ?? 0);
    }
  } else if (input.type === "resign") {
    room.resigned = true;
    room.winner = me === "white" ? "black" : "white";
  } else if (input.type === "move") {
    if ((room.moves.length % 2 === 0 ? "black" : "white") !== me) {
      throw new Problem(409, "还没轮到你");
    }
    const p = input.point;
    if (typeof p !== "number" || !Number.isInteger(p) || p < 0 || p >= 225) {
      throw new Problem(400, "落子位置超出棋盘");
    }
    if (room.moves.includes(p)) throw new Problem(409, "此处已有棋子");
    if (me === "white") room.assisted = input.assisted;
    room.moves.push(p);
    room.line = five(room.moves);
    if (room.line.length) room.winner = me;
    else if (room.moves.length === 225) room.winner = "draw";
  } else throw new Problem(400, "未知操作");
  if (input.autoTactics === false && !room.winner) room.autoTactics = false;
  else delete room.autoTactics;
  room.revision++;
}

function importGames(
  db: DatabaseSync,
  path: string,
  table: "rooms" | "history",
  version = 1,
) {
  if (!existsSync(path)) return;
  const old = new DatabaseSync(path, { readOnly: true });
  try {
    if (old.prepare("PRAGMA user_version").get()!.user_version !== version) {
      throw Error("不支持的旧棋局数据版本");
    }
    if (table === "rooms") {
      const insert = db.prepare("INSERT INTO rooms VALUES(?,?,?,?)");
      for (
        const { instance, id, expires, data } of old.prepare(
          "SELECT instance,id,expires,data FROM rooms WHERE expires>?",
        ).iterate(Date.now())
      ) {
        insert.run(
          instance,
          id,
          expires,
          version >= 2
            ? data
            : JSON.stringify({ ...JSON.parse(String(data)), rules: rules() }),
        );
      }
    } else {
      const insert = db.prepare(
        "INSERT INTO history VALUES(?,?,?,?,?,?,?,?,?)",
      );
      for (
        const row of old.prepare("SELECT * FROM history WHERE expires>?")
          .iterate(Date.now())
      ) {
        insert.run(
          row.instance,
          row.id,
          row.expires,
          row.ply,
          row.arrived,
          row.started,
          row.wait_ms,
          row.decision,
          row.late,
        );
      }
    }
  } finally {
    old.close();
  }
}

export class Rooms {
  private db: DatabaseSync;
  constructor(path: string, private instance: string) {
    this.db = new DatabaseSync(
      path === ":memory:" ? path : path + ".v7.sqlite",
    );
    const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
    if (version === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`CREATE TABLE rooms (
        instance TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(instance,id));
        CREATE TABLE history (
        instance TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL,
        ply INTEGER NOT NULL, arrived INTEGER NOT NULL, started INTEGER NOT NULL,
        wait_ms INTEGER, decision TEXT, late TEXT, PRIMARY KEY(instance,id,ply))`);
        if (path !== ":memory:") {
          const previous = [6, 5, 4, 3].find((v) =>
            existsSync(path + ".v" + v + ".sqlite")
          ) ?? 2;
          const from = path + ".v" + previous + ".sqlite";
          if (existsSync(from)) {
            importGames(this.db, from, "rooms", previous);
            importGames(this.db, from, "history", previous);
          } else {
            importGames(this.db, path, "rooms");
            importGames(this.db, path + ".agents.sqlite", "rooms");
            importGames(this.db, path + ".turns.sqlite", "history");
          }
        }
        this.db.exec("PRAGMA user_version=7; COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        this.db.close();
        throw error;
      }
    } else if (version !== 7) {
      this.db.close();
      throw Error("不支持的棋局数据版本");
    }
    this.purge();
  }
  get(id: string): Room {
    const row = this.db.prepare(
      "SELECT data FROM rooms WHERE instance=? AND id=?",
    ).get(this.instance, id);
    if (!row) throw new Problem(404, "找不到该棋局");
    const room: Room = JSON.parse(String(row.data));
    if (room.expires <= Date.now()) throw new Problem(410, "棋局已过期");
    return room;
  }
  activeAgents(): Room[] {
    return this.db.prepare(
      "SELECT data FROM rooms WHERE instance=? AND expires>? AND json_extract(data,'$.agent') IS NOT NULL AND json_extract(data,'$.winner') IS NULL",
    )
      .all(this.instance, Date.now()).map((row) =>
        JSON.parse(String(row.data))
      );
  }
  active(player: Actor, recent?: { id: string; count: number; winner: Room["winner"] }[]) {
    const rows = this.db.prepare(
      "SELECT data FROM rooms WHERE instance=? AND expires>? ORDER BY expires DESC, id",
    ).iterate(this.instance, Date.now());
    const games = [];
    for (const row of rows) {
      const room: Room = JSON.parse(String(row.data));
      if (recent && recent.length < 5 && player.owner && room.host === player.id &&
        room.winner && room.moves.length && !room.agent?.away) {
        recent.push({ id: room.id, count: room.moves.length, winner: room.winner });
      }
      if (
        room.winner || (!room.guest && !room.invitation) ||
        !occupiedSeat(room, player)
      ) continue;
      const { id, me, waiting, turn, moves, expires } = view(room, player);
      games.push({
        id,
        me,
        waiting,
        turn,
        count: moves.length,
        revision: room.revision,
        expires,
        ...(isComputer(room) && { ai: true, ...(room.guest === pine && { xllm: true }) }),
        ...(room.agent && player.owner && { agent: room.agent.opponent.name }),
        ...(room.agent?.away && { away: true }),
        ...(room.agent?.challenge && { challenge: challengeState(room) }),
      });
    }
    return games.sort((a, b) =>
      Number(a.waiting) - Number(b.waiting) || b.expires - a.expires
    );
  }
  save(room: Room) {
    this.persist(room);
  }
  put(room: Room, arrived = Date.now(), decision?: Decision, waitMs?: number) {
    this.persist(room, arrived, decision, waitMs);
  }
  private persist(
    room: Room,
    arrived?: number,
    decision?: Decision,
    waitMs?: number,
  ) {
    const { id, expires, rules } = room;
    const args = [this.instance, id];
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        arrived !== undefined && room.guest && !room.resigned &&
        room.winner !== "ended"
      ) {
        const undo = rules.undos.at(-1);
        const ply = room.moves.length;
        if (undo && undo.revision === room.revision) {
          const removed = this.analysis(room).find((turn) => turn.ply > ply);
          if (removed) {
            undo.removed = {
              ply: removed.ply,
              ai: removed.ai,
              late: removed.late,
            };
          }
          this.db.prepare(
            "DELETE FROM history WHERE instance=? AND id=? AND ply>?",
          )
            .run(...args, ply);
          this.db.prepare(
            "UPDATE history SET started=? WHERE instance=? AND id=? AND ply=?",
          )
            .run(now, ...args, ply);
        }
        this.db.prepare(`INSERT INTO history
          (instance,id,expires,ply,arrived,started,wait_ms,decision) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(instance,id,ply) DO NOTHING`).run(
          ...args,
          expires,
          ply,
          Math.round(arrived),
          now,
          waitMs ?? null,
          decision ? JSON.stringify(decision) : null,
        );
      }
      this.db.prepare("INSERT OR REPLACE INTO rooms VALUES(?,?,?,?)")
        .run(...args, expires, JSON.stringify(room));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  state(room: Room, player: Actor) {
    const snapshot = view(room, player);
    const times = Array<number | null>(room.moves.length).fill(null);
    let previous: number | undefined,
      since: number | undefined,
      waitMs: number | undefined;
    for (
      const row of this.db.prepare(
        "SELECT ply,arrived,started,wait_ms FROM history WHERE instance=? AND id=? ORDER BY ply",
      ).iterate(this.instance, room.id)
    ) {
      const ply = Number(row.ply);
      if (ply > room.moves.length) break;
      if (previous === ply - 1 && since !== undefined) {
        times[ply - 1] = Math.max(0, Number(row.arrived) - since);
      }
      previous = ply;
      since = Number(row.started);
      waitMs = row.wait_ms === null ? undefined : Number(row.wait_ms);
    }
    const activeMs =
      snapshot.turn && previous === room.moves.length && since !== undefined
        ? Math.max(0, Date.now() - since)
        : null;
    return { ...snapshot, clock: { times, activeMs }, aiWaitMs: waitMs };
  }
  late(id: string, ply: number, answer: Choice, revision = ply + 1) {
    const room = this.get(id);
    const removed = room.rules.undos.find((u) =>
      u.revision > revision && u.removed?.ply === ply
    )?.removed;
    if (removed) {
      if (!removed.late && removed.ai.reason === "timeout") {
        removed.late = answer;
        this.save(room);
      }
      return;
    }
    this.db.prepare(
      `UPDATE history SET late=? WHERE instance=? AND id=? AND ply=? AND late IS NULL AND expires>? AND json_extract(decision,'$.reason')='timeout'`,
    )
      .run(JSON.stringify(answer), this.instance, id, ply, Date.now());
  }
  analysis(room: Room) {
    const entries = [];
    for (
      const row of this.db.prepare(
        "SELECT ply,decision,late FROM history WHERE instance=? AND id=? AND decision IS NOT NULL ORDER BY ply",
      ).iterate(this.instance, room.id)
    ) {
      const ply = Number(row.ply);
      const undo = room.rules.undos.findLast((u) => u.keep < ply);
      entries.push({
        ply,
        revision: undo ? undo.revision + ply - undo.keep : ply + 1,
        ai: JSON.parse(String(row.decision)) as Decision,
        late: row.late ? JSON.parse(String(row.late)) as Choice : undefined,
      });
    }
    return entries;
  }
  stats(owner: string, id: string | null) {
    const games = this.db.prepare(
      "SELECT data FROM rooms WHERE instance=? AND expires>? AND (? IS NULL OR id=?) ORDER BY expires DESC",
    ).iterate(this.instance, Date.now(), id, id);
    const matches = [];
    for (const row of games) {
      const room: Room = JSON.parse(String(row.data));
      if (room.host === owner && isComputer(room)) {
        const discarded = room.rules.undos.flatMap((u) =>
          u.removed ? [u.removed] : []
        );
        matches.push({ room, turns: [...discarded, ...this.analysis(room)] });
      }
    }
    return compareModels(matches);
  }
  purge() {
    for (
      const name of ["rooms", "history"]
    ) {
      this.db.prepare(
        "DELETE FROM " + name + " WHERE instance=? AND expires<=?",
      ).run(
        this.instance,
        Date.now(),
      );
    }
  }
  close() {
    this.db.close();
  }
}
