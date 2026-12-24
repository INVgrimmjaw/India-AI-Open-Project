import { useMemo, useState } from "react";
import { client, type Session } from "./api";
import { Login } from "./components/Login";
import { AdminView } from "./views/AdminView";
import { Customer } from "./views/Customer";
import { RestaurantView } from "./views/RestaurantView";
import { RiderView } from "./views/RiderView";

const KEY = "tomato-live-session";

function savedSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as Session;
    // Tokens last 12 hours. An expired one would fail every call, so start again at the login.
    const payload = JSON.parse(atob(session.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    return payload.exp * 1000 > Date.now() ? session : null;
  } catch {
    return null;
  }
}

const ROLE_LABEL = { customer: "Customer", restaurant: "Restaurant", rider: "Rider", admin: "Ops" } as const;

export function App() {
  const [session, setSession] = useState<Session | null>(savedSession);
  const api = useMemo(() => (session ? client(session.token) : null), [session]);

  if (!session || !api) {
    return (
      <Login
        onLogin={(next) => {
          sessionStorage.setItem(KEY, JSON.stringify(next));
          setSession(next);
        }}
      />
    );
  }

  return (
    <>
      <header className="topbar">
        <span className="brand">Tomato Live</span>
        <span className="role">{ROLE_LABEL[session.user.role]}</span>
        <span className="who">{session.user.name}</span>
        <nav>
          <a href="/docs" target="_blank" rel="noreferrer">
            API docs
          </a>
          <button
            className="link"
            onClick={() => {
              sessionStorage.removeItem(KEY);
              setSession(null);
            }}
          >
            Sign out
          </button>
        </nav>
      </header>
      <main className="page">
        {session.user.role === "customer" && <Customer api={api} session={session} />}
        {session.user.role === "restaurant" && <RestaurantView api={api} />}
        {session.user.role === "rider" && <RiderView api={api} session={session} />}
        {session.user.role === "admin" && <AdminView api={api} session={session} />}
      </main>
    </>
  );
}
