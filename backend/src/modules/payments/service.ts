import { withTransaction, type Pool } from "../../db/pool.ts";
import { AppError } from "../../http/errors.ts";
import { toPaise, toRupees } from "../orders/money.ts";
import { recordEvent } from "../orders/history.ts";
import { lockOrder } from "../orders/service.ts";

export interface PaymentSucceeded {
  id: string;
  type: string;
  data: { order_id: string; amount: number };
}

/**
 * Applies a verified payment.succeeded event at most once.
 *
 * The order row lock makes deliveries for one order run one after another, so two copies of an event
 * arriving together cannot both see it as new. An event that is refused is not stored: the
 * provider gets an error and can send it again.
 */
export async function applyPayment(pool: Pool, event: PaymentSucceeded): Promise<{ duplicate: boolean }> {
  const amountPaise = toPaise(event.data.amount);

  return withTransaction(pool, async (tx) => {
    const order = await lockOrder(tx, event.data.order_id);

    const seen = await tx.query("SELECT 1 FROM payment_events WHERE id = $1", [event.id]);
    if (seen.rowCount) return { duplicate: true };

    if (amountPaise !== order.total_paise) {
      throw new AppError(422, "AMOUNT_MISMATCH", "The paid amount does not match the order total.", {
        expected: toRupees(order.total_paise),
        received: event.data.amount,
      });
    }

    // A second, separate payment for a paid order changes nothing here, but it is kept on record.
    let outcome: "PAID" | "ALREADY_PAID" | "REFUND_DUE" = "ALREADY_PAID";
    if (order.payment_status === "PENDING") {
      // The customer may have cancelled while the payment was on its way.
      outcome = order.status === "CANCELLED" ? "REFUND_DUE" : "PAID";
      await tx.query("UPDATE orders SET payment_status = $2, updated_at = now() WHERE id = $1", [order.id, outcome]);
      await recordEvent(tx, { orderId: order.id, type: `PAYMENT_${outcome}`, actorRole: "system" });
    }
    await tx.query(
      "INSERT INTO payment_events (id, type, order_id, amount_paise, outcome) VALUES ($1, $2, $3, $4, $5)",
      [event.id, event.type, order.id, amountPaise, outcome],
    );
    return { duplicate: false };
  });
}
