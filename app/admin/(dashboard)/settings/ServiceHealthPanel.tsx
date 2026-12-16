"use client";

import { useState } from "react";
import type { CheckStatus, ServiceCheck } from "@/lib/service-health";

const STATUS_STYLE: Record<CheckStatus, { label: string; bg: string; color: string }> = {
  ok:      { label: "OK",        bg: "#dcfce7", color: "#166534" },
  warn:    { label: "Varning",   bg: "#fef3c7", color: "#92400e" },
  fail:    { label: "Fel",       bg: "#fee2e2", color: "#991b1b" },
  skipped: { label: "Ej testad", bg: "#f3f4f6", color: "#4b5563" },
};

/**
 * "Systemstatus": one button that asks every external service the site
 * depends on whether it is answering, and says in plain words what is broken.
 * The checks are read-only and run server-side — see lib/service-health.ts.
 *
 * Added after the 2026-12-15 outage, when Google's address lookup failed for
 * days and nothing in the admin panel said so.
 */
export default function ServiceHealthPanel() {
  const [results, setResults] = useState<ServiceCheck[] | null>(null);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");

  async function runChecks() {
    setRunning(true);
    setError("");
    try {
      const res = await fetch("/api/admin/service-health", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setResults(data.results);
      setCheckedAt(data.checkedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Testet kunde inte köras.");
    } finally {
      setRunning(false);
    }
  }

  const failures = results?.filter(r => r.status === "fail").length ?? 0;
  const warnings = results?.filter(r => r.status === "warn").length ?? 0;

  return (
    <section style={{ background: "#fff", border: "1px solid #eee", borderRadius: "10px", padding: "1.1rem 1.25rem" }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: "1rem", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 16rem" }}>
          <p style={{ fontWeight: 700, fontSize: "0.95rem", marginBottom: "0.2rem" }}>Systemstatus</p>
          <p style={{ color: "#999", fontSize: "0.8rem", lineHeight: 1.5 }}>
            Frågar Google, Stripe, Firebase, Resend, 46elks och Expo om de svarar. Skickar,
            debiterar och ändrar ingenting.
          </p>
        </div>
        <button
          type="button"
          onClick={runChecks}
          disabled={running}
          style={{
            background: "#063F41", color: "#fff", border: "none", borderRadius: "8px",
            padding: "0.55rem 1rem", fontSize: "0.85rem", fontWeight: 600,
            cursor: running ? "default" : "pointer", opacity: running ? 0.6 : 1, whiteSpace: "nowrap",
          }}
        >
          {running ? "Testar…" : "Testa alla tjänster"}
        </button>
      </div>

      {error && <p style={{ color: "#dc2626", fontSize: "0.8rem", marginTop: "0.75rem" }}>{error}</p>}

      {results && (
        <>
          <p style={{
            marginTop: "1rem", fontSize: "0.85rem", fontWeight: 600,
            color: failures ? "#991b1b" : warnings ? "#92400e" : "#166534",
          }}>
            {failures === 0 && warnings === 0
              ? "Allt svarar."
              : [failures && `${failures} fel`, warnings && `${warnings} varning${warnings > 1 ? "ar" : ""}`].filter(Boolean).join(", ")}
            {checkedAt && (
              <span style={{ color: "#999", fontWeight: 400 }}>
                {" · "}testat {new Date(checkedAt).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </span>
            )}
          </p>

          <div style={{ display: "flex", flexDirection: "column", marginTop: "0.5rem" }}>
            {results.map(r => {
              const s = STATUS_STYLE[r.status];
              return (
                <div key={r.id} style={{ display: "flex", gap: "0.75rem", padding: "0.65rem 0", borderTop: "1px solid #f3f3f3" }}>
                  <span style={{
                    background: s.bg, color: s.color, borderRadius: "99px", padding: "0.1rem 0.55rem",
                    fontSize: "0.7rem", fontWeight: 700, height: "fit-content", whiteSpace: "nowrap",
                    minWidth: "4.5rem", textAlign: "center",
                  }}>
                    {s.label}
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <p style={{ fontSize: "0.82rem", fontWeight: 600, color: "#1a1a1a" }}>
                      {r.group} <span style={{ fontWeight: 400, color: "#666" }}>· {r.name}</span>
                    </p>
                    <p style={{ fontSize: "0.8rem", color: r.status === "fail" ? "#991b1b" : "#333", marginTop: "0.15rem", lineHeight: 1.45, overflowWrap: "anywhere" }}>
                      {r.detail}
                    </p>
                    <p style={{ fontSize: "0.72rem", color: "#999", marginTop: "0.15rem", lineHeight: 1.45 }}>
                      {r.usedFor}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
