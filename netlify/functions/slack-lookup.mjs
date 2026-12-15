// Per-job Slack conversation lookup and replies: /api/slack-lookup (see lib/slack-route.mjs and lib/slack-live.mjs).
// Off unless SLACK_USER_TOKEN is set in Netlify (SLACK_ALLOWED_CHANNELS optionally narrows it).
import { db, ensureSchema } from './db.mjs';
import { authorizeRead, authorizeWrite } from '../../lib/http.mjs';
import { sessionFromRequest, profileType } from '../../lib/session.mjs';
import { logActivity } from '../../lib/activity.mjs';
import { createSlackLookup } from '../../lib/slack-live.mjs';
import { routeSlack } from '../../lib/slack-route.mjs';

let lookup = null;
export default async function handler(request) {
  lookup ||= createSlackLookup();
  return routeSlack(request, {
    lookup, authorizeRead, authorizeWrite, sessionFromRequest,
    isViewerOrBlocked: async session => { const sql = db(); await ensureSchema(sql); return ['viewer', 'blocked'].includes(await profileType(sql, session)); },
    isAdminProfile: async session => { const sql = db(); await ensureSchema(sql); return ['admin', 'senior'].includes(await profileType(sql, session)); },
    // Who looked at / replied to which job (no message text). Best effort: never blocks the action.
    audit: (action, session, jobId, detail) => { if (action === 'reply') { const sql = db(); logActivity(sql, session, 'slack_reply', jobId, detail); } },
  });
}
