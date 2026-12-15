/**
 * Merges results/worker-N/events.jsonl from all VMs into one report.
 * Usage: node scripts/load-simulive/summarize.js [resultsDir]
 */
const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || path.join(__dirname, 'results');
const events = [];
for (const w of fs.readdirSync(dir).filter(d => d.startsWith('worker-'))) {
  const file = path.join(dir, w, 'events.jsonl');
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (line.trim()) events.push(JSON.parse(line));
}
events.sort((a, b) => a.t.localeCompare(b.t));

const count = e => new Set(events.filter(x => x.event === e).map(x => x.attendee)).size;
const total = e => events.filter(x => x.event === e).length;
console.log('Attendees joined      :', count('joined'));
console.log('Attendees dropped     :', count('dropped'), `(${total('dropped')} drops)`);
console.log('Rejoined after drop   :', count('rejoined'));
console.log('Failed (no join/rejoin):', count('error') + count('gave_up'));
console.log('Landed in OLD room    :', count('wrong_room'));
console.log('Finished full session :', count('finished'));
console.log('Chats / replies / reactions / deletes:', total('chat_sent'), '/', total('chat_replied'), '/', total('chat_reacted'), '/', total('chat_deleted'));
console.log('Questions asked / deleted:', total('question_asked'), '/', total('question_deleted'));
console.log('Failed actions        :', total('action_failed'));
console.log('Polls seen / voted    :', total('poll_seen'), '/', total('poll_voted'));
console.log('Offers seen / clicked ok / bad URL:', total('offer_seen'), '/', total('offer_clicked'), '/', total('offer_wrong_url'));
console.log('Page crashes / browser disconnects:', total('page_crash'), '/', total('browser_disconnected'));

// Drops per minute: a spike at one minute points at the server, a spread at the client.
const perMin = {};
for (const e of events.filter(x => x.event === 'dropped')) {
  const m = e.t.slice(0, 16);
  perMin[m] = (perMin[m] || 0) + 1;
}
if (Object.keys(perMin).length) {
  console.log('\nDrops per minute (UTC):');
  for (const [m, c] of Object.entries(perMin)) console.log(` ${m}  ${'#'.repeat(c)} ${c}`);
}
const errors = {};
for (const e of events.filter(x => x.event === 'error' || x.event === 'action_failed')) { const k = (e.step ? e.step + ': ' : '') + e.reason; errors[k] = (errors[k] || 0) + 1; }
if (Object.keys(errors).length) {
  console.log('\nErrors:');
  for (const [r, c] of Object.entries(errors).sort((a, b) => b[1] - a[1])) console.log(` ${c} x ${r}`);
}

// ------------------------------------------------------------ repeated poll/offer notifications
// One poll + one offer published once should give ~1 publish sign per attendee (+1 per rejoin).
const REPEAT = ['dup_notification', 'toggle_flap', 'poll_reappeared', 'offer_reappeared'];
console.log('\nRepeated poll/offer notifications:');
console.log(' Video time jumps        :', total('video_jump'), `(${count('video_jump')} attendees)`);
console.log(' Toasts / socket signs   :', total('notif_toast'), '/', total('notif_ws'));
for (const e of REPEAT) console.log(` ${e.padEnd(24)}:`, total(e), `(${count(e)} attendees)`);
const hit = events.filter(x => REPEAT.includes(x.event));
if (hit.length) {
  console.log(' First seen (UTC)        :', hit[0].t);
  const per = {};
  for (const e of hit) per[e.attendee] = (per[e.attendee] || 0) + 1;
  const worst = Object.entries(per).sort((a, b) => b[1] - a[1]).slice(0, 5);
  console.log(' Worst attendees         :', worst.map(([a, c]) => `#${a} x${c}`).join(', '));
  // Is it tied to reconnects or late joins? Compare affected vs. unaffected attendees.
  const affected = new Set(Object.keys(per).map(Number));
  const joined = events.filter(x => x.event === 'joined');
  const reconnected = new Set(events.filter(x => ['ws_close', 'dropped', 'rejoined'].includes(x.event)).map(x => x.attendee));
  const pct = (set, pred) => { const s = [...set]; return s.length ? Math.round(100 * s.filter(pred).length / s.length) + '%' : '-'; };
  const unaffected = new Set(joined.map(x => x.attendee).filter(a => !affected.has(a)));
  console.log(' Had a reconnect/drop    : affected', pct(affected, a => reconnected.has(a)), '| unaffected', pct(unaffected, a => reconnected.has(a)));
  const joinAt = Object.fromEntries(joined.map(x => [x.attendee, x.t]));
  const median = arr => { const s = arr.filter(Boolean).sort(); return s[Math.floor(s.length / 2)] || '-'; };
  console.log(' Median join time        : affected', median([...affected].map(a => joinAt[a])), '| unaffected', median([...unaffected].map(a => joinAt[a])));
  const keys = {};
  for (const e of hit) { const k = `${e.event} ${e.kind || ''} ${e.key || e.text || ''}`.slice(0, 90); keys[k] = (keys[k] || 0) + 1; }
  console.log(' By item:');
  for (const [k, c] of Object.entries(keys).sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${c} x ${k}`);
}
const samples = [...new Set(events.filter(x => x.event === 'ws_frame_sample').map(x => x.text.slice(0, 140)))].slice(0, 10);
if (samples.length) { console.log('\nSample poll/offer socket frames (to read real event names):'); for (const s of samples) console.log(' ', s); }
