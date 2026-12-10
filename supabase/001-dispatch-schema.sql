-- Run once in the Supabase SQL editor as the database owner (postgres role). Review first.
-- Creates the schema the dispatch board's tables live in and lets the app_dispatch role
-- own what it creates there. The board creates its own tables on first use
-- (netlify/functions/db.mjs ensureSchema), only inside schema "dispatch".
create schema if not exists dispatch;
grant usage, create on schema dispatch to app_dispatch;
alter default privileges in schema dispatch grant all on tables to app_dispatch;
alter default privileges in schema dispatch grant all on sequences to app_dispatch;
-- The Supabase transaction pooler cannot set search_path per connection, so set it on the role.
alter role app_dispatch set search_path = dispatch, public;
