import assert from "node:assert/strict";
import { makeApp } from "../app/server.ts";
import { development } from "../dev.ts";

export function serve(options: Parameters<typeof makeApp>[0] = development()) {
  const app = makeApp(options);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    app.fetch,
  );
  const base = "http://127.0.0.1:" + server.addr.port;
  function client(id: string) {
    return async function request(
      path: string,
      data?: unknown,
      status?: number,
    ) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-gomoku": "1",
      };
      if (options.platform) headers.authorization = "Bearer " + id;
      else headers["x-player"] = id.repeat(48);
      const response = await fetch(base + "/api/rooms" + path, {
        method: data === undefined ? "GET" : "POST",
        headers,
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(10000),
      });
      const result = await response.json();
      assert.equal(
        response.status,
        status ?? (path === "" && data !== undefined ? 201 : 200),
        path + " " + JSON.stringify(result),
      );
      return result;
    };
  }
  return {
    client,
    base,
    async close() {
      const draining = server.shutdown();
      await app.close();
      await draining;
    },
  };
}

export async function players(server: ReturnType<typeof serve>) {
  const black = server.client("a"), white = server.client("b");
  const { state } = await black("", {});
  const path = "/" + state.id;
  const secret = state.invitation.split("#invite=")[1];
  return { black, white, path, secret };
}
export const delay = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
