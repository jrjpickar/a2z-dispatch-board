import test from "node:test";
import assert from "node:assert/strict";
import { deliverOpportunityEvent, drainOpportunityEvents } from "../lib/opportunity-outbox.mjs";

test("a failed Core delivery replays the confirmed opportunity after recovery", async () => {
  const rows = new Map();
  const store = {
    async setJSON(key, record, options) {
      assert.equal(options.onlyIfNew, true);
      if (!rows.has(key)) rows.set(key, structuredClone(record));
    },
    async get(key) { return rows.get(key); },
    async delete(key) { rows.delete(key); },
    async* list({ prefix }) { yield { blobs: [...rows.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) }; },
  };
  const openStore = () => store;
  const opp = { id: "job-1", status: "won", updatedAt: "2026-12-27T01:02:03.000Z", contact: { id: "contact-1", email: "unused@example.test" } };
  const offline = async () => { throw Object.assign(new Error("Core offline"), { code: "ECONNRESET" }); };
  await deliverOpportunityEvent(opp, "completed", offline, openStore);
  await deliverOpportunityEvent(opp, "completed", offline, openStore);
  assert.equal(rows.size, 1);
  const delivered = [];
  await drainOpportunityEvents(async (opportunity, operation) => {
    delivered.push({ opportunity, operation });
    return "pending";
  }, openStore);
  assert.deepEqual(delivered, [{
    opportunity: { id: opp.id, status: opp.status, updatedAt: opp.updatedAt, contact: { id: "contact-1", companyName: undefined } },
    operation: "completed",
  }]);
  assert.equal(rows.size, 0);
});

test("one event that always fails does not block the events behind it", async () => {
  const rows = new Map([["pending/a", { opportunity: { id: "bad" }, operation: "updated" }], ["pending/b", { opportunity: { id: "good" }, operation: "updated" }]]);
  const store = {
    async get(key) { return rows.get(key); },
    async delete(key) { rows.delete(key); },
    async* list() { yield { blobs: [...rows.keys()].map(key => ({ key })) }; },
  };
  await drainOpportunityEvents(async (opportunity) => {
    if (opportunity.id === "bad") throw new TypeError("cannot map this event");
    return "applied";
  }, () => store);
  assert.deepEqual([...rows.keys()], ["pending/a"]);
});
