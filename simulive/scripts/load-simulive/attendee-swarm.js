/**
 * Simulive attendee swarm: realistic attendees for a Simulive webinar (new room).
 * One process = one WORKER (VM / ECS task) running its slice of the attendees.
 *
 * Behaviour (per attendee, decided once at start from a "persona"):
 *   - Arrive staggered, watch quietly. ~50% of attendees are passive viewers only.
 *   - Nobody touches a poll/offer before it is released. Active attendees glance at
 *     the Polls / Offers tabs every 20-60 s like a person; when a NEW poll/offer is
 *     there, voters vote after 5-60 s and buyers click the offer after 10-90 s.
 *   - Offer: open, check the redirect URL, look at it a few seconds, close, keep watching.
 *   - Chat comes in waves: some say hello early, chatters post every 3-8 min,
 *     some reply to / react on other attendees' messages, a few delete their own.
 *   - Askers post 1-2 questions minutes apart; a few delete one.
 *   - Every join, drop (incl. duplicate-tab), rejoin and action is logged to events.jsonl.
 *
 * Local smoke:  REG_URL=... TOTAL=2 WORKERS=1 WORKER_ID=1 FORCE_PERSONA=all HEADLESS=false node scripts/load-simulive/attendee-swarm.js
 * Also accepts the Chaos-engine ECS variables: CONTAINER_ID, BOT_COUNT, BASE_URL.
 */
const { chromium } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { SimuliveLoadAttendee } = require('../../Pages/SimuliveLoadAttendee');

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const CFG = {
  regUrl: env('REG_URL', env('BASE_URL')),
  workerId: Number(env('WORKER_ID', env('CONTAINER_ID', 1))),
  workers: Number(env('WORKERS', 5)),
  total: Number(env('TOTAL', 150)),
  botCount: env('BOT_COUNT') ? Number(env('BOT_COUNT')) : null, // ECS style: bots per task
  activeRatio: Number(env('ACTIVE_RATIO', 0.5)),
  emailPrefix: env('EMAIL_PREFIX', 'dasthagiri+sim'),
  emailDomain: env('EMAIL_DOMAIN', 'easywebinar.com'),
  runTag: env('RUN_TAG', new Date().toISOString().slice(5, 10).replace('-', '')),
  offerUrl: env('OFFER_URL', ''),
  rampMs: Number(env('RAMP_MS', 4000)),
  durationMin: Number(env('DURATION_MIN', 60)),
  entryTimeoutMin: Number(env('ENTRY_TIMEOUT_MIN', 30)),
  contextsPerBrowser: Number(env('CONTEXTS_PER_BROWSER', 10)),
  headless: env('HEADLESS', 'true') !== 'false',
  forcePersona: env('FORCE_PERSONA', ''),
  fast: env('FAST', '') === '1', // smoke only: shrinks every human delay ~10x
  repeatLimit: Number(env('REPEAT_LIMIT', 2)), // publish/deactivate signs per poll/offer before it counts as a repeat (1 + one rejoin)
  rawFrames: Number(env('RAW_FRAMES', 15)),    // first N poll/offer socket frames per attendee logged raw, to learn the event names
  stallMs: Number(env('STALL_MS', 60000)), // video not moving this long -> reload to check for the end page
  outDir: env('OUT_DIR', path.join(__dirname, 'results')),
};
if (!CFG.regUrl) { console.error('REG_URL (or BASE_URL) is required'); process.exit(1); }

// ------------------------------------------------------------ content
const HELLOS = ['Hi everyone!', 'Hello from {city} 👋', 'Good to be here', 'Hey all, just joined', 'Hi! Excited for this', 'Greetings from {city}'];
const CHAT = ['Great point', 'This is really useful', 'Makes sense', 'Taking notes 📝', 'Interesting!', 'Love this idea',
  'Can you share the slides later?', 'Audio and video are clear here', 'So true', 'Never thought about it that way'];
const AFTER_POLL = ['Voted!', 'Interesting poll', 'Curious to see the results', 'Done ✅'];
const REPLIES = ['Agreed!', 'Same here', '+1', 'Good question', 'Exactly what I was thinking', 'Same thought 👍'];
const QUESTIONS = ['Is there a replay available?', 'How long does setup usually take?', 'Does this work for small teams?',
  'Can I integrate this with my CRM?', 'What is the pricing after the trial?', 'Can I use my existing recording?'];
const NAMES = ['Alex', 'Sam', 'Priya', 'Ravi', 'Maria', 'John', 'Aisha', 'Chen', 'Lena', 'Omar'];
const CITIES = ['Hyderabad', 'Austin', 'London', 'Toronto', 'Sydney', 'Berlin', 'Dubai', 'Singapore', 'Pune', 'Chicago'];
const TAG = ' [LT]'; // keeps load-test content easy to find and clean up

// ------------------------------------------------------------ helpers
const SPEED = CFG.fast ? 0.1 : 1;
const rnd = (min, max) => (min + Math.random() * (max - min));
const delay = (min, max) => rnd(min, max) * SPEED; // human delays, shrunk in FAST mode
const pick = a => a[Math.floor(Math.random() * a.length)];
const chance = p => Math.random() < p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fill = s => s.replace('{city}', pick(CITIES));
const now = () => Date.now();
const short = e => String((e && e.message) || e).split('\n')[0].slice(0, 160);

// Deterministic per-attendee randomness so a rerun gives the same personas.
function seeded(n) { let s = (n * 2654435761) % 4294967296; return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296); }

/** Persona: what this attendee is willing to do. ACTIVE_RATIO (default 50%) are active. */
function personaOf(n) {
  if (CFG.forcePersona === 'all') return { active: true, hello: true, chatter: true, replier: true, reactor: true, deleter: true, voter: true, buyer: true, asker: true, qDeleter: true };
  const r = seeded(n);
  if (r() >= CFG.activeRatio) return { active: false };
  return {
    active: true,
    hello: r() < 0.6,
    chatter: r() < 0.4,
    replier: r() < 0.3,
    reactor: r() < 0.5,
    deleter: r() < 0.1,
    voter: r() < 0.7,
    buyer: r() < 0.25,
    asker: r() < 0.3,
    qDeleter: r() < 0.1,
  };
}

// Slice of global attendee numbers for this worker.
const per = CFG.botCount || Math.ceil(CFG.total / CFG.workers);
const first = (CFG.workerId - 1) * per + 1;
const last = CFG.botCount ? first + per - 1 : Math.min(CFG.workerId * per, CFG.total);
const ids = Array.from({ length: Math.max(last - first + 1, 0) }, (_, i) => first + i);

// ------------------------------------------------------------ logging
const outDir = path.join(CFG.outDir, `worker-${CFG.workerId}`);
fs.mkdirSync(path.join(outDir, 'shots'), { recursive: true });
const logStream = fs.createWriteStream(path.join(outDir, 'events.jsonl'), { flags: 'a' });
const QUIET = new Set(['ws_close', 'registering', 'notif_ws', 'notif_toast', 'ws_frame_sample', 'video_jump']);
function log(n, event, data = {}) {
  logStream.write(JSON.stringify({ t: new Date().toISOString(), worker: CFG.workerId, attendee: n, event, ...data }) + '\n');
  if (!QUIET.has(event)) console.log(`[w${CFG.workerId}] #${n} ${event} ${data.reason || data.landedUrl || data.text || data.to || ''}`);
}

// ------------------------------------------------------------ attendee
async function runAttendee(browser, n) {
  const persona = personaOf(n);
  const pad = String(n).padStart(3, '0');
  const email = `${CFG.emailPrefix}${CFG.runTag}${pad}@${CFG.emailDomain}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  const a = new SimuliveLoadAttendee(page);
  const shot = name => page.screenshot({ path: path.join(outDir, 'shots', `${name}-${pad}-${now()}.png`) }).catch(() => null);

  page.on('crash', () => log(n, 'page_crash'));
  page.on('websocket', ws => ws.on('close', () => log(n, 'ws_close', { url: ws.url().slice(0, 100) })));

  // ---- repeat-notification check: count every publish/deactivate sign per poll/offer.
  // Expected with one poll + one offer: ~1 publish each per attendee (+1 after a rejoin).
  // More than REPEAT_LIMIT, or a publish after a deactivate, is logged as a bug sign.
  const notif = new Map(); // `${source}|${key}` -> { publish, deactivate, last }
  let rawFramesLogged = 0;
  let repeatShots = 0;
  await a.watchPollOfferNotifications(ev => {
    if (ev.source === 'ws' && rawFramesLogged < CFG.rawFrames) { rawFramesLogged++; log(n, 'ws_frame_sample', { text: ev.text }); }
    if (ev.source === 'video') { log(n, 'video_jump', { text: ev.text }); return; }
    if (ev.kind === 'other') return;
    const id = `${ev.source}|${ev.key}`;
    const s = notif.get(id) || { publish: 0, deactivate: 0, last: null };
    const flap = s.last === 'deactivate' && ev.kind === 'publish';
    s[ev.kind]++; s.last = ev.kind; notif.set(id, s);
    log(n, ev.source === 'ws' ? 'notif_ws' : 'notif_toast', { kind: ev.kind, key: ev.key, count: s[ev.kind], text: ev.text.slice(0, 120) });
    if (s[ev.kind] > CFG.repeatLimit || flap) {
      log(n, flap ? 'toggle_flap' : 'dup_notification', { source: ev.source, kind: ev.kind, key: ev.key, publish: s.publish, deactivate: s.deactivate, text: ev.text.slice(0, 200) });
      if (repeatShots++ < 3) shot(`repeat-${ev.source}`);
    }
  });

  const deadline = now() + CFG.durationMin * 60000;
  const myChats = [];
  const myQuestions = [];
  const seenPolls = new Set();
  const seenOffers = new Set();
  const pollsGone = new Set();
  let offerWasGone = false;
  // When each behaviour fires next (absolute ms). Infinity = never.
  const t = {
    hello: persona.hello ? now() + delay(20e3, 150e3) : Infinity,
    chat: persona.chatter ? now() + delay(180e3, 480e3) : Infinity,
    social: persona.replier || persona.reactor ? now() + delay(120e3, 360e3) : Infinity,
    peek: persona.voter || persona.buyer ? now() + rnd(20e3, 60e3) : Infinity,
    ask: persona.asker ? now() + delay(240e3, 900e3) : Infinity,
    deleteChat: Infinity,
    deleteQ: Infinity,
  };
  let questionsLeft = persona.asker ? (chance(0.4) ? 2 : 1) : 0;
  let pendingPoll = null;  // { at, text }
  let pendingOffer = null;
  let roomUrl;
  let lastVideo = null;
  let videoMovedAt = now();

  try {
    log(n, 'registering', { persona, email });
    await a.register(CFG.regUrl, `Sim ${pick(NAMES)} ${pad}`, email);
    log(n, 'registered', { url: page.url().split('?')[0] });
    await a.enterRoom(CFG.entryTimeoutMin * 60000);
    roomUrl = page.url();
    if (!(await a.isNewRoom())) { log(n, 'wrong_room', { reason: 'not the new room', url: roomUrl }); await shot('wrong-room'); return; }
    log(n, 'joined', { url: roomUrl, persona: persona.active ? 'active' : 'passive' });

    while (now() < deadline) {
      await sleep(rnd(2500, 4000));

      // ---- session end while in the room: on 15 Dec (2 runs, watched 10 min) the room did NOT redirect attendees who
      // were already in it when the video finished; only a reload landed on /room/thanks.
      // So when the video has not moved for STALL_MS, reload once like a person would.
      const v = await a.videoTime();
      if (v !== null && (lastVideo === null || Math.abs(v - lastVideo) > 0.5)) { lastVideo = v; videoMovedAt = now(); }
      if (now() - videoMovedAt > CFG.stallMs) {
        log(n, 'video_stalled', { at: lastVideo });
        videoMovedAt = now();
        await page.goto(roomUrl, { waitUntil: 'domcontentloaded' }).catch(() => null);
        await page.waitForURL(/\/room\/thanks/, { timeout: 15000 }).catch(() => null);
        if ((await a.presence()) === 'ended') { log(n, 'session_ended', { url: page.url().split('?')[0], via: 'reload' }); break; }
      }

      // ---- presence: still in the room?
      const where = await a.presence();
      if (where === 'ended') { log(n, 'session_ended', { url: page.isClosed() ? 'closed' : page.url().split('?')[0] }); break; }
      if (where !== 'in') {
        log(n, 'dropped', { reason: where, url: page.isClosed() ? 'closed' : page.url() });
        await shot(`drop-${where}`);
        if (page.isClosed()) break;
        await page.goto(roomUrl, { waitUntil: 'domcontentloaded' }).catch(() => null);
        if (await a.useHereButton.isVisible({ timeout: 8000 }).catch(() => false)) await a.useHereButton.click().catch(() => null);
        if (await a.player.waitFor({ state: 'attached', timeout: 60000 }).then(() => true, () => false)) { log(n, 'rejoined'); continue; }
        if ((await a.presence()) === 'ended') { log(n, 'session_ended', { url: page.url().split('?')[0], via: 'rejoin' }); break; }
        log(n, 'gave_up', { reason: 'could not rejoin' });
        break;
      }
      if (!persona.active) continue;

      // Each behaviour fails on its own: one broken step never blocks the others,
      // and a failed poll/offer is retried at most once (no spamming).
      const step = async (name, fn) => {
        try { await fn(); } catch (e) {
          log(n, 'action_failed', { step: name, reason: short(e) });
          await shot(`fail-${name}`);
          await a.openTab('Chat').catch(() => null);
          return false;
        }
        return true;
      };

      // ---- polls / offers: glance at the tabs, act only on something released and new
      if (now() > t.peek) {
        t.peek = now() + rnd(20e3, 60e3);
        if (persona.voter && !pendingPoll) await step('peek_poll', async () => {
          const active = await a.activePolls();
          for (const q of seenPolls) {
            const here = active.includes(q);
            if (here && pollsGone.has(q)) { log(n, 'poll_reappeared', { text: q.slice(0, 60) }); pollsGone.delete(q); }
            else if (!here) pollsGone.add(q);
          }
          const poll = active.find(q => !seenPolls.has(q));
          if (poll) { seenPolls.add(poll); log(n, 'poll_seen', { text: poll.slice(0, 60) }); pendingPoll = { at: now() + delay(5e3, 60e3), text: poll, tries: 0 }; }
        });
        if (persona.buyer && !pendingOffer) await step('peek_offer', async () => {
          const offer = await a.peekOffer();
          // Tab-state flap: offer was there, then gone, now back (only one publish expected).
          if (offer) {
            if (offerWasGone && seenOffers.has(offer)) log(n, 'offer_reappeared', { text: offer.slice(0, 60) });
            offerWasGone = false;
          } else if (seenOffers.size) offerWasGone = true;
          if (!offer && chance(0.3)) log(n, 'offer_absent', { panel: a.lastOfferPanel });
          if (offer && !seenOffers.has(offer)) { seenOffers.add(offer); log(n, 'offer_seen', { text: offer.slice(0, 60) }); pendingOffer = { at: now() + delay(10e3, 90e3), text: offer, tries: 0 }; }
        });
        await step('back_to_chat', () => a.openTab('Chat'));
      }
      if (pendingPoll && now() > pendingPoll.at) {
        const p = pendingPoll;
        const ok = await step('vote_poll', async () => {
          const voted = await a.votePoll(p.text);
          log(n, voted ? 'poll_voted' : 'poll_gone', { text: p.text.slice(0, 60) });
          await a.openTab('Chat');
          if (voted && persona.chatter && chance(0.3)) t.chat = Math.min(t.chat, now() + delay(5e3, 30e3));
        });
        if (ok || ++p.tries >= 2) { pendingPoll = null; t.peek = Math.min(t.peek, now() + rnd(5e3, 15e3)); } // another poll may be waiting
        else p.at = now() + rnd(10e3, 20e3);
      }
      if (pendingOffer && now() > pendingOffer.at) {
        const o = pendingOffer;
        const ok = await step('click_offer', async () => {
          await a.openTab('Offers');
          if (await a.offerButton.isVisible().catch(() => false)) {
            const r = await a.clickOffer(CFG.offerUrl, roomUrl);
            log(n, r.ok ? 'offer_clicked' : 'offer_wrong_url', r);
          } else log(n, 'offer_gone', { text: o.text.slice(0, 60) });
          await a.openTab('Chat');
        });
        if (ok || ++o.tries >= 2) pendingOffer = null; else o.at = now() + rnd(10e3, 20e3);
      }

      // ---- chat
      if (now() > t.hello) {
        t.hello = Infinity;
        await step('hello', async () => { const text = fill(pick(HELLOS)) + TAG; await a.sendChat(text); myChats.push(text); log(n, 'chat_sent', { text, kind: 'hello' }); });
      }
      if (now() > t.chat) {
        t.chat = now() + delay(180e3, 480e3);
        await step('chat', async () => {
          const text = (seenPolls.size && chance(0.2) ? pick(AFTER_POLL) : pick(CHAT)) + TAG;
          await a.sendChat(text); myChats.push(text); log(n, 'chat_sent', { text });
          if (persona.deleter && t.deleteChat === Infinity) t.deleteChat = now() + delay(10e3, 60e3);
        });
      }
      if (now() > t.social) {
        t.social = now() + delay(150e3, 420e3);
        if (persona.replier && (!persona.reactor || chance(0.5))) {
          await step('reply', async () => { const text = pick(REPLIES) + TAG; const to = await a.replyToOther(text); if (to) { myChats.push(text); log(n, 'chat_replied', { text, to }); } });
        } else if (persona.reactor) {
          await step('react', async () => { const to = await a.reactToOther(); if (to) log(n, 'chat_reacted', { to }); });
        }
      }
      if (now() > t.deleteChat && myChats.length) {
        t.deleteChat = Infinity;
        await step('delete_chat', async () => { const text = myChats.pop(); log(n, (await a.deleteOwn(text)) ? 'chat_deleted' : 'chat_delete_failed', { text }); });
      }

      // ---- Q&A
      if (questionsLeft > 0 && now() > t.ask) {
        questionsLeft--;
        t.ask = now() + delay(300e3, 900e3);
        await step('ask', async () => {
          const text = pick(QUESTIONS) + TAG;
          await a.askQuestion(text); myQuestions.push(text); log(n, 'question_asked', { text });
          if (persona.qDeleter && t.deleteQ === Infinity) t.deleteQ = now() + delay(30e3, 120e3);
          await a.openTab('Chat');
        });
      }
      if (now() > t.deleteQ && myQuestions.length) {
        t.deleteQ = Infinity;
        await step('delete_question', async () => { const text = myQuestions.pop(); await a.deleteQuestion(text); log(n, 'question_deleted', { text }); await a.openTab('Chat'); });
      }
    }
    log(n, 'finished');
  } catch (e) {
    log(n, 'error', { reason: short(e), url: page.isClosed() ? 'closed' : page.url() });
    await shot('error');
  } finally {
    await context.close().catch(() => null);
  }
}

// ------------------------------------------------------------ main
(async () => {
  console.log(`Worker ${CFG.workerId}: attendees ${first}-${last} (${ids.length}) -> ${CFG.regUrl}`);
  const launchArgs = ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-dev-shm-usage',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox'];
  const browsers = [];
  const runs = [];
  for (let i = 0; i < ids.length; i++) {
    const b = Math.floor(i / CFG.contextsPerBrowser);
    if (!browsers[b]) {
      browsers[b] = await chromium.launch({ headless: CFG.headless, args: launchArgs });
      browsers[b].on('disconnected', () => log(0, 'browser_disconnected', { browser: b }));
    }
    runs.push(runAttendee(browsers[b], ids[i]));
    await sleep(CFG.rampMs * rnd(0.5, 1.5));
  }
  await Promise.allSettled(runs);
  await Promise.all(browsers.map(b => b.close().catch(() => null)));
  logStream.end();
  console.log(`Worker ${CFG.workerId} done. Results in ${outDir}`);
})();
