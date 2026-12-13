import { DatabaseSync } from "node:sqlite";
import { timingSafeEqual } from "node:crypto";

export class Problem extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type Color = "black" | "white";
export type Actor = {
  id: string;
  owner: boolean;
  share?: string;
  expires?: number;
};
export const computer: Actor = { id: "system:aicc", owner: false };
export type Room = {
  id: string;
  host: string;
  guest: string | null;
  revision: number;
  expires: number;
  moves: number[];
  winner: Color | "draw" | null;
  line: number[];
  resigned: boolean;
  secret: string;
  invitation: string;
  share: string;
  pending: string[];
};

export function create(host: string): Room {
  return {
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
  return room.guest === computer.id;
}

function occupiedSeat(room: Room, player: Actor): Color | undefined {
  if (player.owner && room.host === player.id) return "black";
  if (isComputer(room)) return player === computer ? "white" : undefined;
  if (
    room.guest === player.id &&
    (room.share ? room.share === player.share : !player.share)
  ) return "white";
}
export function seat(room: Room, player: Actor): Color {
  const color = occupiedSeat(room, player);
  if (!color) throw new Problem(403, "请从有效的邀请链接进入棋局");
  return color;
}
export function join(room: Room, id: string) {
  if (id === room.host) throw new Problem(403, "请使用另一个账号接受邀请");
  if (room.guest && room.guest !== id) throw new Problem(409, "已有好友入座");
  if (room.guest) return false;
  room.guest = id;
  room.pending = [];
  room.revision++;
  return true;
}

export function view(room: Room, player: Actor) {
  const me = seat(room, player);
  const { id, revision, moves, winner, line, resigned, expires } = room;
  const waiting = !room.guest;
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
    line,
    resigned,
    expires,
    waiting,
    turn,
    ...(isComputer(room) && { ai: true }),
    invitation: waiting && me === "black" ? room.invitation : undefined,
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
  type: "move" | "resign";
  revision: number;
  point?: number;
};
export function play(room: Room, player: Actor, input: Command) {
  const me = seat(room, player);
  if (!room.guest || room.winner) throw new Problem(409, "当前对局不能落子");
  if (input?.revision !== room.revision) {
    throw new Problem(409, "棋局已更新，请重新确认");
  }
  if (input.type === "resign") {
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
    room.moves.push(p);
    room.line = five(room.moves);
    if (room.line.length) room.winner = me;
    else if (room.moves.length === 225) room.winner = "draw";
  } else throw new Problem(400, "未知操作");
  room.revision++;
}

export class Rooms {
  private db: DatabaseSync;
  constructor(path: string, private instance: string) {
    this.db = new DatabaseSync(path);
    const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
    if (version === 0) {
      this.db.exec(`BEGIN;
        CREATE TABLE rooms (instance TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL,
          data TEXT NOT NULL, PRIMARY KEY(instance,id));
        PRAGMA user_version=1; COMMIT;`);
    } else if (version !== 1) throw Error("不支持的棋局数据版本");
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
  active(player: Actor) {
    const rows = this.db.prepare(
      "SELECT data FROM rooms WHERE instance=? AND expires>? ORDER BY expires DESC, id",
    ).iterate(this.instance, Date.now());
    const games = [];
    for (const row of rows) {
      const room: Room = JSON.parse(String(row.data));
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
        expires,
        ...(isComputer(room) && { ai: true }),
      });
    }
    return games.sort((a, b) => Number(a.waiting) - Number(b.waiting));
  }
  put(room: Room) {
    this.db.prepare("INSERT OR REPLACE INTO rooms VALUES(?,?,?,?)")
      .run(this.instance, room.id, room.expires, JSON.stringify(room));
  }
  purge() {
    this.db.prepare("DELETE FROM rooms WHERE instance=? AND expires<=?").run(
      this.instance,
      Date.now(),
    );
  }
  close() {
    this.db.close();
  }
}
