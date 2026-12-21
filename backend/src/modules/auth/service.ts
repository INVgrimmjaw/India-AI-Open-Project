import { withTransaction, type Pool } from "../../db/pool.ts";
import type { Role } from "../../http/auth.ts";
import { AppError, badRequest, unauthorized } from "../../http/errors.ts";
import { hashPassword, verifyPassword } from "./password.ts";

export interface User {
  id: string;
  role: Role;
  name: string;
  email: string | null;
}

export interface NewAccount {
  role: Role;
  name: string;
  email: string;
  password: string;
  location?: { lat: number; lng: number };
  capacity?: number;
}

export async function createAccount(pool: Pool, input: NewAccount): Promise<User> {
  if (input.role === "restaurant" && !input.location) {
    throw badRequest("A restaurant needs a location.", [{ field: "body.location", message: "is required" }]);
  }
  const passwordHash = await hashPassword(input.password);

  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<User>(
      `INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING
       RETURNING id, role, name, email`,
      [input.role, input.name, input.email.toLowerCase(), passwordHash],
    );
    const user = rows[0];
    if (!user) throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists.");

    if (input.role === "restaurant" && input.location) {
      await tx.query("INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3)", [
        user.id,
        input.location.lat,
        input.location.lng,
      ]);
    }
    if (input.role === "rider") {
      await tx.query("INSERT INTO riders (id, capacity) VALUES ($1, $2)", [user.id, input.capacity ?? 2]);
    }
    return user;
  });
}

// Checked when the email is unknown, so that both kinds of failed login take the same time
// and the response does not reveal which emails have accounts.
const unknownUserHash = hashPassword("no such user");

export async function login(pool: Pool, email: string, password: string): Promise<User> {
  const { rows } = await pool.query<User & { password_hash: string | null }>(
    "SELECT id, role, name, email, password_hash FROM users WHERE email = $1",
    [email.toLowerCase()],
  );
  const user = rows[0];
  const matches = await verifyPassword(password, user?.password_hash ?? (await unknownUserHash));
  if (!user?.password_hash || !matches) throw unauthorized("Wrong email or password.");
  return { id: user.id, role: user.role, name: user.name, email: user.email };
}

export async function findUser(pool: Pool, id: string): Promise<User | undefined> {
  const { rows } = await pool.query<User>("SELECT id, role, name, email FROM users WHERE id = $1", [id]);
  return rows[0];
}
