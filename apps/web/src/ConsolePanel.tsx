import { useEffect, useRef, useState } from "react";
import {
  CONSOLE_VIEWS,
  loadConsolePage,
  type ConsolePage,
  type ConsoleResult,
} from "./console-data";
export function ConsolePanel({
  getToken,
}: {
  getToken: () => Promise<string | null>;
}) {
  const [page, setPage] = useState<ConsolePage>("documents");
  const [result, setResult] = useState<ConsoleResult | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
      active.current?.abort();
    },
    [],
  );
  function select(next: ConsolePage) {
    generation.current++;
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setResult(null);
    setPage(next);
  }
  async function load(cursor?: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const current = ++generation.current;
    setBusy(true);
    setResult(null);
    const timer = window.setTimeout(() => controller.abort(), 20000);
    const value = await loadConsolePage(
      page,
      getToken,
      controller.signal,
      cursor,
    );
    window.clearTimeout(timer);
    if (current !== generation.current) return;
    active.current = null;
    setBusy(false);
    setResult(value);
  }
  return (
    <section aria-labelledby="console-heading">
      <h2 id="console-heading">3. Read-only tenant console</h2>
      <p>
        Manual reads only. No model calls, automatic polling, send/delete,
        approval decisions or exports. Role restrictions are enforced by the
        API; do not elevate your account just to bypass them.
      </p>
      <nav aria-label="Console pages">
        {CONSOLE_VIEWS.map((view) => (
          <button
            key={view}
            aria-pressed={page === view}
            onClick={() => select(view)}
          >
            {view}
          </button>
        ))}
      </nav>
      <h3>{page}</h3>
      <button disabled={busy} onClick={() => void load()}>
        {busy ? "Loading records…" : "Load records"}
      </button>
      {result && (
        <div role="status">
          <p className={result.ok ? "success result" : "failure result"}>
            {result.message}
          </p>
          {result.ok &&
            (result.rows.length === 0 ? (
              <p>
                No records on this page. This is not an ingestion acceptance
                result.
              </p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      {result.columns.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((row, i) => (
                      <tr key={i}>
                        {row.map((cell, j) => (
                          <td key={j}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          {result.ok && result.nextCursor && (
            <button
              disabled={busy}
              onClick={() => void load(result.nextCursor!)}
            >
              Next page
            </button>
          )}
        </div>
      )}
    </section>
  );
}
