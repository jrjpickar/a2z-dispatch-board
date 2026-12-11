// Run the actual postgres.js driver against a local PostgreSQL protocol transport.
// A Supabase transaction pooler must not receive another query before ReadyForQuery.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import postgres from 'postgres';
import { PGlite } from '@electric-sql/pglite';
const message = (type, body) => {
  const bytes = Buffer.alloc(5 + body.length);
  bytes.write(type); bytes.writeInt32BE(4 + body.length, 1); body.copy(bytes, 5);
  return bytes;
};
const transports = [];
mock.module('postgres', { defaultExport: (_url, options) => {
  const pg = new PGlite();
  const state = { pg, active: 0, peak: 0 };
  let started = false, pending = Promise.resolve();
  const socket = new Duplex({
    read() {},
    write(bytes, _encoding, done) {
      if (!started) {
        started = true;
        setImmediate(() => this.push(Buffer.concat([
          message('R', Buffer.alloc(4)),
          message('S', Buffer.from('server_version\0' + '17.0\0')),
          message('S', Buffer.from('client_encoding\0UTF8\0')),
          message('Z', Buffer.from('I'))
        ])));
        done(); return;
      }
      if (bytes[0] === 88) { this.push(null); done(); return; } // Terminate
      for (let at = 0; at < bytes.length; at += bytes.readInt32BE(at + 1) + 1) {
        if (bytes[at] === 80) { state.active++; state.peak = Math.max(state.peak, state.active); } // Parse
      }
      const copy = Buffer.from(bytes);
      pending = pending.then(async () => {
        await pg.waitReady;
        const response = Buffer.from(await pg.execProtocolRaw(copy));
        // Make pipelining observable before releasing this query's response.
        await new Promise(resolve => setTimeout(resolve, 10));
        for (let at = 0; at < response.length; at += response.readInt32BE(at + 1) + 1) {
          if (response[at] === 90) state.active--; // ReadyForQuery
        }
        this.push(response);
      }).catch(error => this.destroy(error));
      done();
    }
  });
  state.socket = socket;
  transports.push(state);
  // One connection makes simultaneous reads contend, as they do on a busy pool.
  return postgres('postgres://test:test@localhost/test', { ...options, max: 1,
    socket: () => socket, ssl: false, fetch_types: false, onnotice() {} });
} });
process.env.CORE_DB_URL = 'postgres://test:test@pooler.test:6543/postgres';
const { coreDb } = await import('../netlify/functions/db.mjs');
const { coreSql } = await import('../lib/core-store.mjs');
for (const [name, connect] of [['dispatch state', coreDb], ['core jobs', coreSql]]) {
  test(`${name}: parallel reads return all rows without pipelining`, { timeout: 10000 }, async () => {
    const sql = connect(), state = transports.at(-1);
    try {
      const rows = await Promise.all([sql`select 1 as n`, sql`select 2 as n`, sql`select 3 as n`, sql`select 4 as n`]);
      assert.deepEqual(rows.map(r => r[0].n), [1, 2, 3, 4]);
      assert.equal(state.peak, 1, 'only one query in flight per transaction-pooler connection');
    } finally {
      await sql.end({ timeout: 1 }); state.socket.destroy(); await state.pg.close();
    }
  });
}
