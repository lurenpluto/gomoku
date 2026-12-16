const lines: number[][] = [];
const through = Array.from({ length: 225 }, () => [] as number[]);
for (let p = 0; p < 225; p++) {
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 1]]) {
    const x = p % 15 + 4 * dx, y = Math.floor(p / 15) + 4 * dy;
    if (x < 0 || x >= 15 || y >= 15) continue;
    const line = Array.from({ length: 5 }, (_, i) => p + i * (dy * 15 + dx));
    for (const point of line) through[point].push(lines.length);
    lines.push(line);
  }
}

export function evaluate(moves: number[], point: number) {
  const board = new Uint8Array(225);
  moves.forEach((p, i) => board[p] = i % 2 ? 2 : 1);
  let attack = 0, block = 0, threes = 0;
  const wins = new Set<number>();
  for (const index of through[point]) {
    let black = 0, white = 0, empty = -1;
    for (const p of lines[index]) {
      if (board[p] === 1) black++;
      else if (board[p] === 2) white++;
      else if (p !== point) empty = p;
    }
    if (!white) block = Math.max(block, black);
    if (black) continue;
    attack = Math.max(attack, white + 1);
    if (white === 2) threes++;
    if (white === 3) wins.add(empty);
  }
  return { point, attack, block, threes, wins: [...wins] };
}

const depth = 3;
const fork = -1;
type Attack = { turns: number; points: number[] };

export function shortlist(moves: number[], autoTactics = true) {
  const board = new Uint8Array(225);
  const black = new Uint8Array(lines.length),
    white = new Uint8Array(lines.length);
  function place(p: number, side: Uint8Array, delta: 1 | -1) {
    board[p] = delta === 1 ? 1 : 0;
    for (const i of through[p]) side[i] += delta;
  }
  moves.forEach((p, i) => place(p, i % 2 ? white : black, 1));

  const score = new Int32Array(225);
  const win = new Set<number>(), block = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (black[i] && white[i]) continue;
    for (const p of lines[i]) {
      if (board[p]) continue;
      if (white[i] === 4) win.add(p);
      if (black[i] === 4) block.add(p);
      score[p] += [0, 2, 20, 300, 5000][white[i]] +
        [0, 1, 18, 250, 4500][black[i]];
    }
  }
  const center = (p: number) =>
    (p % 15 - 7) ** 2 + (Math.floor(p / 15) - 7) ** 2;
  const rank = (a: number, b: number) =>
    score[b] - score[a] || center(a) - center(b);
  if (autoTactics && (win.size || block.size)) {
    return {
      choices: [...(win.size ? win : block)].sort(rank).slice(0, 8),
      tactic: win.size ? "win" : "block",
    };
  }

  function attack(
    side: Uint8Array,
    other: Uint8Array,
    left: number,
  ): Attack | undefined {
    const replies = new Map<number, number>();
    function add(p: number, q: number) {
      const previous = replies.get(p);
      replies.set(p, previous !== undefined && previous !== q ? fork : q);
    }
    let must: number | undefined;
    for (let i = 0; i < lines.length; i++) {
      if (other[i] === 4 && !side[i]) {
        const p = lines[i].find((p) => !board[p])!;
        if (must !== undefined && must !== p) return;
        must = p;
      }
      if (side[i] !== 3 || other[i]) continue;
      const [p, q] = lines[i].filter((p) => !board[p]);
      add(p, q);
      add(q, p);
    }
    const doubles: number[] = [];
    for (const [p, q] of replies) {
      if ((must === undefined || p === must) && q === fork) doubles.push(p);
    }
    if (doubles.length) return { turns: 1, points: doubles };
    if (left === 1) return;
    let best: Attack | undefined;
    for (const [p, q] of replies) {
      if (must !== undefined && p !== must) continue;
      place(p, side, 1);
      place(q, other, 1);
      const next = attack(side, other, left - 1);
      place(q, other, -1);
      place(p, side, -1);
      if (!next) continue;
      const turns = next.turns + 1;
      if (!best || turns < best.turns) best = { turns, points: [p] };
      else if (turns === best.turns) best.points.push(p);
    }
    return best;
  }

  const options = Array.from(board.keys()).filter((p) => !board[p]).sort(rank);
  const ordinary = { choices: options.slice(0, 8), tactic: undefined };
  if (!autoTactics || moves.length < 5) return ordinary;
  const finish = attack(white, black, depth);
  if (finish) {
    return {
      choices: finish.points.sort(rank).slice(0, 8),
      tactic: finish.turns === 1 ? "fork" : "force",
    };
  }
  const threat = attack(black, white, depth);
  if (!threat) return ordinary;
  let longest = 0;
  const choices: number[] = [];
  for (const p of options) {
    place(p, white, 1);
    const loss = attack(black, white, depth)?.turns ?? Infinity;
    place(p, white, -1);
    if (loss < longest) continue;
    if (loss > longest) {
      longest = loss;
      choices.length = 0;
    }
    if (choices.length < 8) choices.push(p);
    if (choices.length === 8 && longest === Infinity) break;
  }
  return {
    choices,
    tactic: longest !== Infinity
      ? "delay"
      : threat.turns === 1
      ? "guard"
      : "guard_chain",
  };
}
