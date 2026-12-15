import test from 'node:test';
import assert from 'node:assert/strict';
import { addNote, deleteNote, listNotes } from '../lib/attendance-notes.mjs';

// In-memory stand-in for a Netlify Blobs store (no real Blobs, no network).
function fakeStore() {
  const m = new Map();
  return {
    get: async k => (m.has(k) ? JSON.parse(m.get(k)) : null),
    setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); },
    async *list() { yield { blobs: [...m.keys()].map(key => ({ key })) }; }
  };
}

test('notes are stored per employee and listed back', async () => {
  const s = fakeStore();
  await addNote({ key: 'id:abc123', name: 'Zed Last', phone: '5551234567', note: 'Late twice, called ahead', by: 'Jesse' }, s);
  await addNote({ key: 'phone:5559876543', name: 'Al First', note: 'Great on demo', by: 'Jesse' }, s);
  const notes = await listNotes(s);
  assert.equal(notes.length, 2);
  assert.ok(notes.every(n => /^n-/.test(n.id)));
  assert.equal(notes.find(n => n.key === 'id:abc123').name, 'Zed Last');
});

test('deleting hides the note and keeps the entry', async () => {
  const s = fakeStore();
  const n = await addNote({ key: 'id:abc123', name: 'Zed', note: 'x', by: 'J' }, s);
  await deleteNote({ key: 'id:abc123', id: n.id, by: 'J' }, s);
  assert.equal((await listNotes(s)).length, 0);
  assert.equal((await s.get('id:abc123')).notes.length, 1);
  await assert.rejects(deleteNote({ key: 'id:abc123', id: n.id }, s), /already gone/);
});

test('bad keys are refused', async () => {
  await assert.rejects(addNote({ key: '../x y', note: 'x' }, fakeStore()), /Unknown employee/);
});
