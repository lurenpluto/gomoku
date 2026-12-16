import type { Chat } from "../app/ai.ts";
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
      routing: {
        list: () =>
          Promise.resolve({
            groups: [
              {
                group_id: "private-route",
                version: 1,
                updated_at_ms: 1,
                name: "快速对战",
                usecases: { "llm.chat": { model: "test-model:reasoning-low@private-provider" } },
              },
              { group_id: "private-inherit", version: 1, updated_at_ms: 2, name: "日常对局" },
            ],
          }),
        resolve: (id) =>
          Promise.resolve(
            id === "private-route"
              ? "test-model:reasoning-low@private-provider"
              : "test-model:reasoning-medium@private-provider",
          ),
      },
      listModels: () =>
        Promise.resolve({
          models: [
            "test-model:reasoning-medium@private-provider",
            "test-model:reasoning-low@private-provider",
            "local/stone-7b@private-local",
          ].map((exact_model) => ({
            exact_model,
            api_types: ["llm"],
            capabilities: { json_schema: true },
            provider_profile_id: exact_model.startsWith("local") ? "ollama" : "openai",
          })),
        }),
      verify: (token) => Promise.resolve(token.startsWith("test.")),
      issue: () => {
        throw Error("unexpected invite");
      },
      async chat(q): ReturnType<Chat> {
        if (q.tools?.length) {
          await delay(400);
          return {
            status: "succeeded",
            task_id: "private-task",
            usage: { input_tokens: 80, output_tokens: 25, reasoning_tokens: 5 },
            message: { role: "assistant", content: [
              { type: "tool_use", name: "compare_moves", args: { points: [97, 111, 113, 127] }, call_id: "private-call" },
              { type: "tool_use", name: "simulate_reply", args: { point: 97, reply: 111 }, call_id: "private-line" },
            ] },
            route_trace: { attempts: [], final_model: "test-model:reasoning-low@private-provider" },
          };
        }
        const followup = q.messages.at(-1)?.role === "tool";
        const input = q.messages.find((m) => m.role === "user")!.content[0];
        if (input.type !== "text") throw Error();
        const { moves, choices } = JSON.parse(input.text.split("\n").at(-1)!);
        await delay(followup ? 2200 : moves.length === 7 ? 15500 : 550);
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
            final_model: "exact_model" in q
              ? q.exact_model
              : q.route_group === "private-route"
              ? "test-model:reasoning-low@private-provider"
              : "test-model:reasoning-medium@private-provider",
          },
        };
      },
    },
  },
  "127.0.0.1",
  0,
);
console.log(server.addr.port, installed.addr.port);
