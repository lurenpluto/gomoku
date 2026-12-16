import { agentSeat, awayBlack, type Command, play, Problem, type Room } from "./game.ts";

export function awayGame(origin: unknown, board: unknown, limit: number) {
  if (
    typeof origin !== "string" || origin.length > 255 ||
    !/^(?:https:\/\/gomoku\.[a-z0-9.-]+|http:\/\/(?:localhost|127\.0\.0\.1))(?::[0-9]{1,5})?$/.test(origin) ||
    !URL.canParse(origin) || new URL(origin).origin !== origin ||
    typeof board !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(board) ||
    ![10, 30, 60, 120].includes(limit)
  ) throw new Problem(400, "请核对好友棋盘来源和授权上限");
  return { origin, board, revision: 0, imported: 0, limit, used: 0 };
}

export type Snapshot = {
  board: string;
  origin: string;
  moves: number[];
  revision: number;
};

export function importBoard(room: Room, history: unknown) {
  if (!room.agent?.away || !Array.isArray(history) || history.length % 2 || history.length > 224) {
    throw new Problem(400, "应战前的棋谱必须是完整回合");
  }
  for (const point of history) {
    play(room, room.moves.length % 2 ? agentSeat : awayBlack, {
      type: "move", revision: room.revision, point,
    });
    if (room.winner) throw new Problem(409, "原棋盘已终局");
  }
  room.agent.away.imported = history.length / 2;
}

export function mirror(room: Room, input: Snapshot): Command {
  const away = room.agent?.away;
  const { moves, revision } = input;
  if (
    !away || input.board !== away.board || input.origin !== away.origin ||
    Object.keys(input).length !== 4 ||
    !Array.isArray(moves) || moves.length > 225 ||
    moves.some((p) => !Number.isInteger(p) || p < 0 || p > 224) ||
    new Set(moves).size !== moves.length ||
    !Number.isSafeInteger(revision) || revision <= moves.length || revision > 256
  ) throw new Problem(400, "无效的好友棋谱");
  if (room.winner || revision <= away.revision) {
    throw new Problem(409, "该棋谱已处理");
  }
  const keep = moves.length - moves.length % 2;
  if (
    keep > room.moves.length ||
    !room.moves.slice(0, keep).every((p, i) => p === moves[i])
  ) throw new Problem(409, "好友棋谱不一致，已暂停应战");
  if (keep < room.moves.length) {
    if (revision - away.revision < 1 + moves.length % 2) {
      throw new Problem(409, "缺少悔棋版本");
    }
    const remaining = Math.ceil((room.moves.length - keep) / 2) - 1;
    const next = revision - moves.length % 2 - remaining;
    if (next <= away.revision) throw new Problem(409, "无法确认悔棋顺序");
    away.revision = next;
    return { type: "undo", revision: room.revision };
  }
  if (moves.length !== keep + 1) throw new Problem(409, "等待好友落黑棋");
  away.revision = revision;
  return { type: "move", point: moves[keep], revision: room.revision };
}
