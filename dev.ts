import { Problem, Rooms } from "./app/game.ts";
import { Kernel } from "./app/kernel.ts";
import { listen } from "./app/server.ts";

export function development(
  path = ":memory:",
  api = "http://127.0.0.1:3180/kapi",
) {
  return {
    rooms: new Rooms(path, "local"),
    platform: null,
    kernel: new Kernel("gomoku.local", "gomokutest", api),
    developer(req: Request) {
      const id = req.headers.get("x-player") ?? "";
      if (!/^[a-f0-9]{48}$/.test(id)) {
        throw new Problem(401, "本地玩家凭证无效");
      }
      return { id, owner: true };
    },
  };
}
if (import.meta.main) {
  Deno.mkdirSync(".local", { recursive: true });
  const host = Deno.env.get("GOMOKU_HOST") || "127.0.0.1";
  const port = Number(Deno.env.get("GOMOKU_PORT") || 8777);
  listen(development(".local/games.sqlite"), host, port);
}
