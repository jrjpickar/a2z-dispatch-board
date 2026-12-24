// Local sandbox for the board's Jobs Scheduled > Time Clock, opened straight on that screen.
//   node sandbox/time-clock-board-server.mjs   then open http://localhost:8788/
// Real code: index.html (read on every load, so edits show on refresh). Every /api answer is
// made-up data kept here; nothing is saved and no live service is called.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const PORT = Number(process.env.PORT || 8788);
const page = new URL('../index.html', import.meta.url);
const fmt = opts => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', ...opts });
const today = () => fmt({}).format(new Date());

function sampleDay() {
  const day = today();
  const [h, m] = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':').map(Number);
  // Minutes ago, squeezed so every punch stays inside today even early in the morning.
  const scale = Math.min(1, (h * 60 + m) / 200);
  const at = min => new Date(Date.now() - min * scale * 60000).toISOString();
  const spot = (min, lat, lng, status = 'onsite', dist = 80) => ({ at: at(min), lat, lng, acc: 40, dist, status, auto: false });
  const signed = (work, min, extra = {}) => ({ work, notes: '', lang: '', breaksCertified: true, breaksNote: '', locationConsent: true, overtime: false, overtimeAuthorizedBy: '', signedAt: at(min), hasSignature: true, auto: false, manual: false, ...extra });
  const shift = (id, key, name, jobId, jobAddress, clientName, clockIn, clockOut, last, summary, extra = {}) => ({
    id, revision: id, workerKey: key, workerName: name, workerPhone: '', jobId, jobAddress, clientName, clockIn, clockOut, last: last || clockIn,
    trail: [clockIn, last, clockOut].filter(Boolean).map(p => ({ at: p.at, lat: p.lat, lng: p.lng, status: p.status })), summary, ...extra });
  const photo = min => ({ mileagePhoto: { at: at(min), archived: false } });
  const route = (moveId, clientName, equipment, assetName, scheduledTime, status, stops, clocked = true) => ({ moveId, clocked, status, clientName, equipment, movementType: '', assetName, scheduledTime,
    stops: stops.map(([type, address, min]) => ({ type, address, scheduledDate: day, scheduledTime: '', completedAt: min == null ? '' : at(min) })) });

  const shifts = [
    shift('d1-a', 'd1', 'Sample Driver One', 'driver-route:r1', '412 Alder St', 'Harbor Remodel', spot(190, 47.606, -122.332), null, spot(4, 47.612, -122.341, 'away', 2900), null, photo(192)),
    shift('d2-a', 'd2', 'Sample Driver Two', 'driver-route:r4', '1500 Dock Rd', 'Dock Warehouse', spot(170, 47.58, -122.35, 'away', 9800), null, spot(75, 47.59, -122.33, 'away', 7200), null, { mileagePhoto: null }),
    shift('d3-a', 'd3', 'Sample Driver Three', 'driver-route:r5', '27 Cedar Ct', 'Cedar Clinic', spot(185, 47.62, -122.32), spot(30, 47.62, -122.32), null, signed('Swapped both cans', 30, { notes: 'Gate code did not work. Call client before next trip.', breaksCertified: false, breaksNote: 'Missed second break' }), photo(187)),
    shift('w1-a', 'w1', 'Sample Laborer A', 'job-1', '900 Union St', 'Union Tower TI', spot(180, 47.61, -122.33), null, spot(6, 47.61, -122.33), null),
    shift('w2-a', 'w2', 'Sample Laborer B', 'job-1', '900 Union St', 'Union Tower TI', spot(178, 47.61, -122.33), null, spot(8, 47.61, -122.33), null)
  ];
  const drivers = {
    d1: { routes: [
      route('r1', 'Harbor Remodel', '20 yd roll off', 'Truck 7', '07:00', 'completed', [['dropoff', '412 Alder St', 160], ['stop', 'Transfer station', 125]]),
      route('r2', 'Pine Ave Demo', '30 yd roll off', 'Truck 7', '09:00', 'in_progress', [['pickup', 'A2Z yard', 100], ['swap', '88 Pine Ave'], ['stop', 'Transfer station']], false),
      route('r3', 'Lakeview School', '40 yd roll off', 'Truck 7', '13:00', 'scheduled', [['dropoff', '3100 Lakeview Blvd']], false)],
      worksheet: { savedAt: at(20), sentAt: null, rows: [{ action: 'drop_off', address: '412 Alder St', customer: 'Harbor Remodel', containerType: '20 yd', tons: '3.2', checkNumber: '', completed: true, unscheduled: false, receipts: 1 },
        { action: 'pick_up', address: '55 Extra Way', customer: 'Walk up', containerType: '10 yd', tons: '', checkNumber: '', completed: true, unscheduled: true, receipts: 0 }] } },
    d2: { routes: [route('r4', 'Dock Warehouse', '40 yd roll off', 'Truck 3', '07:30', 'in_progress', [['pickup', 'A2Z yard'], ['dropoff', '1500 Dock Rd']])], worksheet: null },
    d3: { routes: [route('r5', 'Cedar Clinic', '20 yd roll off', 'Truck 5', '07:00', 'completed', [['swap', '27 Cedar Ct', 90], ['stop', 'Transfer station', 45]])],
      worksheet: { savedAt: at(28), sentAt: at(27), rows: [{ action: 'swap', address: '27 Cedar Ct', customer: 'Cedar Clinic', containerType: '20 yd', tons: '4.1', checkNumber: '', completed: true, unscheduled: false, receipts: 2 }] } }
  };
  const pin = (lat, lng) => ({ lat, lng });
  return { day, today: day, rules: {}, pingMinutes: 15, shifts, drivers, routesError: false, audit: [],
    pins: { 'driver-route:r1': pin(47.606, -122.332), 'driver-route:r2': pin(47.611, -122.34), 'driver-route:r4': pin(47.6, -122.3), 'driver-route:r5': pin(47.62, -122.32), 'job-1': pin(47.61, -122.33) } };
}

const jobs = [{ id: 'job-1', name: '900 Union St', clientName: 'Union Tower TI', contact: { name: 'Union Tower TI' }, sourceType: 'labor', customFields: [] }];
const crew = ['Sample Laborer A', 'Sample Laborer B', 'Sample Laborer C'].map((name, i) => ({ id: 'worker-' + i, contactId: 'worker-' + i, name, phone: '' }));
const sharedState = () => [{ jobId: 'job-1', version: 1, active: true, jobAddress: '900 Union St', crew, reportDate: today(), reportTime: '07:00', reportEndDate: today(), reportEndTime: '15:30' }];
const drawing = (w, h, bg, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="${bg}"/>${body}</svg>`;
const odometer = drawing(320, 200, '#222', '<text x="160" y="112" fill="#fff" font-family="monospace" font-size="38" text-anchor="middle">SAMPLE</text>');
const signature = drawing(240, 80, '#fff', '<path d="M15 55 C45 5 55 75 85 35 S130 65 150 35 S200 60 225 30" fill="none" stroke="#222" stroke-width="3"/>');

const answers = {
  '/api/session': () => ({ signedIn: true, user: { id: 'sandbox', name: 'Sandbox Dispatcher' }, isAdmin: true, isSenior: false, isViewer: false, via: 'pin' }),
  '/api/dashboard-data': () => ({ jobs, sharedState: sharedState() }),
  '/api/shared-state': () => ({ sharedState: sharedState(), pendingSync: [] }),
  '/api/roster': () => [],
  '/api/logistics-data': () => ({ moves: [] }),
  '/api/manual-workers': () => ({ workers: [], hidden: [] }),
  '/api/workflow-effect': () => ({ issues: [] }),
  '/api/truck-mileage': () => ({ photos: sampleDay().shifts.filter(s => s.mileagePhoto).map(s => ({ id: s.id, driverName: s.workerName, at: s.mileagePhoto.at, clockedIn: true, clientName: s.clientName, jobAddress: s.jobAddress })), next: null })
};

// Opens the Time Clock once the board has signed in. Sandbox only.
const opener = `<script>(()=>{const t=setInterval(()=>{if(!document.getElementById('whoamiText')?.textContent.includes('Sandbox'))return;clearInterval(t);document.getElementById('laborViewTab').click();document.getElementById('timeClockViewBtn').click();},150);})();</script>`;

createServer(async (req, res) => {
  const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { const html = await readFile(page, 'utf8'), end = html.lastIndexOf('</body>'); return send(200, html.slice(0, end) + opener + html.slice(end), 'text/html; charset=utf-8'); }
    if (!url.pathname.startsWith('/api/')) return send(404, 'Not in the sandbox', 'text/plain');
    if (req.method !== 'GET') return send(409, { error: 'Sandbox: nothing is saved here.' });
    if (url.pathname === '/api/time-clock') {
      if (url.searchParams.has('signature')) return send(200, signature, 'image/svg+xml');
      if (url.searchParams.has('worker')) return send(200, { at: new Date().toISOString(), workerState: { open: null, recent: [] } });
      const day = url.searchParams.get('day') || today(), sample = sampleDay();
      return send(200, day === sample.day ? sample : { ...sample, day, shifts: [], drivers: {} });
    }
    if (url.pathname === '/api/truck-mileage' && url.searchParams.has('photo')) return send(200, odometer, 'image/svg+xml');
    return send(200, answers[url.pathname]?.() ?? {});
  } catch (error) { console.error(error); send(500, { error: error.message }); }
}).listen(PORT, '127.0.0.1', () => console.log(`Time Clock board sandbox: http://localhost:${PORT}/`));
