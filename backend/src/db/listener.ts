import pg from "pg";
import type { Logger } from "../logger.ts";

/**
 * Postgres notification channels. A transaction that sends one is delivered only when it commits,
 * so a listener never hears about a change that was rolled back.
 */
export const CHANNELS = {
  /** Payload: an order id. Sent with every entry added to an order's history. */
  orderChanged: "tomato_order_changed",
  /** No payload. Sent when a dispatch job is queued or made due, so an idle worker loop wakes at once. */
  dispatchWake: "tomato_dispatch_wake",
} as const;

export interface Listener {
  on(channel: string, handler: (payload: string) => void): void;
  /** Runs after a lost connection comes back. Notifications sent while it was down are lost, so re-read state here. */
  onReconnect(handler: () => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * One dedicated connection per process that LISTENs on the channels above. Every API instance
 * hears every notification, so a change made through one instance reaches streams held by another.
 */
export function createListener(connectionString: string, { ssl = false } = {}, log: Logger): Listener {
  const handlers = new Map<string, Set<(payload: string) => void>>();
  const reconnectHandlers: (() => void)[] = [];
  let client: pg.Client | undefined;
  let stopped = false;
  let failures = 0;
  let retryTimer: NodeJS.Timeout | undefined;

  const listenSql = (channel: string) => {
    if (!/^[a-z_]+$/.test(channel)) throw new Error(`Bad channel name: ${channel}`);
    return `LISTEN ${channel}`;
  };

  async function connect(): Promise<void> {
    const next = new pg.Client({ connectionString, ssl });
    next.on("notification", (message) => {
      for (const handler of handlers.get(message.channel) ?? []) {
        try {
          handler(message.payload ?? "");
        } catch (error) {
          log.error({ err: error, channel: message.channel }, "notification handler failed");
        }
      }
    });
    next.on("error", (error) => {
      log.error({ err: error }, "listener connection failed");
      lost(next);
    });
    next.on("end", () => lost(next));
    try {
      await next.connect();
      for (const channel of handlers.keys()) await next.query(listenSql(channel));
    } catch (error) {
      await next.end().catch(() => {});
      throw error;
    }
    client = next;
    failures = 0;
  }

  function lost(dead: pg.Client): void {
    if (dead !== client || stopped) return;
    client = undefined;
    dead.end().catch(() => {});
    retry();
  }

  function retry(): void {
    const delay = Math.min(30_000, 500 * 2 ** failures);
    failures += 1;
    retryTimer = setTimeout(async () => {
      if (stopped) return;
      try {
        await connect();
        log.info({}, "listener reconnected");
        for (const handler of reconnectHandlers) handler();
      } catch (error) {
        log.error({ err: error, retryInMs: Math.min(30_000, 500 * 2 ** failures) }, "listener reconnect failed");
        retry();
      }
    }, delay);
  }

  return {
    on(channel, handler) {
      const known = handlers.has(channel);
      if (!known) handlers.set(channel, new Set());
      handlers.get(channel)!.add(handler);
      if (!known && client) {
        client.query(listenSql(channel)).catch((error) => log.error({ err: error, channel }, "LISTEN failed"));
      }
    },
    onReconnect(handler) {
      reconnectHandlers.push(handler);
    },
    async start() {
      stopped = false;
      if (!client) await connect();
    },
    async stop() {
      stopped = true;
      clearTimeout(retryTimer);
      const current = client;
      client = undefined;
      await current?.end().catch(() => {});
    },
  };
}
