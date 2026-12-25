"use client";

import { useEffect, useState } from "react";
import { API_BASE_URL } from "../apiConfig";
import { checkBackendReadiness } from "../utils/backendReadiness";
import "./BackendConnectionNotice.css";

export default function BackendConnectionNotice() {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"checking" | "waiting" | "ready" | "error">("checking");

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setStatus("checking");
    const reveal = window.setTimeout(() => setStatus("waiting"), 2500);
    const timeout = window.setTimeout(() => controller.abort(), 75000);

    checkBackendReadiness(API_BASE_URL, controller.signal)
      .then(() => {
        if (!disposed) setStatus("ready");
      })
      .catch(() => {
        if (!disposed) setStatus("error");
      })
      .finally(() => {
        window.clearTimeout(reveal);
        window.clearTimeout(timeout);
      });

    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(reveal);
      window.clearTimeout(timeout);
    };
  }, [attempt]);

  if (status === "checking" || status === "ready") return null;

  return (
    <aside className="backend-notice" role="status" aria-live="polite">
      <span className={status === "waiting" ? "backend-notice-indicator is-waiting" : "backend-notice-indicator"} aria-hidden="true" />
      <div>
        <strong>{status === "waiting" ? "Connecting to ThinkRoom…" : "Connection is taking longer than expected"}</strong>
        <p>{status === "waiting"
          ? "The server may be waking up. First startup can take about a minute."
          : "The server could not be reached. It may still be starting. Please retry shortly."}</p>
      </div>
      {status === "error" && <button type="button" onClick={() => setAttempt(value => value + 1)}>Retry</button>}
    </aside>
  );
}
