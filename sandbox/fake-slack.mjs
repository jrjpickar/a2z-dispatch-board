// A made-up Slack: answers the Slack calls lib/driver-day-logs.mjs makes, in memory, and draws the
// channel at /slack/. Used by the sandbox and the tests. Nothing leaves this computer.
export function createFakeSlack() {
  const messages = [], files = new Map(), calls = [];
  let clock = 1760000000, count = 0;
  const reply = body => Response.json(body);
  const slack = {
    down: false, calls, messages, fail: {}, // fail: { 'method': 'slack_error' } answers that method with an error
    reset() { messages.length = calls.length = 0; files.clear(); },
    file: id => files.get(id),
    view: () => messages.filter(m => !m.thread).map(m => ({ ...m, replies: messages.filter(r => r.thread === m.ts) })),
    async fetch(address, init = {}) {
      const url = new URL(address);
      if (slack.down) throw new Error('offline');
      if (url.hostname === 'files.slack.com') { const file = files.get(url.pathname.split('/').pop()); file.bytes = Buffer.from(init.body); return new Response('OK'); }
      const method = url.pathname.replace('/api/', '');
      const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : Object.fromEntries(url.searchParams);
      calls.push({ method, body });
      if (slack.fail[method]) return reply({ ok: false, error: slack.fail[method] });
      if (method === 'chat.postMessage') {
        if (body.thread_ts && !messages.some(m => m.ts === body.thread_ts)) return reply({ ok: false, error: 'thread_not_found' });
        const message = { ts: `${++clock}.000100`, thread: body.thread_ts || '', text: body.text, at: new Date().toISOString() };
        messages.push(message); return reply({ ok: true, ts: message.ts, channel: body.channel });
      }
      if (method === 'chat.update') {
        const message = messages.find(m => m.ts === body.ts);
        if (!message) return reply({ ok: false, error: 'message_not_found' });
        message.text = body.text; message.edited = true; return reply({ ok: true, ts: body.ts });
      }
      if (method === 'chat.getPermalink') return reply({ ok: true, permalink: `https://sandbox.slack.com/archives/${body.channel}/p${body.message_ts.replace('.', '')}` });
      if (method === 'files.getUploadURLExternal') {
        const id = 'F' + ++count, ext = body.filename.split('.').pop();
        files.set(id, { name: body.filename, type: { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf', svg: 'image/svg+xml' }[ext] || 'application/octet-stream' });
        return reply({ ok: true, file_id: id, upload_url: 'https://files.slack.com/upload/' + id });
      }
      if (method === 'files.completeUploadExternal') {
        messages.push({ ts: `${++clock}.000100`, thread: body.thread_ts || '', text: '', at: new Date().toISOString(), files: body.files.map(f => ({ ...f, type: files.get(f.id).type })) });
        return reply({ ok: true, files: body.files });
      }
      return reply({ ok: false, error: 'unknown_method' });
    }
  };
  return slack;
}

export const slackPage = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Made-up Slack</title>
<style>body{margin:0;font:15px/1.45 system-ui;color:#1d1c1d;background:#fff}h1{font-size:17px;margin:0;padding:12px 18px;border-bottom:1px solid #ddd;position:sticky;top:0;background:#fff}h1 small{font-weight:400;color:#616061;margin-left:8px}
.m{display:grid;grid-template-columns:36px 1fr;gap:10px;padding:10px 18px}.a{width:36px;height:36px;border-radius:6px;background:#2c5f7c;color:#fff;display:grid;place-items:center;font-weight:700}.t{white-space:pre-line}.n{font-weight:700}.n small{font-weight:400;color:#616061;margin-left:6px}
details{margin:0 18px 14px 64px}summary{cursor:pointer;color:#1264a3;font-weight:600;font-size:13px;padding:4px 0}details .m{padding:8px 0}details .a{width:28px;height:28px;font-size:12px}.f{display:inline-block;font-size:12.5px;color:#616061;text-decoration:none}.f img{display:block;height:150px;border:1px solid #ddd;border-radius:8px;margin-top:4px}.e{color:#616061;font-size:12px}</style>
<h1># driver-logs <small>made-up Slack, nothing is really posted</small></h1><div id="c"></div>
<script>const esc=s=>String(s).replace(/"/g,'&quot;');let last='';
const text=s=>s.replace(/:truck:/g,'\\u{1F69A}').replace(/\\*([^*\\n]+)\\*/g,'<b>$1</b>').replace(/(^|\\n)_([^_\\n]+)_/g,'$1<i>$2</i>');
const row=m=>'<div class="m"><div class="a">A</div><div><div class="n">A2Z Dispatch<small>'+new Date(m.at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})+'</small></div><div class="t">'+text(m.text)+(m.edited?' <span class="e">(edited)</span>':'')+'</div>'+(m.files||[]).map(f=>'<a class="f" target="_blank" href="/__sandbox/slack-file/'+esc(f.id)+'">'+esc(f.title)+(f.type.startsWith('image/')?'<img src="/__sandbox/slack-file/'+esc(f.id)+'" alt="'+esc(f.title)+'">':' (PDF)')+'</a>').join('')+'</div></div>';
async function draw(){const body=await(await fetch('/__sandbox/slack')).text();if(body===last)return;last=body;const open=new Set([...document.querySelectorAll('details[open]')].map(d=>d.dataset.ts));const list=JSON.parse(body);
c.innerHTML=list.map((m,i)=>row(m)+(m.replies.length?'<details data-ts="'+m.ts+'"'+(open.has(m.ts)||i===list.length-1?' open':'')+'><summary>'+m.replies.length+' replies</summary>'+m.replies.map(row).join('')+'</details>':'')).join('')||'<p style="padding:18px">No posts yet.</p>';scrollTo(0,document.body.scrollHeight);}
setInterval(draw,1500);draw();</script>`;
