// One-way copy of board state from Netlify Database (source) into the core Supabase
// database (target). Safe to run again: the default mode only inserts rows the target
// does not have, so a second run never overwrites newer core data.
//   mode "missing" (default): insert rows missing in the target (on conflict do nothing)
//   mode "refresh": also overwrite target rows with the source values. Use ONLY right
//                   before switching USE_CORE_STORAGE on, while nothing writes to core yet.
// Row values travel as JSON and are cast by the target table's own column types
// (jsonb_populate_recordset), so every table works without a per-table mapping.
const ident = name => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unsafe identifier ${name}`);
  return `"${name}"`;
};
const rows = (sql, text, params = []) => sql.unsafe(text, params);

export async function listTables(sql, schema) {
  const found = await rows(sql, `select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE' order by table_name`, [schema]);
  return found.map(r => r.table_name);
}
async function columnsOf(sql, schema, table) {
  const r = await rows(sql, `select column_name from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position`, [schema, table]);
  return r.map(x => x.column_name);
}
async function primaryKey(sql, schema, table) {
  const r = await rows(sql, `select a.attname as name from pg_index i
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
    where i.indrelid = ($1 || '.' || $2)::regclass and i.indisprimary
    order by array_position(i.indkey::int2[], a.attnum)`, [`"${schema}"`, `"${table}"`]);
  return r.map(x => x.name);
}
const count = async (sql, table) => Number((await rows(sql, `select count(*)::int as n from ${ident(table)}`))[0].n);

// Copy one table. Returns counts so the caller can show them.
export async function copyTable(source, target, table, { mode = 'missing', batch = 200, sourceSchema = 'public', targetSchema = 'dispatch' } = {}) {
  const t = ident(table);
  const [cols, targetCols, pk] = await Promise.all([columnsOf(source, sourceSchema, table), columnsOf(target, targetSchema, table), primaryKey(target, targetSchema, table)]);
  if (!pk.length) throw new Error(`${table} has no primary key in the target; refusing to copy it twice`);
  const shared = cols.filter(c => targetCols.includes(c)); // a newer target column keeps its default
  const list = shared.map(ident).join(', ');
  const conflict = mode === 'refresh' && shared.some(c => !pk.includes(c))
    ? `on conflict (${pk.map(ident).join(', ')}) do update set ${shared.filter(c => !pk.includes(c)).map(c => `${ident(c)} = excluded.${ident(c)}`).join(', ')}`
    : 'on conflict do nothing';
  const order = pk.map(ident).join(', ');
  const before = await count(target, table);
  // Already complete (same or more rows than the source): skip the slow scan. This is what lets
  // a repeated request move on to the tables it has not reached yet instead of rescanning.
  if (mode === 'missing' && before > 0 && before >= await count(source, table)) return { table, source: before, targetBefore: before, inserted: 0, targetAfter: before, skippedComplete: true };
  let inserted = 0;
  for (let offset = 0; ; offset += batch) {
    const page = await rows(source, `select ${list} from ${t} order by ${order} limit ${batch} offset ${offset}`);
    if (!page.length) break;
    const [{ n }] = await rows(target, `with ins as (insert into ${t} (${list}) select ${list} from jsonb_populate_recordset(null::${t}, $1::text::jsonb) ${conflict} returning 1) select count(*)::int as n from ins`, [JSON.stringify(page)]);
    inserted += Number(n);
    if (page.length < batch) break;
  }
  // bigserial ids copied as plain numbers: move the sequence past them.
  const serials = await rows(target, `select column_name from information_schema.columns where table_schema = $1 and table_name = $2 and column_default like 'nextval(%'`, [targetSchema, table]);
  for (const { column_name: col } of serials) {
    await rows(target, `select setval(pg_get_serial_sequence($1, $2), greatest((select coalesce(max(${ident(col)}), 0) from ${t}), 1), (select count(*) > 0 from ${t}))`, [`"${targetSchema}".${t}`, col]);
  }
  return { table, source: await count(source, table), targetBefore: before, inserted, targetAfter: await count(target, table) };
}

// Copy every table both sides have (or just `tables`). dryRun only counts.
// `deadlineMs` stops between tables so a serverless run can answer; call again to finish
// (copied tables are cheap to re-check because nothing is overwritten in "missing" mode).
export async function backfill(source, target, { tables, mode = 'missing', dryRun = false, deadlineMs, sourceSchema = 'public', targetSchema = 'dispatch' } = {}) {
  if (!['missing', 'refresh'].includes(mode)) throw new Error('mode must be "missing" or "refresh"');
  const [have, want] = await Promise.all([listTables(source, sourceSchema), listTables(target, targetSchema)]);
  const names = (tables?.length ? tables : have).filter(t => have.includes(t) && want.includes(t));
  const skipped = (tables?.length ? tables : have).filter(t => !names.includes(t));
  const started = Date.now();
  const results = [], remaining = [];
  for (const table of names) {
    if (deadlineMs && Date.now() - started > deadlineMs) { remaining.push(table); continue; }
    if (dryRun) results.push({ table, source: await count(source, table), targetBefore: await count(target, table) });
    else results.push(await copyTable(source, target, table, { mode, sourceSchema, targetSchema }));
  }
  const missingInTarget = results.filter(r => !dryRun && r.targetAfter < r.source).map(r => r.table);
  return { ok: !remaining.length && !missingInTarget.length, dryRun, mode, done: !remaining.length, remaining, skipped, missingInTarget, tables: results };
}
