// Employee notes (Admin > Employee stats), kept in Netlify Blobs: store "attendance-notes",
// one blob per employee, keyed by the worker key ("id:<GHL contact>", "phone:<10 digits>" or "name:<slug>").
//   { key, name, phone, notes: [{ id, note, by, at, deletedAt?, deletedBy? }] }
// Deleting a note hides it; the entry stays in the blob. Notes written before this moved here live in the
// attendance_notes table; the panel still reads them (and can still delete them), new notes go to Blobs.
import { randomUUID } from 'node:crypto';
import { StateError } from './state.mjs';

export const NOTE_KEY = /^(id:[A-Za-z0-9_-]{1,80}|phone:\d{10}|name:[a-z0-9-]{1,60}|[A-Za-z0-9_-]{1,80})$/;
export const NOTE_ID = /^n-[a-f0-9-]{36}$/;
export const MAX_NOTE = 1000;
const MAX_PER_EMPLOYEE = 500;

let storePromise;
const defaultStore = () => storePromise ||= import('@netlify/blobs').then(({ getStore }) => getStore({ name: 'attendance-notes', consistency: 'strong' }));

export const cleanNoteText = v => String(v ?? '').replace(/\r/g, '').trim().slice(0, MAX_NOTE);

async function readEntry(store, key) {
  const entry = await store.get(key, { type: 'json' });
  return entry && Array.isArray(entry.notes) ? entry : null;
}

// Every live note, flat, for the panel. Reads in small parallel batches.
export async function listNotes(store = defaultStore) {
  const s = await (typeof store === 'function' ? store() : store);
  const keys = [];
  for await (const page of s.list({ paginate: true })) for (const b of page.blobs) keys.push(b.key);
  const out = [];
  for (let i = 0; i < keys.length; i += 20) {
    const entries = await Promise.all(keys.slice(i, i + 20).map(k => readEntry(s, k).catch(() => null)));
    entries.forEach((e, n) => {
      if (!e) return;
      for (const note of e.notes) if (!note.deletedAt) out.push({ id: note.id, key: keys[i + n], name: e.name || '', phone: e.phone || '', note: note.note, by: note.by || '', at: note.at });
    });
  }
  return out;
}

export async function addNote({ key, name, phone, note, by }, store = defaultStore) {
  if (!NOTE_KEY.test(String(key || ''))) throw new StateError('Unknown employee.');
  const s = await (typeof store === 'function' ? store() : store);
  const entry = (await readEntry(s, key)) || { key, name: '', phone: '', notes: [] };
  entry.name = String(name || entry.name || '').slice(0, 80); entry.phone = String(phone || entry.phone || '').slice(0, 30);
  const row = { id: `n-${randomUUID()}`, note, by: String(by || '').slice(0, 80), at: new Date().toISOString() };
  entry.notes = [...entry.notes, row].slice(-MAX_PER_EMPLOYEE);
  await s.setJSON(key, entry);
  return { ...row, key, name: entry.name };
}

export async function deleteNote({ key, id, by }, store = defaultStore) {
  if (!NOTE_KEY.test(String(key || '')) || !NOTE_ID.test(String(id || ''))) throw new StateError('Unknown note.');
  const s = await (typeof store === 'function' ? store() : store);
  const entry = await readEntry(s, key);
  const row = entry?.notes.find(n => n.id === id && !n.deletedAt);
  if (!row) throw new StateError('That note is already gone.', 404);
  row.deletedAt = new Date().toISOString(); row.deletedBy = String(by || '').slice(0, 80);
  await s.setJSON(key, entry);
  return { name: entry.name };
}
