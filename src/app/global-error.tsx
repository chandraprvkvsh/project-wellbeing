"use client";

/** Last-resort boundary (the layout itself failed). Plain styles on purpose: nothing from the app shell is available here. */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: "ui-sans-serif, system-ui, sans-serif", background: "#f8f6f1", color: "#26231e", display: "grid", placeItems: "center", minHeight: "100dvh", padding: 24, textAlign: "center" }}>
        <div style={{ maxWidth: 440 }}>
          <h1 style={{ fontFamily: "Georgia, serif", fontWeight: 500 }}>Project Wellbeing hit a snag</h1>
          <p style={{ color: "#5b564c", lineHeight: 1.5 }}>The page couldn’t load. Your data is stored locally and is safe. {error.message ? `(${error.message})` : ""}</p>
          <button onClick={reset} style={{ marginTop: 12, padding: "10px 18px", borderRadius: 8, border: 0, background: "#3d6a5a", color: "#fff", fontSize: 14, cursor: "pointer" }}>Reload</button>
          <p style={{ marginTop: 16, fontSize: 12, color: "#8a8478" }}>If it keeps happening, check that the containers are running: <code>docker compose ps</code></p>
        </div>
      </body>
    </html>
  );
}
