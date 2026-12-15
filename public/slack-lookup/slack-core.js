/* Slack conversation lookup (LOCAL SANDBOX): pure search/rank/dedupe helpers.
 * No DOM, no network, no secrets. Browser global: A2ZSlackCore. Also loads in Node.
 *
 * Adapted, with attribution, from the a2zestimatingdesk Slack sandbox
 * (slack-sandbox/slack-core.js, local fixture sandbox, not a verified Slack integration).
 * Changes for Dispatch Board: job terms come from the board job (opportunity id, short id,
 * address/project name, client, aliases); the synthetic-link check is added; no posting. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.A2ZSlackCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SUFFIX = { street: "st", st: "st", avenue: "ave", ave: "ave", av: "ave", boulevard: "blvd", blvd: "blvd", road: "rd", rd: "rd", drive: "dr", dr: "dr", lane: "ln", ln: "ln", court: "ct", ct: "ct", way: "way", place: "pl", pl: "pl", highway: "hwy", hwy: "hwy", parkway: "pkwy", pkwy: "pkwy", circle: "cir", cir: "cir" };
  const DIR = { north: "n", n: "n", south: "s", s: "s", east: "e", e: "e", west: "w", w: "w" };
  const SUFFIXES = new Set(Object.values(SUFFIX));
  const WEIGHT = { id: 100, shortid: 60, address: 80, project: 60, alias: 40, "street-name": 15, client: 15 };
  const KIND_LABEL = { id: "Opportunity ID", shortid: "Short ID", address: "Full address", project: "Job name", alias: "Alias", "street-name": "Street name only", client: "Client" };

  /** Slack timestamps are strings ("1717000000.000200"). Never parse to float. */
  function cmpTs(a, b) {
    const [as, af = ""] = String(a).split("."), [bs, bf = ""] = String(b).split(".");
    if (as.length !== bs.length) return as.length - bs.length;
    if (as !== bs) return as < bs ? -1 : 1;
    const n = Math.max(af.length, bf.length), x = af.padEnd(n, "0"), y = bf.padEnd(n, "0");
    return x === y ? 0 : x < y ? -1 : 1;
  }
  const isTs = s => typeof s === "string" && /^\d{1,12}\.\d{1,9}$/.test(s);

  function tokens(s) {
    return String(s || "").toLowerCase().replace(/[#.,;:()"'`]/g, " ").replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter(Boolean);
  }
  const normTokens = s => tokens(s).map(t => SUFFIX[t] || DIR[t] || t);

  /** "1420 N. Maple Ridge Drive, Sacramento, CA" -> street line only. full is null without a street number. */
  function parseAddress(address) {
    const t = normTokens(String(address || "").split(",")[0]);
    if (!t.length) return null;
    const number = /^\d+$/.test(t[0]) ? t[0] : "";
    const rest = number ? t.slice(1) : t;
    const nameTokens = rest.filter((x, i) => !(i === 0 && DIR[x] && rest.length > 2));
    const suffix = nameTokens.length && SUFFIXES.has(nameTokens[nameTokens.length - 1]) ? nameTokens[nameTokens.length - 1] : "";
    const bare = suffix ? nameTokens.slice(0, -1) : nameTokens;
    return { number, nameTokens: bare, full: number && bare.length ? [number, ...bare] : null, suffix };
  }
  function seqEnd(hay, needle) {
    if (!needle || !needle.length) return -1;
    outer: for (let i = 0; i + needle.length <= hay.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i + needle.length;
    }
    return -1;
  }
  const dropDirs = toks => toks.filter((t, i) => !(DIR[t] && i > 0 && /^\d+$/.test(toks[i - 1])));
  function hasPhrase(text, phrase) {
    const n = tokens(phrase);
    if (!n.length) return false;
    const hay = tokens(text);
    return seqEnd(hay, n) >= 0;
  }

  /**
   * Candidate search terms for a board job. job = { id, name, address, projectName, client, companyName }.
   * Board jobs keep the address in `name`; a name without a street number is treated as a project name.
   * Terms are editable by the user: the panel passes the surviving terms back in.
   */
  function buildTerms(job, aliases) {
    const out = [];
    const add = (kind, value, label) => { value = String(value || "").trim(); if (value) out.push({ kind, value, label: label || KIND_LABEL[kind] }); };
    const id = String(job.id || "").trim();
    add("id", id);
    if (id.length > 10) add("shortid", id.slice(-8)); // the board shows the last 8 characters as the Job ID
    const place = job.address || job.name;
    const a = parseAddress(place);
    if (a && a.full) add("address", place); else add("project", place, "Job name");
    if (job.projectName && job.projectName !== place) add("project", job.projectName);
    add("client", job.companyName || job.client);
    (aliases || []).forEach(x => add("alias", x));
    const seen = new Set();
    return out.filter(t => { const k = t.kind + "|" + t.value.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  }
  const termKey = t => t.kind + "|" + t.value;

  /** Signals for one message's text. A street number alone and a client name alone never prove a match. */
  function matchText(text, terms) {
    const signals = [];
    const raw = String(text || "");
    const words = raw.toLowerCase().split(/[^a-z0-9_-]+/);
    const hay = dropDirs(normTokens(raw));
    for (const t of terms) {
      if (t.kind === "id" || t.kind === "shortid") {
        if (words.includes(t.value.toLowerCase())) signals.push({ kind: t.kind, weight: WEIGHT[t.kind], term: t.value });
      } else if (t.kind === "address") {
        const a = parseAddress(t.value);
        if (!a) continue;
        const end = a.full ? seqEnd(hay, a.full) : -1;
        const next = end >= 0 ? hay[end] : "";
        const clash = end >= 0 && a.suffix && SUFFIXES.has(next) && next !== a.suffix; // "Maple Ridge Ct" is not "Maple Ridge Dr"
        if (a.full && end >= 0 && !clash) signals.push({ kind: "address", weight: WEIGHT.address, term: t.value });
        else if (a.nameTokens.length && seqEnd(hay, a.nameTokens) >= 0) signals.push({ kind: "street-name", weight: WEIGHT["street-name"], term: a.nameTokens.join(" ") });
      } else if (t.kind === "project" || t.kind === "alias" || t.kind === "client") {
        if (hasPhrase(raw, t.value)) signals.push({ kind: t.kind, weight: WEIGHT[t.kind], term: t.value });
      }
    }
    return signals;
  }

  /** Score a thread: root plus any replies seen. Reply matches count and keep the thread (parent) as the result. */
  function scoreThread(thread, terms) {
    const where = [];
    const byKey = new Map();
    const take = (msgs, place) => {
      for (const m of msgs) {
        if (!m || m.deleted) continue;
        for (const s of matchText(m.text, terms)) {
          const key = s.kind + "|" + s.term;
          if (!byKey.has(key)) byKey.set(key, s);
          if (!where.includes(place)) where.push(place);
        }
      }
    };
    take([thread.root], "post");
    take(thread.hitReplies || thread.replies || [], "reply");
    const signals = [...byKey.values()];
    const score = signals.reduce((n, s) => n + s.weight, 0);
    const strong = signals.some(s => s.weight >= 60) || score >= 90;
    const level = score <= 0 ? "none" : strong ? "strong" : score >= 30 ? "uncertain" : "none";
    return { score, level, signals, where, reasons: signals.map(s => `${KIND_LABEL[s.kind] || s.kind}: ${s.term}`) };
  }

  const threadKey = t => [t.workspace, t.channelId, t.root.ts].join(":");

  /** Merge hit batches (dedupe by workspace+channel+root ts) then rank. Ambiguous ones are never auto-bound. */
  function dedupeAndRank(threads, terms, decisions) {
    const map = new Map();
    for (const t of threads) {
      const k = threadKey(t), prev = map.get(k);
      if (!prev) { map.set(k, t); continue; }
      const seen = new Map();
      [...(prev.hitReplies || []), ...(t.hitReplies || [])].forEach(r => seen.set(r.ts, r));
      map.set(k, { ...prev, replyCount: Math.max(prev.replyCount || 0, t.replyCount || 0), hitReplies: [...seen.values()].sort((a, b) => cmpTs(a.ts, b.ts)) });
    }
    const out = [];
    for (const t of map.values()) {
      const m = scoreThread(t, terms), key = threadKey(t), d = decisions && decisions[key];
      if (d === "exclude") { out.push({ thread: t, key, ...m, decision: "exclude" }); continue; }
      if (m.level === "none" && d !== "include") continue;
      out.push({ thread: t, key, ...m, decision: d || null });
    }
    const lvl = r => (r.decision === "exclude" ? 3 : r.decision === "include" || r.level === "strong" ? 0 : 1);
    out.sort((a, b) => lvl(a) - lvl(b) || b.score - a.score || cmpTs(b.thread.root.ts, a.thread.root.ts));
    return out;
  }

  /** Only https links on slack.com hosts may ever be navigated (real content, future). */
  function safeSlackUrl(u) {
    try {
      const url = new URL(String(u));
      if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
      const h = url.hostname.toLowerCase();
      return h === "slack.com" || h.endsWith(".slack.com") ? url.href : null;
    } catch (e) { return null; }
  }
  /** Synthetic links use the reserved .invalid host and must never navigate. */
  function isSyntheticUrl(u) { try { return new URL(String(u)).hostname.toLowerCase().endsWith(".invalid"); } catch (e) { return false; } }

  const excerpt = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  function fmtTs(ts) {
    const d = new Date(Number(String(ts).split(".")[0]) * 1000);
    return isNaN(d) ? "" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" }) + " UTC";
  }
  function fmtDate(ts) {
    const d = new Date(Number(String(ts).split(".")[0]) * 1000);
    return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  }

  return { cmpTs, isTs, normTokens, parseAddress, buildTerms, termKey, matchText, scoreThread, dedupeAndRank, threadKey, safeSlackUrl, isSyntheticUrl, excerpt, fmtTs, fmtDate, KIND_LABEL, WEIGHT };
});
