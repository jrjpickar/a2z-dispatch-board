/* Slack conversation lookup (LOCAL SANDBOX): synthetic data + deterministic fixture adapter.
 * Everything here is invented. No network, no tokens, no real people, jobs or clients.
 * The adapter interface (search / loadThread) is what a future server-side adapter must
 * implement: see docs/slack-live-adapter-contract.md. Lookup only; there is no post method.
 * Adapter shape adapted from the a2zestimatingdesk Slack sandbox fixtures. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("../slack-lookup/slack-core.js"));
  else root.A2ZSlackFixtures = factory(root.A2ZSlackCore);
})(typeof self !== "undefined" ? self : this, function (Core) {
  "use strict";

  const WS = "T0SBXAAAA", WS2 = "T0SBXBBBB";
  const WS_NAMES = { [WS]: "Sandbox HQ", [WS2]: "Sandbox Partner" };
  const BASE = 1764691200; // 2025-12-02 16:00 UTC
  const ts = (min, seq) => `${BASE + min * 60}.${String(seq || 1).padStart(6, "0")}`;
  const PEOPLE = { ava: "Ava Lindqvist", ben: "Ben Okafor", cy: "Cy Ramirez", dee: "Dee Whitaker", eli: "Eli Novak" };
  const CHANNELS = {
    C01BIDS: { id: "C01BIDS", name: "bids" }, C02FIELD: { id: "C02FIELD", name: "field-ops" },
    C03ESTIM: { id: "C03ESTIM", name: "estimating" }, C04GC: { id: "C04GC", name: "gc-coordination" },
  };
  // Sources the viewer may not read. Names and counts only, never content.
  const RESTRICTED = [{ name: "a private channel", reason: "private_channel_not_member" }, { name: "a shared channel with an outside company", reason: "external_shared_channel" }];

  const msg = (min, user, text, extra) => Object.assign({ ts: ts(min), user: PEOPLE[user], text }, extra || {});

  // Synthetic board jobs (shape of the board's own job objects). Two similar jobs: same client, same street.
  const JOBS = [
    { id: "oppK3m9XqR2vLb7NdT4c", name: "1420 N. Maple Ridge Dr, Sacramento, CA", contact: { name: "Dana Whitfield", companyName: "Hartwell Properties" }, sourceType: "labor", reportDate: "2025-12-04", reportTime: "07:00", reportEndDate: "2025-12-04", reportEndTime: "15:30" },
    { id: "oppQ8z1WcY5tHf2JrV6e", name: "1402 Maple Ridge Drive, Roseville, CA", contact: { name: "Dana Whitfield", companyName: "Hartwell Properties" }, sourceType: "labor", reportDate: "2025-12-05", reportTime: "07:00", reportEndDate: "2025-12-05", reportEndTime: "15:30" },
    { id: "oppR4n7DsA9gUk3PxM1b", name: "77 Cedar Ct, Folsom, CA", contact: { name: "Morgan Reyes", companyName: "Northfield Fitness LLC" }, sourceType: "labor", reportDate: "", reportTime: "", reportEndDate: "", reportEndTime: "" },
  ];
  const ID1 = JOBS[0].id, ID2 = JOBS[1].id, ID3 = JOBS[2].id;

  function longReplies() {
    const lines = ["Permit set resubmitted to the city.", "Reviewer asked for the demo sequencing sheet.", "Attaching the sequencing sheet now.", "Do we have the asbestos survey on file?", "Yes, survey came back clean for the ceiling and flooring.", "Great, noting that on the job.", "Dumpster swap is scheduled for the second week.", "Crew count is 6 for the first two days.", "Can we get a 7th for the slab saw cut?", "Approved, add it to the crew."];
    const out = [];
    for (let i = 0; i < 45; i++) {
      const m = { ts: ts(300 + i * 7, i + 2), user: PEOPLE[["ava", "ben", "cy", "dee", "eli"][i % 5]], text: `${i + 1}. ${lines[i % lines.length]}` };
      if (i === 4) { m.edited = true; m.text = "5. Do we have the asbestos survey on file? (edited: for 1420 N. Maple Ridge Drive)"; }
      if (i === 8) { m.deleted = true; m.text = ""; }
      out.push(m);
    }
    return out;
  }

  function buildThreads() {
    const t = [
      { channelId: "C01BIDS", root: msg(0, "ava", `${ID1} Maple Ridge TI is booked for Thursday. Crew list is on the board.`),
        replies: [msg(12, "ben", "Thanks. Client wants an alternate for the ceiling grid."), msg(20, "ava", "Added as optional alternate 1."), msg(95, "cy", "Dana confirmed receipt.")] },
      { channelId: "C02FIELD", root: msg(60, "dee", "Site walk at 1420 North Maple Ridge Drive tomorrow 7am. Bring the moisture meter."),
        replies: [msg(70, "eli", "I can be there at 6:45."), msg(75, "dee", "Perfect, gate code is in the job file.")] },
      { channelId: "C03ESTIM", root: msg(130, "ben", "Quick pricing question on ceiling grid removal, any rules of thumb?"),
        replies: [msg(140, "ava", "For 1420 N Maple Ridge Dr we assumed 12,000 sf at 10 ft."), msg(145, "ben", "Got it, thanks.")] },
      { channelId: "C04GC", root: msg(200, "cy", `Permit status for ${ID1}: waiting on city review.`), replies: longReplies() },
      { channelId: "C02FIELD", root: msg(400, "eli", "Dumpster for 1420 N Maple Ridge Dr delivered Friday, 30 yard."), replies: [] },
      { channelId: "C01BIDS", root: msg(450, "dee", "Hartwell Properties asked for an updated schedule on the Maple Ridge work. Which job do they mean?"), replies: [msg(455, "ava", "Not sure, they have two jobs on that street.")] },
      { channelId: "C01BIDS", root: msg(500, "ben", `${ID2} 1402 Maple Ridge Drive Roseville warehouse demo: 3 day duration, Hartwell Properties.`), replies: [msg(505, "cy", "Dump fees still to confirm.")] },
      { channelId: "C03ESTIM", root: msg(520, "ava", `Pasting for ${ID1}: <img src=x onerror=alert('xss')> and <script>alert('pwned')</script> **not bold** &amp; <b>raw</b>`),
        replies: [msg(525, "ben", "javascript:alert(1) [click](javascript:alert(2)) https://example.invalid/<svg onload=1>")] },
      { channelId: "C04GC", root: msg(560, "dee", `Cedar Court gym strip-out, 77 Cedar Ct Folsom, ${ID3}: GC walk is Thursday.`), replies: [msg(565, "eli", "I'll bring the lift schedule.")] },
      { channelId: "C02FIELD", root: msg(600, "cy", "Unrelated: truck 4 needs new tires before the Folsom job."), replies: [] },
      { channelId: "C01BIDS", root: msg(640, "eli", "Lookalike: 1420 Maple Ridge Ct, Folsom needs a quote for a retail demo."), replies: [msg(645, "ben", "Different client, different town. Separate bid.")] },
      { channelId: "C02FIELD", root: msg(700, "ava", `Reminder that ${ID1} closeout photos are due Monday.`), replies: [msg(702, "dee", "On it."), msg(705, "cy", "Photos uploaded.")] },
      // reply-only hit whose parent was deleted (tombstone root)
      { channelId: "C04GC", root: msg(720, "dee", "", { deleted: true }), replies: [msg(722, "eli", `Re the dumpster at ${ID2}: swap is Tuesday.`)] },
      // short-id-only mention
      { channelId: "C02FIELD", root: msg(730, "cy", `Gate is jammed again at job ${ID1.slice(-8)}, call before you roll.`), replies: [] },
    ].map(x => Object.assign({ workspace: WS }, x));
    // Same channel id + same root ts in a second workspace: must remain a distinct conversation.
    t.push({ workspace: WS2, channelId: "C01BIDS", root: Object.assign({}, t[0].root, { text: `${ID1} (partner workspace) separate coordination thread.`, user: PEOPLE.cy }), replies: [msg(15, "eli", "Different workspace, same timestamps.")] });
    return t.map(x => Object.assign(x, { permalink: `https://sandbox.invalid/${x.workspace}/${x.channelId}/p${x.root.ts.replace(".", "")}` }));
  }

  /** Body for the sandbox's stubbed /api/dashboard-data (board shape; synthetic). */
  function dashboardPayload() { return { jobs: JOBS.map(j => JSON.parse(JSON.stringify(j))), sharedState: [] }; }

  const clone = x => JSON.parse(JSON.stringify(x));
  const abortError = () => { const e = new Error("aborted"); e.name = "AbortError"; return e; };
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortError());
      const t = setTimeout(() => { if (signal) signal.removeEventListener("abort", onAbort); resolve(); }, ms);
      function onAbort() { clearTimeout(t); reject(abortError()); }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  const err = (message, code, extra) => Object.assign(new Error(message), { code }, extra || {});

  /**
   * Deterministic fixture adapter. Every call is cancellable (signal) and bounded.
   * options: delayMs, pageSize (search hits per page), replyPage, maxScan (hits scanned before a partial stop),
   * permittedJobIds (Dispatch job permission stand-in; the fixture refuses other jobs).
   */
  function createFixtureAdapter(opts) {
    opts = opts || {};
    const delayMs = opts.delayMs == null ? 350 : opts.delayMs;
    const pageSize = opts.pageSize || 3, replyPage = opts.replyPage || 20, maxScan = opts.maxScan || 4;
    const permitted = new Set(opts.permittedJobIds || JOBS.map(j => j.id));
    const threads = buildThreads();
    const calls = { search: 0, loadThread: 0, postReply: 0 };
    const replied = new Map(); // requestId -> message (idempotent, like the server)
    let seq = 0;
    let scenario = "normal";

    const find = (workspace, channelId, rootTs) => threads.find(t => t.workspace === workspace && t.channelId === channelId && t.root.ts === rootTs);
    const stub = (t, hits) => ({ workspace: t.workspace, workspaceName: WS_NAMES[t.workspace], channelId: t.channelId, channelName: CHANNELS[t.channelId].name, root: clone(t.root), replyCount: t.replies.length, hitReplies: clone(hits), permalink: t.permalink, synthetic: true });

    // Message-level hits in index order: roots first, then replies. A thread hit both ways appears twice (duplicates).
    function candidateHits(terms) {
      const rootHits = [], replyHits = [];
      for (const t of threads) {
        if (!t.root.deleted && Core.matchText(t.root.text, terms).length) rootHits.push(stub(t, []));
        t.replies.filter(r => !r.deleted && Core.matchText(r.text, terms).length).forEach(r => replyHits.push(stub(t, [r])));
      }
      const rel = h => Core.scoreThread({ root: h.root, hitReplies: h.hitReplies }, terms).score;
      return rootHits.concat(replyHits).map((h, i) => ({ h, i, r: rel(h) })).sort((a, b) => b.r - a.r || a.i - b.i).map(x => x.h);
    }
    function consumeScenario() {
      if (scenario === "error") { scenario = "normal"; throw err("Slack lookup failed (simulated HTTP 500).", "server_error"); }
      if (scenario === "ratelimited") { scenario = "normal"; throw err("Slack is rate limiting requests (simulated HTTP 429).", "ratelimited", { retryAfterSec: 3 }); }
      if (scenario === "expired") throw err("Slack access expired (simulated token_revoked).", "token_expired");
    }

    return {
      kind: "fixture", canReply: true, calls,
      getScenario: () => scenario,
      setScenario: s => { scenario = s; },
      reconnect() { if (scenario === "expired") scenario = "normal"; },
      async search({ job, terms, cursor, signal }) {
        calls.search++;
        await wait(scenario === "slow" ? 2500 : delayMs, signal);
        if (!job || !permitted.has(String(job.id))) throw err("You do not have access to Slack lookup for this job.", "job_not_permitted");
        consumeScenario();
        const restricted = scenario === "limited" ? clone(RESTRICTED) : [];
        if (scenario === "none") return { threads: [], nextCursor: null, complete: true, restricted, notices: [] };
        let hits = candidateHits(terms);
        const partial = scenario === "partial", start = cursor ? Number(cursor) : 0;
        const cap = partial ? pageSize + 1 : maxScan * 10; // bounded scan: never read more than the cap
        const capped = hits.length > cap;
        if (capped) hits = hits.slice(0, cap);
        const end = Math.min(start + pageSize, hits.length), more = end < hits.length;
        const stopped = partial || capped;
        return {
          threads: hits.slice(start, end), nextCursor: more ? String(end) : null,
          // Complete only when every page of every readable source was read.
          complete: !more && !stopped && !restricted.length, restricted,
          notices: stopped && !more ? ["Search stopped at its scan limit. Older conversations were not checked."] : [],
        };
      },
      /** SIMULATED: mutates the in-memory fixture only. Nothing leaves this page. */
      async postReply({ workspace, channelId, threadTs, text, requestId, signal }) {
        calls.postReply++;
        await wait(Math.min(delayMs, 200), signal);
        consumeScenario();
        if (replied.has(requestId)) return { ok: true, replayed: true, message: clone(replied.get(requestId)) };
        const t = find(workspace, channelId, threadTs);
        if (!t) throw err("Thread not found or not visible.", "thread_not_found");
        const body = String(text || "").trim();
        if (!body) throw err("Write a reply first.", "bad_request");
        const last = [t.root, ...t.replies].reduce((m, x) => (Core.cmpTs(x.ts, m) > 0 ? x.ts : m), t.root.ts);
        const m = { ts: `${Number(last.split(".")[0]) + 60}.${String(900000 + ++seq).padStart(6, "0")}`, user: "Sandbox Dispatcher via Dispatch", text: `Sandbox Dispatcher replied via Dispatch:\n${body}`, simulated: true, viaDispatch: true };
        t.replies.push(m); replied.set(requestId, m);
        return { ok: true, message: clone(m) };
      },
      async loadThread({ workspace, channelId, ts: rootTs, cursor, signal }) {
        calls.loadThread++;
        await wait(delayMs, signal);
        consumeScenario();
        const t = find(workspace, channelId, rootTs);
        if (!t) throw err("Thread not found or not visible.", "thread_not_found");
        const start = cursor ? Number(cursor) : 0, end = Math.min(start + replyPage, t.replies.length);
        return { root: clone(t.root), replies: clone(t.replies.slice(start, end)).sort((a, b) => Core.cmpTs(a.ts, b.ts)), replyCount: t.replies.length, nextCursor: end < t.replies.length ? String(end) : null };
      },
    };
  }

  return { WS, WS2, CHANNELS, RESTRICTED, JOBS, PEOPLE, buildThreads, dashboardPayload, createFixtureAdapter, wait };
});
