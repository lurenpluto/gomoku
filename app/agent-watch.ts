import {
  type AgentBridge,
  type AgentError,
  type AgentResult,
  bounded,
  bucketError,
  turnKey,
  validateMove,
} from "./agent.ts";
import { type Room, type Rooms } from "./game.ts";
import type { Notifications } from "./kernel.ts";

export function watchMoves(
  bridge: AgentBridge,
  rooms: Rooms,
  kernel: Notifications,
  changed: (room: Room) => void,
  submit: (room: Room, point: number, via: AgentResult["via"]) => void,
) {
  const watching = new Map<string, AbortController>();
  function stop(id: string) {
    watching.get(id)?.abort();
    watching.delete(id);
  }
  function start(room: Room) {
    const { id, agent } = room;
    const turn = agent?.pending;
    if (!agent || !turn?.sent || turn.error || room.winner) return;
    stop(id);
    const control = new AbortController();
    watching.set(id, control);
    const { signal } = control;
    const key = turnKey(turn.request);
    const deadline = Math.min(room.expires, turn.sent + agent.waitMs);
    let busy = false, notified = false, failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    function current() {
      if (signal.aborted) return;
      try {
        const live = rooms.get(id);
        if (live.agent?.pending?.request === turn!.request && !live.winner) {
          return live;
        }
      } catch {
        stop(id);
        return;
      }
      stop(id);
    }
    function pause(reason: AgentError) {
      const live = current();
      if (!live?.agent?.pending) return;
      stop(id);
      live.agent.pending.error = reason;
      live.agent.sequence++;
      rooms.save(live);
      changed(live);
    }
    const expiry = setTimeout(
      () => pause("timeout"),
      Math.max(0, deadline - Date.now()),
    );
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      clearTimeout(expiry);
    }, { once: true });

    async function check(via: "poll" | "kevent") {
      if (busy || signal.aborted) return;
      if (Date.now() >= deadline) return pause("timeout");
      busy = true;
      notified = false;
      clearTimeout(timer);
      try {
        const answer = await bounded(bridge.read(key, agent!.opponent.id), 8000, signal);
        const live = current();
        if (!live) return;
        if (Date.now() >= deadline) return pause("timeout");
        const point = validateMove(answer, live);
        submit(live, point, via);
        return;
      } catch (error) {
        if (signal.aborted) return;
        const reason = bucketError(error);
        if (!reason) failures = 0;
        else if (reason !== "storage" || ++failures >= 3) return pause(reason);
      } finally {
        busy = false;
      }
      if (!signal.aborted) {
        timer = setTimeout(
          () => void check(notified ? "kevent" : "poll"),
          notified ? 0 : 2000,
        );
      }
    }
    async function events() {
      const reader = await kernel.bucketReader?.(bridge.bucketId, signal);
      if (!reader) return;
      try {
        while (!signal.aborted) {
          const t = performance.now();
          const event = await reader.pullEvent(2500);
          if (!event && performance.now() - t < 2000) return;
          const data = event?.data as
            | { key?: string; event?: string }
            | undefined;
          if (data?.key !== key || data.event !== "object_created") continue;
          notified = true;
          void check("kevent");
          return;
        }
      } finally {
        await reader.close();
      }
    }
    void events().catch(() => {});
    void check("poll");
  }

  for (const room of rooms.activeAgents()) start(room);
  return {
    start,
    stop,
    close() {
      for (const id of watching.keys()) stop(id);
    },
  };
}
