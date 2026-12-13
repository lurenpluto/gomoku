import { listen } from "../app/server.ts";
import { development } from "../dev.ts";
import { delay } from "./support.ts";
const server = listen(development(), "127.0.0.1", 0);
const { rooms, kernel } = development();
const installed = listen(
  {
    rooms,
    kernel,
    platform: {
      owner: "alice",
      instance: "gomoku@alice",
      zone: "zone.invalid",
      verify: (token) => Promise.resolve(token.startsWith("test.")),
      issue: () => {
        throw Error("unexpected invite");
      },
      async chat(q) {
        const input = q.messages[0].content[0];
        if (input.type !== "text") throw Error();
        const { moves, choices } = JSON.parse(input.text.split("\n").at(-1)!);
        await delay(moves.length === 7 ? 15500 : 550);
        if (moves.length === 3) throw { code: "quota_exhausted" };
        return {
          status: "succeeded",
          task_id: "private-task",
          usage: { input_tokens: 120, output_tokens: 8, reasoning_tokens: 4 },
          message: {
            role: "assistant",
            content: [{
              type: "text",
              text: JSON.stringify({
                point: choices[moves.length === 7 ? 2 : 0],
                intent: "布局",
              }),
            }, {
              type: "thinking",
              provider_metadata: { encrypted_content: "private" },
            }],
          },
          route_trace: {
            attempts: [],
            final_model: "test-model:reasoning-medium@private-provider",
          },
        };
      },
    },
  },
  "127.0.0.1",
  0,
);
console.log(server.addr.port, installed.addr.port);
