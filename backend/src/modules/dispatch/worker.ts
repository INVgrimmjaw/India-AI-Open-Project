import { setTimeout as sleep } from "node:timers/promises";
import type { PoolClient } from "pg";
import type { DispatchConfig } from "../../config.ts";
import { withTransaction, type Pool } from "../../db/pool.ts";
import type { Logger } from "../../logger.ts";
import { recordEvent } from "../orders/history.ts";
import { closeOffer, type OpenOffer } from "./offers.ts";

export interface DispatchSettings extends Omit<DispatchConfig, "workerEnabled"> {
  /** A rider whose last ping is older than this is offline. */
  offlineAfterS: number;
}

/** A rider who declined an order or let its offer run out is not offered that order again for this long. */
const REOFFER_AFTER_S = 120;

interface Job {
  order_id: string;
  last_outcome: string | null;
}

/**
 * Takes the nearest online rider inside the radius who has a free slot, and fills the slot, in one
 * statement. FOR UPDATE SKIP LOCKED passes over riders that another worker is claiming at this
 * moment, and Postgres checks `load < capacity` again on the locked row, so two workers can never
 * fill the same last slot. The CHECK on riders.load backs this up.
 */
async function claimNearestRider(
  tx: PoolClient,
  orderId: string,
  pickup: { lat: number; lng: number },
  settings: DispatchSettings,
) {
  const { rows } = await tx.query<{ id: string; distance_m: number }>(
    `WITH nearest AS (
       SELECT r.id, earth_distance(l.position::earth, ll_to_earth($1, $2)) AS distance_m
       FROM rider_locations l
       JOIN riders r ON r.id = l.rider_id
       WHERE earth_box(ll_to_earth($1, $2), $3) @> l.position
         AND l.updated_at > now() - make_interval(secs => $4)
         AND r.load < r.capacity
         AND NOT EXISTS (
           SELECT 1 FROM offers o
           WHERE o.order_id = $5 AND o.rider_id = r.id AND o.created_at > now() - make_interval(secs => $6))
       ORDER BY l.position <-> ll_to_earth($1, $2)
       LIMIT 1
       FOR UPDATE OF r SKIP LOCKED
     )
     UPDATE riders SET load = riders.load + 1
     FROM nearest
     WHERE riders.id = nearest.id AND riders.load < riders.capacity AND nearest.distance_m <= $3
     RETURNING riders.id, round(nearest.distance_m)::int AS distance_m`,
    [pickup.lat, pickup.lng, settings.radiusM, settings.offlineAfterS, orderId, REOFFER_AFTER_S],
  );
  return rows[0];
}

/** One step for one READY order: send an offer, wait for one, or move on from one that ran out. */
async function dispatchOrder(tx: PoolClient, job: Job, settings: DispatchSettings): Promise<void> {
  const { rows } = await tx.query<{ status: string; rider_id: string | null; lat: number; lng: number }>(
    `SELECT o.status, o.rider_id, r.lat, r.lng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1
     FOR UPDATE OF o`,
    [job.order_id],
  );
  const order = rows[0];
  // Assigned, cancelled or gone: nothing left to do. This worker holds the job row, so it may delete it.
  if (!order || order.status !== "READY" || order.rider_id) {
    await tx.query("DELETE FROM dispatch_jobs WHERE order_id = $1", [job.order_id]);
    return;
  }

  const pending = await tx.query<OpenOffer & { expires_at: Date; live: boolean }>(
    `SELECT id, order_id, rider_id, expires_at, expires_at > now() AS live
     FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
    [job.order_id],
  );
  const offer = pending.rows[0];
  if (offer?.live) {
    // The rider still has time. Come back when it runs out.
    await tx.query("UPDATE dispatch_jobs SET run_at = $2 WHERE order_id = $1", [job.order_id, offer.expires_at]);
    return;
  }
  if (offer) await closeOffer(tx, offer, "EXPIRED");

  const rider = await claimNearestRider(tx, job.order_id, order, settings);
  if (rider) {
    const created = await tx.query<{ id: string; expires_at: Date }>(
      `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       RETURNING id, expires_at`,
      [job.order_id, rider.id, rider.distance_m, settings.offerTimeoutS],
    );
    const { id, expires_at } = created.rows[0]!;
    await recordEvent(tx, {
      orderId: job.order_id,
      type: "OFFER_SENT",
      actorRole: "system",
      details: { offer_id: id, rider_id: rider.id, distance_m: rider.distance_m },
    });
    await tx.query(
      `UPDATE dispatch_jobs SET run_at = $2, last_outcome = 'OFFERED', attempts = 0, last_error = NULL
       WHERE order_id = $1`,
      [job.order_id, expires_at],
    );
    return;
  }

  // Nobody free nearby. Look again shortly. The history notes the wait once, not on every retry.
  if (job.last_outcome !== "NO_RIDER") {
    await recordEvent(tx, {
      orderId: job.order_id,
      type: "NO_RIDER_NEARBY",
      actorRole: "system",
      details: { radius_m: settings.radiusM },
    });
  }
  await tx.query(
    `UPDATE dispatch_jobs SET run_at = now() + make_interval(secs => $2), last_outcome = 'NO_RIDER', last_error = NULL
     WHERE order_id = $1`,
    [job.order_id, settings.retryS],
  );
}

/**
 * The dispatch worker. It runs outside HTTP requests, takes due jobs from the dispatch_jobs table,
 * and handles each one in its own transaction. Any number of loops and processes can run at once.
 */
export function createDispatcher(pool: Pool, settings: DispatchSettings, log: Logger) {
  let running = false;
  let loops: Promise<void>[] = [];
  const sleepers: (() => void)[] = [];

  /** Waits for the poll interval, or less if wake() is called. */
  function idle(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        const index = sleepers.indexOf(done);
        if (index >= 0) sleepers.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(done, settings.pollMs);
      sleepers.push(done);
    });
  }

  /** Handles one due job, if there is one. Returns false when nothing is due. */
  async function processNext(): Promise<boolean> {
    let orderId: string | undefined;
    try {
      return await withTransaction(pool, async (tx) => {
        // SKIP LOCKED: each worker takes a different job, and none waits for another.
        const { rows } = await tx.query<Job>(
          `SELECT order_id, last_outcome FROM dispatch_jobs
           WHERE run_at <= now()
           ORDER BY run_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
        );
        const job = rows[0];
        if (!job) return false;
        orderId = job.order_id;
        await dispatchOrder(tx, job, settings);
        return true;
      });
    } catch (error) {
      if (!orderId) throw error;
      // The transaction rolled back, so the job is still queued. Retry it, waiting longer each time.
      log.error({ err: error, orderId }, "dispatch failed, will retry");
      await pool.query(
        `UPDATE dispatch_jobs
         SET attempts = attempts + 1, last_error = $2, run_at = now() + make_interval(secs => least(60, 2 ^ attempts))
         WHERE order_id = $1`,
        [orderId, String(error)],
      );
      return true;
    }
  }

  async function loop(): Promise<void> {
    while (running) {
      try {
        if (!(await processNext())) await idle();
      } catch (error) {
        log.error({ err: error }, "dispatch worker error");
        await sleep(settings.pollMs);
      }
    }
  }

  return {
    processNext,

    /**
     * Wakes one idle loop. Called for each dispatch notification: one new job needs one loop, and
     * a loop that finds work keeps going without sleeping. Jobs that fall due by time alone, such
     * as an offer running out, are still found by polling.
     */
    wake(): void {
      sleepers[0]?.();
    },

    /** Handles every job that is due now. Used by tests and scripts. */
    async drain(): Promise<number> {
      let handled = 0;
      while (await processNext()) handled += 1;
      return handled;
    },

    start(): void {
      if (running) return;
      running = true;
      loops = Array.from({ length: settings.concurrency }, () => loop());
      log.info({ loops: settings.concurrency }, "dispatch worker started");
    },

    /** Lets each loop finish the job it is on, then returns. */
    async stop(): Promise<void> {
      running = false;
      for (const wakeUp of [...sleepers]) wakeUp();
      await Promise.all(loops);
      loops = [];
    },
  };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;
