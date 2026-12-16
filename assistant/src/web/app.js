/* global document, window */
// Chat page for the booking assistant. No build step, no dependencies.
// Model output is always rendered with textContent, never as HTML.
'use strict';

const SESSION_KEY = 'booking-assistant-session';

const messages = document.getElementById('messages');
const form = document.getElementById('composer');
const input = document.getElementById('input');
const send = document.getElementById('send');
const status = document.getElementById('status');
const newChat = document.getElementById('new-chat');

let sessionId = sessionStorage.getItem(SESSION_KEY);
let busy = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function scrollToEnd() {
  messages.scrollTop = messages.scrollHeight;
}

function clearEmpty() {
  const empty = document.getElementById('empty');
  if (empty) empty.remove();
}

function formatMeta(res) {
  const seconds = (res.latencyMs / 1000).toFixed(1) + ' s';
  const cost = typeof res.costUsd === 'number' ? '$' + res.costUsd.toFixed(4) : 'cost n/a';
  return seconds + ' · ' + cost;
}

function formatExpiry(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    date,
  );
}

function addMessage(role, text, meta) {
  clearEmpty();
  const wrap = el('div', 'msg ' + role);
  const bubble = el('div', 'bubble', text);
  bubble.setAttribute('dir', 'auto');
  wrap.appendChild(bubble);
  if (meta) wrap.appendChild(el('div', 'meta', meta));
  messages.appendChild(wrap);
  scrollToEnd();
  return wrap;
}

function setBusy(value, note) {
  busy = value;
  send.disabled = value;
  input.disabled = value;
  for (const button of document.querySelectorAll('.card:not(.done) button')) {
    button.disabled = value;
  }
  status.textContent = note || '';
}

function retireCards() {
  for (const card of document.querySelectorAll('.card:not(.done)')) {
    card.classList.add('done');
    for (const button of card.querySelectorAll('button')) button.disabled = true;
  }
}

function addHoldCard(hold) {
  const card = el('section', 'card');
  card.setAttribute('aria-label', 'Room on hold, waiting for your confirmation');
  card.appendChild(el('h2', '', 'Room on hold'));
  const summary = el('p', 'summary', hold.summary);
  summary.setAttribute('dir', 'auto');
  card.appendChild(summary);

  const details = el('dl');
  const rows = [
    ['Reference', hold.bookingRef],
    ['Total', hold.total || 'shown at confirmation'],
    ['Held until', formatExpiry(hold.expiresAt)],
  ];
  for (const [label, value] of rows) {
    details.appendChild(el('dt', '', label));
    details.appendChild(el('dd', '', value));
  }
  card.appendChild(details);

  const actions = el('div', 'actions');
  const confirm = el('button', 'primary', 'Confirm booking');
  confirm.type = 'button';
  const decline = el('button', 'ghost', 'Not now');
  decline.type = 'button';
  confirm.addEventListener('click', () => {
    addMessage('user', 'Confirm booking ' + hold.bookingRef);
    void post('/chat/confirm', { sessionId, bookingRef: hold.bookingRef });
  });
  decline.addEventListener('click', () => {
    addMessage('user', 'Not now');
    void post('/chat/decline', { sessionId });
  });
  actions.append(confirm, decline);
  card.appendChild(actions);
  messages.appendChild(card);
  scrollToEnd();
}

async function post(path, body) {
  if (busy) return;
  retireCards();
  setBusy(true, 'The assistant is working…');
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !data) {
      const message =
        data && typeof data.error === 'string'
          ? data.error
          : 'Something went wrong. Please try again.';
      if (response.status === 404) resetSession();
      addMessage('assistant error', message);
      return;
    }
    sessionId = data.sessionId;
    sessionStorage.setItem(SESSION_KEY, sessionId);
    addMessage('assistant', data.reply, formatMeta(data));
    if (data.confirmedBookingRef) {
      clearEmpty();
      const done = el('div', 'confirmed', 'Booking confirmed: ' + data.confirmedBookingRef);
      done.setAttribute('role', 'status');
      messages.appendChild(done);
      scrollToEnd();
    }
    if (data.pendingHold) addHoldCard(data.pendingHold);
  } catch {
    addMessage(
      'assistant error',
      'Could not reach the assistant. Check your connection and try again.',
    );
  } finally {
    setBusy(false);
    input.focus();
  }
}

function resetSession() {
  sessionId = null;
  sessionStorage.removeItem(SESSION_KEY);
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || busy) return;
  addMessage('user', text);
  input.value = '';
  autosize();
  const body = sessionId ? { sessionId, message: text } : { message: text };
  void post('/chat', body);
});

input.addEventListener('input', autosize);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

newChat.addEventListener('click', () => {
  resetSession();
  window.location.reload();
});

input.focus();
