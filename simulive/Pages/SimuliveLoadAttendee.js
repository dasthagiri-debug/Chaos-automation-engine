/**
 * SimuliveLoadAttendee — one simulated attendee in the NEW automated room
 * (https://<sub>.easywebinar.ai|ewebinar.live/room/ew?attendee=<key>).
 * Used by scripts/load-simulive/attendee-swarm.js.
 *
 * Selectors were read from the live prod room (12 Dec 2026). Chat-action
 * selectors (reaction bar, reply, delete) come from the Chaos-automation-engine
 * repo, where they are proven on the same React room.
 */
const ROOM_URL = /\/room\/ew/;
const DUPLICATE_URL = /\/room\/duplicate-tab/;

class SimuliveLoadAttendee {
  constructor(page) {
    this.page = page;

    // ---- registration page (prod EW pages: ewp_custom_field_N inputs with floating labels)
    const visibleText = page.locator('input[type="text"]:visible, input[type="email"]:visible');
    this.nameInput = page.getByRole('textbox', { name: /name/i }).or(page.getByPlaceholder(/name/i)).first();
    this.emailInput = page.getByRole('textbox', { name: /email/i }).or(page.getByPlaceholder(/email/i))
      .or(page.locator('input[type="email"]:visible')).first();
    this.nameFallback = visibleText.nth(0);
    this.emailFallback = visibleText.nth(1);
    // Prefer the form's own submit (AI-built pages also have a header "Save my seat" that only scrolls).
    const regName = /register|reserve|save my seat|sign ?up|submit|join/i;
    this.registerButton = page.locator('form').getByRole('button', { name: regName })
      .or(page.locator('form button[type="submit"]'))
      .or(page.getByRole('button', { name: regName })).last();

    // ---- room shell
    this.sidebar = page.locator('.right-layout').first();
    this.player = page.locator('.ew-video-container video, .ew-video-container iframe').first();
    this.useHereButton = page.getByRole('button', { name: /use here instead/i }).first();
    this.soundOverlay = page.getByText(/click for sound/i).first();

    // ---- chat
    this.chatInput = this.sidebar.locator('[contenteditable="true"].placeholder-div')
      .or(this.sidebar.locator('[contenteditable="true"][data-placeholder*="message" i]')).first();
    this.sendMessageButton = page.getByRole('button', { name: /^send message$/i }).first();
    this.messages = this.sidebar.locator('.chat-thread .chat-message');
    this.ownMessages = this.sidebar.locator('.chat-thread .chat-message.sent');
    this.otherMessages = this.sidebar.locator('.chat-thread .chat-message:not(.sent)');
    this.deleteConfirmButton = page.locator('button.warning-button').filter({ hasText: /^delete$/i })
      .or(page.getByRole('button', { name: /^delete$/i })).first();

    // ---- polls / offers (both render in .polls-content-area)
    this.panel = this.sidebar.locator('.polls-content-area').first();
    this.pollRadios = this.panel.locator('input[type="radio"], [role="radio"]');
    this.pollSubmit = this.panel.getByRole('button', { name: /^submit$/i }).first();
    // DOM (12 Dec): .polls-inner-container > .offers-info-main > .offer-preview > button.widget-action-registration
    this.offerButton = this.sidebar.locator('.offer-preview button.widget-action-registration:visible')
      .or(this.sidebar.locator('.offer-preview button:visible, .offer-preview a[href]:visible')).first();
    // DOM (12 Dec): hovering a message's .message-text renders ONE floating toolbar at
    // body > div.chat-action.chat-action-portal with .emoji-reaction-bar .emoji-btn,
    // a.reply-chat and (own messages only) a.delete-chat.
    this.chatToolbar = page.locator('body > .chat-action-portal:visible').last(); // a stale one can linger: use the newest

    // ---- Q&A
    this.askQuestionButton = page.getByRole('button', { name: /ask a question/i }).first();
    this.questionInput = page.getByPlaceholder(/type your question/i).first();
    this.submitQuestionButton = page.getByRole('button', { name: /submit question/i }).first();
    this.questionDeleteConfirm = page.locator('.delete-popup-area button').filter({ hasText: /^delete$/i })
      .or(page.getByRole('button', { name: /^delete$/i })).first();
  }

  tab(name) {
    return this.page.locator('a:visible').filter({ hasText: new RegExp(`^\\s*${name}\\b`, 'i') }).first();
  }

  /** Is the side panel currently open on this tab? (Clicking an open tab collapses the panel.) */
  async isTabOpen(name) {
    const header = this.page.locator('.sidebar-header:visible').first();
    const box = await header.boundingBox().catch(() => null);
    const vw = (this.page.viewportSize() || { width: 1280 }).width;
    // A collapsed panel keeps its header in the DOM but slides it off-screen.
    if (!box || box.width < 50 || box.x + box.width > vw - 40) return false;
    const text = await header.innerText({ timeout: 1000 }).catch(() => '');
    return new RegExp(`^\\s*${name === 'Question' ? 'Questions?' : name}\\b`, 'i').test(text);
  }


  async openTab(name) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.isTabOpen(name)) return;
      const tab = this.tab(name);
      await tab.click({ timeout: 5000 }).catch(() => tab.evaluate(el => el.click()));
      await this.page.waitForTimeout(800);
    }
    if (!(await this.isTabOpen(name))) throw new Error(`could not open the ${name} panel`);
  }

  // ------------------------------------------------------------ entry
  async register(regUrl, name, email) {
    await this.page.goto(regUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await this.registerButton.waitFor({ state: 'visible', timeout: 60000 });
    const byName = (await this.nameInput.count()) && (await this.emailInput.count());
    await (byName ? this.nameInput : this.nameFallback).fill(name, { timeout: 15000 });
    await (byName ? this.emailInput : this.emailFallback).fill(email, { timeout: 15000 });
    await this.page.waitForTimeout(1000);
    await this.registerButton.click();
    await this.page.waitForURL(u => !/event-registration/.test(u.pathname), { timeout: 60000 });
  }

  /** The thank-you page redirects into the room by itself at session start. */
  async enterRoom(timeoutMs) {
    await this.page.waitForURL(u => !/thank-you|event-registration|webinar-countdown/.test(u.pathname), { timeout: timeoutMs });
    await this.page.waitForLoadState('domcontentloaded');
    await this.player.waitFor({ state: 'attached', timeout: 120000 });
    await this.page.waitForTimeout(6000); // realtime channels settle (AGENTS.md §4)
    if (await this.soundOverlay.isVisible().catch(() => false)) await this.soundOverlay.click().catch(() => null);
  }

  /** 'in' | 'duplicate-tab' | 'old-room' | 'gone' */
  /** Current video time in seconds, or null when there is no <video>. */
  async videoTime() {
    // The player's <video> lives inside an iframe (15 Dec: none in the main document), so check every frame.
    for (const fr of this.page.frames()) {
      const t = await fr.evaluate(() => { const v = document.querySelector('video'); return v ? v.currentTime : null; }).catch(() => null);
      if (t !== null) return t;
    }
    return null;
  }

  async presence() {
    if (this.page.isClosed()) return 'gone';
    const url = this.page.url();
    // Session end: the room sends the attendee back to the registration thank-you /
    // countdown page, e.g. https://<sub>.easywebinar.live/thank-you-1443?key=...&email=...
    // (confirmed by user 15 Dec). /room/thanks kept for older rooms.
    if (/\/thank-you-\d+|\/room\/thanks/i.test(url)) return 'ended';
    if (DUPLICATE_URL.test(url) || (await this.useHereButton.isVisible().catch(() => false))) return 'duplicate-tab';
    if (!ROOM_URL.test(url)) {
      await this.page.waitForTimeout(2000); // transient URL flicker guard
      if (this.page.isClosed()) return 'gone';
      if (!ROOM_URL.test(this.page.url())) return /event-\d+|event-chat/.test(this.page.url()) ? 'old-room' : 'gone';
    }
    // Thank-you screen shown inside the room route, or the video itself has ended.
    if (await this.page.getByText(/thank you for (attending|watching)|thanks for (attending|watching)/i).first().isVisible().catch(() => false)) return 'ended';
    if ((await this.player.count().catch(() => 0)) > 0) {
      return 'in';
    }
    // Session over (video finished): the room shows an end screen instead of the player.
    const ended = await this.page.getByText(/webinar (has )?ended|session (has )?ended|thank you for attending|replay/i).first().isVisible().catch(() => false);
    return ended ? 'ended' : 'gone';
  }

  async isNewRoom() {
    if (!ROOM_URL.test(this.page.url())) return false;
    return this.page.evaluate(() => !!document.querySelector('.ew-container-layout.attendee-layout')
      && !document.querySelector('.event-chat-page, .chn-wrapper')).catch(() => false);
  }

  // ------------------------------------------------------------ chat
  async sendChat(text) {
    await this.openTab('Chat');
    await this.chatInput.click({ timeout: 10000 });
    await this.page.keyboard.type(text, { delay: 40 });
    await this.sendMessageButton.click({ timeout: 10000 });
    // Verified: the message must appear in the thread as our own.
    await this.ownMessages.filter({ hasText: text }).last().waitFor({ state: 'visible', timeout: 15000 });
  }

  /** Hovers the message text (like a mouse user) and waits for the floating action toolbar. */
  async _hover(message) {
    const text = message.locator('.message-text').first();
    await text.scrollIntoViewIfNeeded().catch(() => null);
    await this.page.mouse.move(5, 5); // leave any previous message so the toolbar re-renders for this one
    await text.hover({ timeout: 5000 });
    await this.chatToolbar.waitFor({ state: 'visible', timeout: 5000 });
  }

  /** Reacts to a random recent message from someone else. Returns the reacted text or null. */
  async reactToOther(emoji) {
    await this.openTab('Chat');
    const msg = await this._pickRecent(this.otherMessages);
    if (!msg) return null;
    await this._hover(msg);
    const bar = this.chatToolbar.locator('.emoji-reaction-bar .emoji-btn');
    const btn = emoji ? bar.filter({ hasText: emoji }).first() : bar.nth(Math.floor(Math.random() * (await bar.count())));
    await btn.click({ timeout: 5000 });
    return (await msg.locator('.message-text').first().innerText()).slice(0, 60);
  }

  /** Replies to a random recent message from someone else. */
  async replyToOther(text) {
    await this.openTab('Chat');
    const msg = await this._pickRecent(this.otherMessages);
    if (!msg) return null;
    await this._hover(msg);
    await this.chatToolbar.locator('a.reply-chat').click({ timeout: 5000 });
    await this.page.waitForTimeout(600);
    await this.chatInput.click({ timeout: 5000 });
    await this.page.keyboard.type(text, { delay: 40 });
    await this.sendMessageButton.click();
    await this.ownMessages.filter({ hasText: text }).last().waitFor({ state: 'visible', timeout: 15000 });
    return (await msg.innerText()).slice(0, 60);
  }

  /** Deletes one of this attendee's own messages (by text). */
  async deleteOwn(text) {
    await this.openTab('Chat');
    const msg = this.ownMessages.filter({ hasText: text }).last();
    if (!(await msg.isVisible().catch(() => false))) return false;
    await this._hover(msg);
    await this.chatToolbar.locator('a.delete-chat').click({ timeout: 5000 });
    await this.deleteConfirmButton.click({ timeout: 5000 });
    await msg.waitFor({ state: 'detached', timeout: 15000 }).catch(() => null);
    return !(await this.ownMessages.filter({ hasText: text }).count());
  }

  async _pickRecent(list) {
    const n = await list.count();
    if (!n) return null;
    return list.nth(Math.max(0, n - 1 - Math.floor(Math.random() * Math.min(n, 5))));
  }

  // ------------------------------------------------------------ polls / offers
  /** Question headings of every active poll that still has options to pick. */
  async activePolls() {
    await this.openTab('Polls');
    await this.page.waitForTimeout(500);
    const out = [];
    const cards = this.pollCards();
    for (let i = 0; i < await cards.count(); i++) {
      const card = cards.nth(i);
      if (!(await card.locator('input[type="radio"], [role="radio"]').count())) continue;
      const first = (await card.innerText()).split('\n').map(s => s.trim()).find(Boolean);
      if (first) out.push(first);
    }
    return out;
  }

  /** One block per poll: the nearest ancestor of each Submit button that holds radio options. */
  pollCards() {
    return this.sidebar.getByRole('button', { name: /^submit$/i })
      .locator('xpath=ancestor::div[.//input[@type="radio"] or .//*[@role="radio"]][1]');
  }

  pollCard(question) {
    return this.pollCards().filter({ hasText: question }).first();
  }

  /** Picks a random option of one poll and submits it. */
  async votePoll(question) {
    await this.openTab('Polls');
    const card = this.pollCard(question);
    const radios = card.locator('input[type="radio"], [role="radio"]');
    const n = await radios.count();
    if (!n) return false;
    const choice = radios.nth(Math.floor(Math.random() * n));
    await choice.check({ timeout: 5000 }).catch(() => choice.click({ force: true }));
    const submit = card.getByRole('button', { name: /^submit$/i });
    await submit.click({ timeout: 10000 });
    await this.page.waitForTimeout(1500);
    return true;
  }

  /** Peeks the Offers tab. Returns the offer headline or null when no offer is active. */
  async peekOffer() {
    await this.openTab('Offers');
    await this.page.waitForTimeout(500);
    this.lastOfferPanel = (await this.sidebar.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    if (await this.sidebar.getByText(/no active offers/i).isVisible().catch(() => false)) return null;
    if (!(await this.offerButton.isVisible().catch(() => false))) return null;
    return (await this.offerButton.innerText().catch(() => 'offer')).replace(/^vpn_key\s*/, '').trim() || 'offer';
  }

  /**
   * Clicks the offer, waits for the offer page, checks its URL, closes it and
   * returns to watching. Handles new-tab and same-tab redirects.
   */
  async clickOffer(expectedUrl, roomUrl) {
    const popupP = this.page.context().waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await this.offerButton.click({ timeout: 10000 });
    const popup = await popupP;
    const matches = u => !expectedUrl || u.href.includes(expectedUrl);
    let landedUrl;
    if (popup) {
      await popup.waitForURL(matches, { timeout: 30000 }).catch(() => null);
      landedUrl = popup.url();
      await popup.waitForTimeout(3000 + Math.random() * 7000); // glance at the offer page
      await popup.close();
    } else {
      await this.page.waitForURL(matches, { timeout: 30000 }).catch(() => null);
      landedUrl = this.page.url();
      await this.page.goto(roomUrl, { waitUntil: 'domcontentloaded' });
      await this.player.waitFor({ state: 'attached', timeout: 60000 });
    }
    return { newTab: !!popup, landedUrl, ok: !expectedUrl || landedUrl.includes(expectedUrl) };
  }

  // ------------------------------------------------------------ Q&A
  async askQuestion(text) {
    await this.openTab('Question');
    await this.askQuestionButton.click({ timeout: 10000 });
    await this.questionInput.fill(text, { timeout: 10000 });
    await this.submitQuestionButton.click({ timeout: 10000 });
    await this.sidebar.getByText(text).first().waitFor({ state: 'visible', timeout: 15000 });
  }

  async deleteQuestion(text) {
    // DOM (12 Dec): each question is a card div.mb-4.p-4 with the text in <p>. Only the
    // asker's own card has a header button (div.items-start > button, always visible); it
    // opens .delete-popup-area with a single "Delete" button.
    await this.openTab('Question');
    const card = this.sidebar.locator('div.mb-4.p-4').filter({ has: this.page.locator('p', { hasText: text }) }).first();
    await card.locator('div.items-start > button').first().click({ timeout: 5000 });
    await this.page.locator('.delete-popup-area button').filter({ hasText: /^\s*delete\s*$/i }).first().click({ timeout: 5000 });
    await card.waitFor({ state: 'detached', timeout: 15000 });
    return true;
  }

  // ------------------------------------------------------------ poll/offer notification watch
  /**
   * Watches, without touching the page, every sign that a poll or offer was published or
   * deactivated: socket frames and toast/notification nodes that appear in the room.
   * onEvent({ source: 'ws'|'toast', kind, key, text }) is called once per sign.
   * kind is 'publish' | 'deactivate' | 'other'. key identifies the poll/offer (id if the
   * frame carries one, otherwise the text). Event names are not known yet, so matching
   * is by keyword; the raw snippet is passed on so the real names can be read from the log.
   */
  async watchPollOfferNotifications(onEvent) {
    const kindOf = s => (/deactiv|unpublish|inactiv|hide|remov|clos|end/i.test(s) ? 'deactivate'
      : /publish|activ|show|launch|start|new|live/i.test(s) ? 'publish' : 'other');
    const RELEVANT = /poll|offer|cta|widget/i;

    this.page.on('websocket', ws => ws.on('framereceived', f => {
      const raw = typeof f.payload === 'string' ? f.payload : '';
      if (!raw || !RELEVANT.test(raw)) return;
      let key = null;
      const id = raw.match(/"(?:poll_?id|offer_?id|cta_?id|widget_?id|id)"\s*:\s*"?([\w-]+)/i);
      if (id) key = id[1];
      const type = (raw.match(/"(?:type|event|action|status|name)"\s*:\s*"([^"]{1,60})"/i) || [])[1] || raw.slice(0, 80);
      onEvent({ source: 'ws', kind: kindOf(type), key: key || type, text: raw.slice(0, 300) });
    }));

    // Toasts: any node added to the page whose own text mentions a poll/offer and that looks
    // like a notification (role alert/status or a toast/notif/snack/alert class).
    await this.page.exposeBinding('__ewToast', (_src, text) => text.startsWith('__video_jump')
      ? onEvent({ source: 'video', kind: 'jump', key: 'video', text: text.slice(13) })
      : onEvent({ source: 'toast', kind: kindOf(text), key: text.slice(0, 80), text: text.slice(0, 200) })).catch(() => null);
    await this.page.addInitScript(() => {
      const isToast = el => el.nodeType === 1 && (/alert|status/.test(el.getAttribute('role') || '')
        || /toast|notif|snack|alert/i.test(String(el.className || '')));
      const start = () => new MutationObserver(muts => {
        for (const m of muts) for (const node of m.addedNodes) {
          if (!isToast(node)) continue;
          const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
          if (text && /poll|offer/i.test(text)) window.__ewToast(text);
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
      if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
      // Video time jumps: in the 15 Dec smoke the poll/offer toasts came with NO socket frame,
      // exactly on video time, so they are likely fired by the player clock. A backward jump
      // (re-sync, buffering, reload) across a trigger time could re-fire them.
      let lastT = null;
      document.addEventListener('timeupdate', e => {
        const v = e.target; if (!(v instanceof HTMLVideoElement)) return;
        const t = v.currentTime;
        if (lastT !== null && (t < lastT - 2 || t > lastT + 10)) window.__ewToast(`__video_jump ${lastT.toFixed(1)} -> ${t.toFixed(1)}`);
        lastT = t;
      }, true);
    });
  }
}

module.exports = { SimuliveLoadAttendee };
