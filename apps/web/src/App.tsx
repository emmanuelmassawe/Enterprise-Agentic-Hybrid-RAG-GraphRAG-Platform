import { useEffect, useState } from "react";

/**
 * Phase 0 stub page (agent.md §21 Phase 0): calls /healthz through the
 * real browser CORS path to prove the Vercel-origin → gateway contract.
 * The full minimal console (approvals, review queue, usage, docs, audit)
 * lands in Phase 4. No business logic, no secrets — public config only.
 */
const API_BASE = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:8787";

export function App() {
  const [status, setStatus] = useState("checking…");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/healthz`, {
          headers: { "x-request-id": `web_${Date.now()}` },
        });
        const body = (await res.json()) as { status?: string };
        if (!cancelled) setStatus(res.ok ? `gateway: ${body.status ?? "ok"}` : `gateway: HTTP ${res.status}`);
      } catch {
        if (!cancelled) setStatus("gateway unreachable (is wrangler dev running?)");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main style={{ fontFamily: "system-ui", padding: "2rem", maxWidth: 640 }}>
      <h1>Platform Console</h1>
      <p>Phase 0 stub — edge contract check.</p>
      <p data-testid="gateway-status">{status}</p>
      <p>
        <small>
          API: {API_BASE}. The browser calls the Cloudflare gateway directly;
          Vercel serves this static page only (agent.md §4.7).
        </small>
      </p>
    </main>
  );
}
