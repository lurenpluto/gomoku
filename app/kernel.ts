import { buckyos, KEventClient, MsgQueueClient } from "./sdk.ts";

export type Delivery = "kevent+kmsg" | "kmsg" | "fallback";
export interface Notifications {
  bucketReader?(id: string, signal: AbortSignal): Promise<Receiver>;
  start(): Promise<void>;
  publish(): Promise<Delivery>;
  close(): Promise<void>;
}

type Receiver = {
  pullEvent(ms: number): Promise<{ data: unknown } | null>;
  close(): Promise<void>;
};
type Subscription = { urn: string; sub: string; reader: Receiver };
type Token = () => Promise<string | undefined>;

export class Kernel implements Notifications {
  private queue;
  private events;
  private eventid;
  private pending = new Map<string, (source: Delivery) => void>();
  private connection?: Promise<Subscription>;
  private idle?: ReturnType<typeof setTimeout>;
  private listening?: Promise<void>;

  constructor(
    private app: string,
    private owner: string,
    private api: string,
    private token: Token = () => Promise.resolve(undefined),
  ) {
    const fetcher = (input: RequestInfo | URL, init?: RequestInit) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(3000) });
    this.queue = new MsgQueueClient(
      new buckyos.kRPCClient(api + "/kmsg", null, null, {
        sessionTokenProvider: token,
        fetcher,
      }),
    );
    this.events = new KEventClient({
      mode: "browser",
      streamUrl: api + "/kevent",
      sessionTokenProvider: token,
    });
    this.eventid = `/users/${owner}/apps/${app}/gomoku/${crypto.randomUUID()}`;
  }

  bucketReader(id: string, signal: AbortSignal) {
    return this.events.createEventReader("/bucket/" + id, {
      keepaliveMs: 1000,
      signal,
    });
  }

  private async connect(): Promise<Subscription> {
    const urn = await this.queue.createQueue(
      "gomoku-" + crypto.randomUUID(),
      this.app,
      "did:bns:" + this.owner,
      {
        max_messages: 128,
        retention_seconds: 120,
        keep_acked: false,
        sync_write: false,
        other_app_can_read: false,
        other_app_can_write: false,
        other_user_can_read: false,
        other_user_can_write: false,
      },
    );
    try {
      const sub = await this.queue.subscribe({
        queueUrn: urn,
        userId: this.owner,
        appId: this.app,
        position: "Earliest",
      });
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 3000);
      try {
        const reader = await this.events.createEventReader(this.eventid, {
          keepaliveMs: 1000,
          signal: abort.signal,
        });
        return { urn, sub, reader };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      await this.queue.deleteQueue(urn);
      throw error;
    }
  }

  async start() {
    if (!this.connection) {
      this.connection = this.connect();
      this.listening = this.consume(this.connection);
    }
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.close(), 60000);
    await this.connection;
  }

  private async consume(connection: Promise<Subscription>) {
    try {
      const channel = await connection;
      while (this.connection === connection) {
        const started = performance.now();
        const event = await channel.reader.pullEvent(1200);
        if (this.connection !== connection) return;
        if (!event && performance.now() - started < 1000) {
          throw Error("kevent stream closed");
        }
        if (!this.pending.size) continue;
        const batch = await this.queue.fetchMessages(channel.sub, 32, false);
        if (!batch.length) continue;
        await this.queue.commitAck(channel.sub, batch.at(-1)!.index);
        for (const message of batch) {
          const key = message.headers?.nonce;
          const wake = this.pending.get(key);
          if (wake) wake(event?.data === key ? "kevent+kmsg" : "kmsg");
        }
      }
    } catch {
      if (this.connection === connection) void this.close();
    }
  }

  async publish(): Promise<Delivery> {
    const key = crypto.randomUUID();
    try {
      await this.start();
      const channel = await this.connection;
      if (!channel) return "fallback";
      const received = Promise.withResolvers<Delivery>();
      this.pending.set(key, received.resolve);
      const timer = setTimeout(() => received.resolve("fallback"), 3500);
      try {
        await this.queue.postMessage(channel.urn, {
          index: 0,
          created_at: Date.now(),
          payload: [],
          headers: { nonce: key },
        });
        const token = await this.token();
        const headers = new Headers({ "content-type": "application/json" });
        if (token) headers.set("authorization", "Bearer " + token);
        void fetch(this.api + "/kevent/publish", {
          method: "POST",
          headers,
          body: JSON.stringify({ eventid: this.eventid, data: key }),
          signal: AbortSignal.timeout(2000),
        }).then((r) => r.body?.cancel()).catch(() => {});
        return await received.promise;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return "fallback";
    } finally {
      this.pending.delete(key);
    }
  }

  async close() {
    const connection = this.connection;
    if (!connection) return;
    this.connection = undefined;
    clearTimeout(this.idle);
    for (const resolve of this.pending.values()) resolve("fallback");
    const listening = this.listening;
    const channel = await connection.catch(() => null);
    if (!channel) return;
    await channel.reader.close();
    await listening;
    await this.queue.deleteQueue(channel.urn).catch(() =>
      console.warn("kmsg 测试队列清理失败")
    );
  }
}
