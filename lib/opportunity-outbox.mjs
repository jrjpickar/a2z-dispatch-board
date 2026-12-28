import { createHash } from 'node:crypto';
import { getStore } from '@netlify/blobs';

const defaultStore = () => getStore({ name: STORE_NAME, consistency: 'strong' });

const STORE_NAME = "core-opportunity-outbox";
const PENDING = "pending/";
const IO_TIMEOUT_MS = 2000;
const keys = ["id", "name", "pipelineId", "pipelineStageId", "status", "monetaryValue", "contactId", "assignedTo",
  "customFields", "createdAt", "updatedAt", "lastStatusChangeAt", "lastStageChangeAt"];

function snapshot(opportunity) {
  const data = Object.fromEntries(keys.filter(key => Object.hasOwn(opportunity, key)).map(key => [key, opportunity[key]]));
  if (Object.hasOwn(opportunity, "contact")) {
    const contact = opportunity.contact;
    data.contact = contact && { id: contact.id, companyName: contact.companyName };
  }
  return data;
}

async function bounded(work) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("Outbox I/O deadline"), { code: "TIMEOUT" })), IO_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function submit(store, key, event, write) {
  try {
    const result = await bounded(write(event.opportunity, event.operation));
    if (store) await bounded(store.delete(key));
    return result;
  } catch (error) {
    // The outbox is independent from Core. Keep the same confirmed payload for replay.
    if (store && /^22/.test(String(error.code || ""))) {
      try {
        await bounded(store.setJSON(key.replace(PENDING, "invalid/"), event, { onlyIfNew: true }));
        await bounded(store.delete(key));
        return "invalid";
      } catch (quarantineError) {
        console.error("Core opportunity outbox quarantine failed", { code: quarantineError.code });
      }
    }
    console.error("Core opportunity outbox delivery failed", { operation: event.operation, code: error.code, queued: !!store });
  }
}

async function deliverOpportunityEvent(opportunity, operation, write, openStore = defaultStore) {
  const event = { opportunity: snapshot(opportunity), operation };
  const key = PENDING + createHash("sha256").update(JSON.stringify(event)).digest("hex");
  let store;
  try {
    store = await bounded(Promise.resolve().then(openStore));
    await bounded(store.setJSON(key, event, { onlyIfNew: true }));
  } catch (error) {
    store = null;
    console.error("Core opportunity outbox enqueue failed", { operation, code: error.code });
  }
  return submit(store, key, event, write);
}

async function drainOpportunityEvents(write, openStore = defaultStore) {
  try {
    const started = Date.now();
    const store = await bounded(Promise.resolve().then(openStore));
    const batches = store.list({ prefix: PENDING, paginate: true })[Symbol.asyncIterator]();
    const batch = await bounded(batches.next());
    for (const { key } of (batch.value?.blobs || []).slice(0, 20)) {
      if (Date.now() - started > 6500) break;
      const event = await bounded(store.get(key, { type: "json" }));
      if (event) await submit(store, key, event, write); // a failed event stays queued
    }
  } catch (error) {
    console.error("Core opportunity outbox sweep failed", { code: error.code });
  }
}

export { deliverOpportunityEvent, drainOpportunityEvents };
