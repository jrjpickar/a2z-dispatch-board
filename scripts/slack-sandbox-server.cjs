// Local-only server for the Slack conversation lookup sandbox. NOT part of the build or deploy.
//   node scripts/slack-sandbox-server.cjs [port]   ->  http://127.0.0.1:4178/
// Serves the unmodified index.html with slack-sandbox/*.js injected on the way out and a strict CSP
// (connect-src 'self'), so the page cannot reach any other host. Binds to 127.0.0.1 only; makes no outbound requests.
// Board /api calls are answered with synthetic data in the browser (slack-sandbox/sandbox-boot.js).
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const SHIPPED = ["slack-core.js", "slack-panel.js", "slack-loader.js"]; // slack-lookup/ (also in the standard build)
const SANDBOX = ["slack-fixtures.js", "sandbox-boot.js"]; // slack-sandbox/ (local only)
const FILES = [...SHIPPED, ...SANDBOX];
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; form-action 'self'; base-uri 'self'";

function page() {
  let html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  html = html.replace(/<link[^>]*(fonts\.googleapis|fonts\.gstatic)[^>]*>\s*/gi, ""); // no third-party resources
  const tags = FILES.map(f => `<script src="/${SHIPPED.includes(f) ? "slack-lookup" : "slack-sandbox"}/${f}"></script>`).join("\n");
  const out = html.replace(/<meta charset[^>]*>/i, m => `${m}\n${tags}`);
  if (out === html) throw new Error("sandbox injection point not found");
  return out;
}
const server = http.createServer((req, res) => {
  const h = { "Cache-Control": "no-store", "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff" };
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, h); return res.end(); }
  const p = new URL(req.url, "http://x").pathname;
  if (p === "/" || p === "/index.html") { res.writeHead(200, { ...h, "Content-Type": "text/html; charset=utf-8" }); return res.end(page()); }
  const m = /^\/(slack-sandbox|slack-lookup)\/([\w.-]+)$/.exec(p);
  if (m && (m[1] === "slack-lookup" ? SHIPPED : SANDBOX).includes(m[2])) { res.writeHead(200, { ...h, "Content-Type": "text/javascript; charset=utf-8" }); return res.end(fs.readFileSync(path.join(root, m[1], m[2]))); }
  res.writeHead(404, { ...h, "Content-Type": "text/plain" }); res.end("Not found (sandbox)");
});
if (require.main === module) {
  const port = Number(process.argv[2] || process.env.PORT || 4178);
  server.listen(port, "127.0.0.1", () => console.log(`Slack lookup sandbox: http://127.0.0.1:${port}/  (synthetic data, local only)`));
}
module.exports = { server, page, CSP, FILES };
