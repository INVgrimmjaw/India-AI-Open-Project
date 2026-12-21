import { badRequest } from "../../http/errors.ts";

/** Rupees (as sent in JSON) to whole paise (as stored). Rejects anything finer than one paisa. */
export function toPaise(rupees: number): number {
  const paise = Math.round(rupees * 100);
  // 19.99 * 100 is 1998.9999999999998, so compare with a small tolerance rather than exactly.
  if (Math.abs(rupees * 100 - paise) > 1e-4) {
    throw badRequest(`Amount ${rupees} has more than two decimal places.`);
  }
  return paise;
}

export const toRupees = (paise: number): number => paise / 100;
