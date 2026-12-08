import { ConsolePanel } from "./ConsolePanel";
import { useEffect, useRef, useState } from "react";
import { SignIn, useAuth, useClerk } from "@clerk/react";
import { STAGING_GATEWAY } from "./config";
import { runProbe, type Probe, type ProbeResult } from "./smoke";

export function App() {
  const { isLoaded, isSignedIn, getToken, sessionId } = useAuth();
  const { signOut } = useClerk();
  const [results, setResults] = useState<Partial<Record<Probe, ProbeResult>>>(
    {},
  );
  const [signingOut, setSigningOut] = useState(false);
  const [busy, setBusy] = useState<Probe | null>(null);
  const active = useRef<AbortController | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    generation.current++;
    active.current?.abort();
    active.current = null;
    setResults({});
    setBusy(null);
    setSigningOut(false);
    return () => {
      generation.current++;
      active.current?.abort();
    };
  }, [sessionId]);

  async function check(probe: Probe) {
    if (active.current || (probe !== "health" && !isSignedIn)) return;
    const controller = new AbortController();
    active.current = controller;
    const current = generation.current;
    setBusy(probe);
    setResults((previous) => ({ ...previous, [probe]: undefined }));
    const timeout = window.setTimeout(() => controller.abort(), 20000);
    const result = await runProbe(probe, () => getToken(), controller.signal);
    window.clearTimeout(timeout);
    if (current === generation.current) {
      active.current = null;
      setResults((previous) => ({ ...previous, [probe]: result }));
      setBusy(null);
    }
  }

  async function logout() {
    setSigningOut(true);
    generation.current++;
    active.current?.abort();
    active.current = null;
    setResults({});
    setBusy(null);
    try {
      await signOut({ redirectUrl: "/" });
    } catch {
      setSigningOut(false);
      setResults({
        health: {
          ok: false,
          message:
            "Sign-out did not complete. Retry or close this browser session.",
        },
      });
    }
  }

  return (
    <main>
      <header>
        <span className="badge">SYNTHETIC STAGING · SMOKE TESTS ONLY</span>
        <h1>Platform staging console</h1>
        <p>
          Sign in with your existing Clerk test user, then verify the private
          API and database connection. No model calls, uploads or conversations
          are started here.
        </p>
      </header>
      <section aria-labelledby="session-heading">
        <h2 id="session-heading">1. Test session</h2>
        {!isLoaded ? (
          <p role="status">
            Loading Clerk… If this remains here, check the browser network/CSP
            and the Clerk application configuration.
          </p>
        ) : isSignedIn ? (
          <div className="session">
            <p>
              Signed in to the staging Clerk application. Tokens and identity
              details are not displayed.
            </p>
            <button onClick={() => void logout()}>Sign out</button>
          </div>
        ) : (
          <>
            <p>
              Use an existing test account. A valid session also needs a
              server-controlled tenant_id claim matching your Neon tenant UUID.
            </p>
            <SignIn routing="hash" withSignUp={false} />
          </>
        )}
      </section>
      <section aria-labelledby="checks-heading">
        <h2 id="checks-heading">2. Run checks manually</h2>
        <p>
          No automatic retries. Warmup is a POST that may wake Neon and touch
          its cache; it does not invoke an LLM.
        </p>
        {(
          [
            ["health", "Gateway health", "Public GET /healthz"],
            ["ping", "Authenticated API ping", "Authenticated GET /v1/ping"],
            ["warmup", "Database warmup", "Authenticated POST /v1/warmup"],
          ] as const
        ).map(([probe, label, description]) => (
          <article key={probe}>
            <div>
              <h3>{label}</h3>
              <p>{description}</p>
            </div>
            <button
              disabled={busy !== null || (probe !== "health" && !isSignedIn)}
              onClick={() => void check(probe)}
            >
              {busy === probe ? "Checking…" : "Run check"}
            </button>
            {results[probe] && (
              <p
                className={
                  results[probe].ok ? "result success" : "result failure"
                }
                role="status"
              >
                {results[probe].ok ? "PASS: " : "NOT PASSED: "}
                {results[probe].message}
              </p>
            )}
          </article>
        ))}
        {!isSignedIn && <p>Sign in to enable the authenticated checks.</p>}
      </section>
      {isSignedIn && !signingOut && (
        <ConsolePanel key={sessionId} getToken={() => getToken()} />
      )}
      <footer>
        <p>
          Destination: <code>{STAGING_GATEWAY}</code>
        </p>
        <p>
          Workers Free quotas apply. These checks and metadata views are not
          ingestion, tenant-isolation acceptance, or Phase-3 quality/latency
          evidence. Never paste JWTs, passwords or backend API keys into this
          page or chat.
        </p>
      </footer>
    </main>
  );
}
