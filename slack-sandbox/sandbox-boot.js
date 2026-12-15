/* LOCAL SANDBOX BOOT. Served only by scripts/slack-sandbox-server.cjs; never part of the standard build.
 * Runs before the board script. It (1) refuses to run off localhost, (2) answers the board's own /api/ calls
 * with synthetic data inside the browser (no auth, services or secrets), (3) rejects every non-same-origin
 * request, and (4) installs the shipped lookup hook (window.A2ZSlack) with the fixture adapter. */
(function () {
  "use strict";
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) { document.title = "Sandbox refused"; throw new Error("Slack sandbox only runs on localhost."); }
  const Fx = window.A2ZSlackFixtures;
  const adapter = Fx.createFixtureAdapter();
  const json = (body, status) => Promise.resolve(new Response(JSON.stringify(body), { status: status || 200, headers: { "Content-Type": "application/json" } }));
  const real = window.fetch.bind(window);
  window.__sandboxFetchLog = [];
  window.fetch = function (input, init) {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    const method = ((init && init.method) || (typeof input !== "string" && input.method) || "GET").toUpperCase();
    window.__sandboxFetchLog.push(method + " " + url.pathname);
    if (url.origin !== location.origin) return Promise.reject(new TypeError("Sandbox blocks external requests: " + url.origin));
    const p = url.pathname;
    if (p === "/api/session") return json({ signedIn: true, user: { id: "sbx-user", name: "Sandbox Dispatcher", email: "sandbox@example.invalid" }, isAdmin: false, isSenior: false, isViewer: false });
    if (p === "/api/dashboard-data") return json(Fx.dashboardPayload());
    if (p === "/api/roster") return json([]);
    if (p === "/api/logistics-data") return json({ moves: [] });
    if (p === "/api/shared-state") return json(method === "GET" ? { sharedState: [], pendingSync: [] } : { ok: true, sandbox: true });
    if (p === "/api/logistics-state") return json(method === "GET" ? { states: [] } : { ok: true, sandbox: true });
    if (p === "/api/workflow-effect") return json(method === "GET" ? { issues: [], jobs: [], workers: [] } : { ok: true, sandbox: true });
    if (p.startsWith("/api/") || p.startsWith("/.netlify/")) return json({ error: "Not available in the Slack sandbox." }, 404);
    return real(input, init);
  };

  window.__A2Z_SLACK_MANUAL = true; // the shipped loader must not ask the real server
  window.A2ZSlackLoader.install({ adapter, viewerName: () => "Sandbox Dispatcher" });
  window.A2ZSlackSandbox = { enabled: true, adapter };

  document.addEventListener("DOMContentLoaded", () => {
    const rib = document.createElement("div");
    rib.setAttribute("role", "note");
    rib.style.cssText = "background:#7a4b00;color:#fff;font:600 12px/1.4 system-ui,sans-serif;padding:5px 12px;text-align:center;";
    rib.textContent = "SLACK SANDBOX: local only. Synthetic jobs and messages, no sign-in, no network. Nothing is read from or sent to Slack, GHL, Make or any service.";
    document.body.prepend(rib);
  });
})();
