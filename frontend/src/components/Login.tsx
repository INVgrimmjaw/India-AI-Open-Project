import { useState, type FormEvent } from "react";
import { login, type Session } from "../api";

const DEMO = [
  { role: "Customer", email: "customer@tomato.example", hint: "Order food and follow the rider" },
  { role: "Restaurant", email: "restaurant@tomato.example", hint: "Accept orders and mark them ready" },
  { role: "Rider", email: "rider@tomato.example", hint: "Take offers and deliver" },
  { role: "Admin", email: "admin@tomato.example", hint: "Late orders, surge and every order" },
];

export function Login({ onLogin }: { onLogin: (session: Session) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onLogin(await login(email.trim(), password));
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <section className="login-intro">
        <h1>Tomato Live</h1>
        <p>
          Food delivery with live tracking. Orders are offered to the nearest free rider, and you can watch the rider
          come to you with an ETA that updates.
        </p>
        <p className="muted">
          Open the app in two windows, for example as the customer and the rider, to see both sides at once.
        </p>
      </section>
      <form className="card login-form" onSubmit={submit}>
        <h2>Sign in</h2>
        <fieldset className="demo-accounts">
          <legend>Demo accounts</legend>
          {DEMO.map((account) => (
            <button
              type="button"
              key={account.email}
              className={`demo ${email === account.email ? "selected" : ""}`}
              onClick={() => {
                setEmail(account.email);
                document.getElementById("password")?.focus();
              }}
            >
              <b>{account.role}</b>
              <span>{account.hint}</span>
            </button>
          ))}
        </fieldset>
        <label>
          Email
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            minLength={8}
            required
          />
        </label>
        <p className="muted small">The demo password is in the README, under Test logins.</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
