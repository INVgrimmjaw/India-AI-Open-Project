import { CHANNELS, type Listener } from "../../db/listener.ts";
import type { Pool } from "../../db/pool.ts";
import type { Logger } from "../../logger.ts";
import { FINISHED_STATUSES, loadFacts, type OrderFacts } from "./facts.ts";
import { replay, type HistoryStep } from "./replay.ts";
import { trackingView, type TrackingEvent, type TrackingEventType } from "./view.ts";

/** One open connection following one order. */
export interface TrackingStream {
  send(event: TrackingEvent): void;
  heartbeat(): void;
  end(): void;
}

export interface HubSettings {
  offlineAfterS: number;
  /** How often to read the positions of riders being followed. */
  pollMs: number;
  /** How often to recheck the ETA and to keep idle connections open. */
  heartbeatMs?: number;
}

interface Entry {
  facts: OrderFacts;
  streams: Set<TrackingStream>;
  /** What the streams were last told, to decide whether a timed update is worth sending. */
  sentArrivalMs: number | null;
  sentOnline: boolean | null;
  refreshing: boolean;
  again: boolean;
}

/** A timed update is sent only when the ETA has moved at least this much, or the rider went on or offline. */
const ETA_RESEND_MS = 30_000;

/**
 * The realtime gateway inside each API process. It holds the open tracking streams and keeps each
 * one current from three sources:
 *
 * - Order changes (status, rider assigned, payment) arrive as Postgres notifications. Every API
 *   instance hears them, whichever instance made the change.
 * - Rider positions are read in one query per interval, for followed riders only. A location ping
 *   stays a single-row write with no notification, however many riders are pinging.
 * - A timer rechecks the ETA as time passes and keeps idle connections open.
 */
export function createTrackingHub(pool: Pool, listener: Listener, settings: HubSettings, log: Logger) {
  const heartbeatMs = settings.heartbeatMs ?? 15_000;
  const entries = new Map<string, Entry>();
  let pollTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;

  listener.on(CHANNELS.orderChanged, (orderId) => {
    if (entries.has(orderId)) void refresh(orderId);
  });
  listener.onReconnect(() => {
    for (const orderId of entries.keys()) void refresh(orderId);
  });

  /** Sends `facts` (by default the latest) to every stream on the entry. Ends them if the order is finished. */
  function broadcast(entry: Entry, type: TrackingEventType, facts: OrderFacts = entry.facts): void {
    const view = trackingView(facts, new Date(), settings.offlineAfterS);
    entry.sentArrivalMs = view.eta.arrives_at ? Date.parse(view.eta.arrives_at) : null;
    entry.sentOnline = view.rider?.online ?? null;
    const event = { type, ...view };
    for (const stream of entry.streams) stream.send(event);
    if (FINISHED_STATUSES.has(facts.status)) close(entry);
  }

  function close(entry: Entry): void {
    for (const stream of entry.streams) stream.end();
    entry.streams.clear();
    if (entries.get(entry.facts.id) === entry) entries.delete(entry.facts.id);
    stopTimersIfIdle();
  }

  /**
   * Re-reads an order after a notification. Notifications that arrive during a read are folded into
   * one more read, and the history entries since the last read are replayed, so every change still
   * reaches the streams as its own event, in commit order.
   */
  async function refresh(orderId: string): Promise<void> {
    const entry = entries.get(orderId);
    if (!entry) return;
    if (entry.refreshing) {
      entry.again = true;
      return;
    }
    entry.refreshing = true;
    try {
      do {
        entry.again = false;
        const [fresh] = await loadFacts(pool, [orderId]);
        if (entries.get(orderId) !== entry) return;
        if (!fresh) return close(entry);
        const before = entry.facts;
        let changes: OrderFacts[] = [];
        if (fresh.last_event_id > before.last_event_id) {
          // Each order's changes take its row lock, so its history ids run in commit order.
          const { rows } = await pool.query<HistoryStep>(
            `SELECT id, type, to_status, created_at, details->>'rider_id' AS rider_id
             FROM order_events WHERE order_id = $1 AND id > $2 AND id <= $3 ORDER BY id`,
            [orderId, before.last_event_id, fresh.last_event_id],
          );
          changes = replay(before, rows);
        }
        if (entries.get(orderId) !== entry) return;
        entry.facts = fresh;
        // Every change but the last is sent as it was. The last is sent as just read, which is complete.
        for (const state of changes.slice(0, -1)) {
          broadcast(entry, "status", state);
          if (entries.get(orderId) !== entry) return;
        }
        const visible =
          changes.length > 0 ||
          fresh.status !== before.status ||
          fresh.rider_id !== before.rider_id ||
          fresh.payment_status !== before.payment_status;
        if (visible) broadcast(entry, "status");
      } while (entry.again);
    } catch (error) {
      log.error({ err: error, orderId }, "tracking refresh failed");
    } finally {
      entry.refreshing = false;
    }
  }

  async function pollLocations(): Promise<void> {
    const byRider = new Map<string, Entry[]>();
    for (const entry of entries.values()) {
      const { rider_id: riderId, status } = entry.facts;
      if (riderId && (status === "READY" || status === "PICKED_UP")) {
        byRider.set(riderId, [...(byRider.get(riderId) ?? []), entry]);
      }
    }
    if (byRider.size === 0) return;
    const { rows } = await pool.query<{ rider_id: string; lat: number; lng: number; updated_at: Date }>(
      "SELECT rider_id, lat, lng, updated_at FROM rider_locations WHERE rider_id = ANY($1::uuid[])",
      [[...byRider.keys()]],
    );
    for (const row of rows) {
      for (const entry of byRider.get(row.rider_id) ?? []) {
        const seenMs = entry.facts.rider_seen_at?.getTime() ?? 0;
        if (entry.facts.rider_id !== row.rider_id || row.updated_at.getTime() <= seenMs) continue;
        entry.facts = { ...entry.facts, rider_location: { lat: row.lat, lng: row.lng }, rider_seen_at: row.updated_at };
        broadcast(entry, "location");
      }
    }
  }

  function schedulePoll(): void {
    pollTimer = setTimeout(async () => {
      try {
        await pollLocations();
      } catch (error) {
        log.error({ err: error }, "tracking location poll failed");
      }
      if (entries.size > 0) schedulePoll();
      else pollTimer = undefined;
    }, settings.pollMs);
  }

  function tick(): void {
    const now = new Date();
    for (const entry of [...entries.values()]) {
      const view = trackingView(entry.facts, now, settings.offlineAfterS);
      const arrivalMs = view.eta.arrives_at ? Date.parse(view.eta.arrives_at) : null;
      const etaMoved =
        arrivalMs !== null &&
        entry.sentArrivalMs !== null &&
        Math.abs(arrivalMs - entry.sentArrivalMs) >= ETA_RESEND_MS;
      if (etaMoved || (view.rider?.online ?? null) !== entry.sentOnline) broadcast(entry, "eta");
      else for (const stream of entry.streams) stream.heartbeat();
    }
  }

  function startTimers(): void {
    if (!pollTimer) schedulePoll();
    heartbeatTimer ??= setInterval(tick, heartbeatMs);
  }

  function stopTimersIfIdle(): void {
    if (entries.size > 0) return;
    clearTimeout(pollTimer);
    clearInterval(heartbeatTimer);
    pollTimer = undefined;
    heartbeatTimer = undefined;
  }

  return {
    /**
     * Sends the stream the order's current state and keeps it updated until the order is finished
     * or the stream closes. `facts` must have just been read. Returns the function that unsubscribes.
     */
    subscribe(facts: OrderFacts, stream: TrackingStream): () => void {
      const view = trackingView(facts, new Date(), settings.offlineAfterS);
      stream.send({ type: "snapshot", ...view });
      if (FINISHED_STATUSES.has(facts.status)) {
        stream.end();
        return () => {};
      }

      let entry = entries.get(facts.id);
      if (!entry) {
        entry = {
          facts,
          streams: new Set(),
          sentArrivalMs: view.eta.arrives_at ? Date.parse(view.eta.arrives_at) : null,
          sentOnline: view.rider?.online ?? null,
          refreshing: false,
          again: false,
        };
        entries.set(facts.id, entry);
        startTimers();
      }
      entry.streams.add(stream);
      // A change committed after `facts` was read but before this stream joined was not heard. Read again.
      void refresh(facts.id);

      const joined = entry;
      return () => {
        joined.streams.delete(stream);
        if (joined.streams.size === 0 && entries.get(facts.id) === joined) {
          entries.delete(facts.id);
          stopTimersIfIdle();
        }
      };
    },

    /** Open streams, for tests and monitoring. */
    streamCount(): number {
      let count = 0;
      for (const entry of entries.values()) count += entry.streams.size;
      return count;
    },

    /** Ends every stream, so a shutting-down instance does not hold clients. They reconnect elsewhere. */
    stop(): void {
      for (const entry of [...entries.values()]) close(entry);
    },
  };
}

export type TrackingHub = ReturnType<typeof createTrackingHub>;
