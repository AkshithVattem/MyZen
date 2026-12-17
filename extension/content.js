const CONFIG_KEY = 'meet-health-config-loaded';

let meetConfig = {
  meetingId: null,
  email: null,
  backendUrl: null,
};

function log(payload) {
  try {
    chrome.runtime.sendMessage({ type: 'LOG', payload });
  } catch {}
}

function isMeetPage() {
  return location.hostname === 'meet.google.com';
}

function readLiveCaption() {
  const captionNode = document.querySelector('[data-self-name] div[jsname][data-is-muted] span');
  if (!captionNode) return null;
  const text = captionNode.innerText || captionNode.textContent || '';
  return text.trim() || null;
}

function getSpeakerName() {
  const nameNode = document.querySelector('[data-self-name]');
  if (!nameNode) return 'Unknown';
  return nameNode.getAttribute('data-self-name') || 'Unknown';
}

function estimateAttentionFromTitle() {
  const title = document.title.toLowerCase();
  if (title.includes('meet')) return 0.7;
  if (title.includes('tab muted')) return 0.3;
  return 0.5;
}

/** Posture/focus from AI analysis; fallback when no analysis yet. */
function estimatePostureScore() {
  const focused = document.hasFocus();
  return focused ? 1 : 0.6;
}

function openMeetChat() {
  const selectors = [
    '[data-tooltip="Chat"]',
    '[data-tooltip="Open chat"]',
    '[aria-label*="Chat" i]',
    '[aria-label*="Open chat" i]',
    'button[aria-label*="Chat" i]',
    '[data-tooltip*="chat" i]',
    '[aria-label*="message" i][role="button"]',
    'div[role="button"][data-id]',
    '[jsname="ogCtbd"]',
  ];
  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (btn && btn.offsetParent !== null) {
      btn.click();
      log({ chat: 'open clicked', selector: sel });
      return true;
    }
  }
  log({ chat: 'open failed', reason: 'no chat button found' });
  return false;
}

function sendMeetChatMessage(text) {
  const inputSelectors = [
    'textarea[aria-label*="message" i]',
    'textarea[aria-label*="Send" i]',
    'textarea[aria-label*="Everyone" i]',
    'div[contenteditable="true"][aria-label*="message" i]',
    'div[contenteditable="true"][aria-label*="Send" i]',
    'div[contenteditable="true"][aria-label*="Everyone" i]',
    '[contenteditable="true"][data-lexical-editor="true"]',
    'div[contenteditable="true"]',
    '[contenteditable="true"]',
    'div[role="textbox"]',
  ];
  let input = null;
  for (const sel of inputSelectors) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) {
      input = el;
      break;
    }
  }
  if (!input) {
    log({ chat: 'send failed', reason: 'chat input not found' });
    return false;
  }

  input.focus();
  input.click();

  if (input.tagName === 'TEXTAREA') {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    input.focus();
    try {
      document.execCommand('insertText', false, text);
    } catch (_) {
      input.innerText = text;
      input.textContent = text;
    }
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  const sendSelectors = [
    'button[aria-label*="Send" i]',
    '[aria-label*="Send" i][role="button"]',
    '[data-tooltip*="Send" i]',
    '[jsname="yg7Wqd"]',
  ];
  for (const sel of sendSelectors) {
    const send = document.querySelector(sel);
    if (send && send.offsetParent !== null && !send.disabled) {
      send.click();
      log({ chat: 'send clicked', selector: sel });
      return true;
    }
  }
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
  log({ chat: 'send fallback', used: 'Enter key' });
  return true;
}

function sendToMeetChat(text, done) {
  const opened = openMeetChat();
  if (!opened) {
    try {
      chrome.storage.local.set({ lastChatError: { message: 'Could not open chat panel', ts: Date.now() } });
    } catch (_) {}
    if (typeof done === 'function') done(false);
    return;
  }
  setTimeout(() => {
    const ok = sendMeetChatMessage(text);
    try {
      if (!ok) chrome.storage.local.set({ lastChatError: { message: 'Could not find chat input or send button. Try opening the chat panel first.', ts: Date.now() } });
      else chrome.storage.local.remove('lastChatError');
    } catch (_) {}
    if (typeof done === 'function') done(ok);
  }, 1500);
}

let lastCaption = '';
let lastTranscriptSummarySent = 0;
const TRANSCRIPT_SUMMARY_INTERVAL_MS = 2 * 60 * 1000;

let lastAIAnalysis = null;
let hasSentJoinMessage = false;
let lastWellnessMessageAt = 0;
const WELLNESS_MESSAGE_COOLDOWN_MS = 10 * 1000;
let wakeUpAlarmInterval = null;
const ALARM_REPEAT_MS = 2500;

function playWakeUpAlarmBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const t = ctx.currentTime;
    const playBlast = (freq, start, dur, vol) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(vol, t + start);
      gain.gain.exponentialRampToValueAtTime(0.001, t + start + dur);
      osc.start(t + start);
      osc.stop(t + start + dur);
    };
    playBlast(440, 0, 0.2, 0.9);
    playBlast(550, 0.25, 0.2, 0.9);
    playBlast(660, 0.5, 0.3, 0.9);
    playBlast(880, 0.85, 0.4, 1);
  } catch (_) {}
}

function startWakeUpAlarm() {
  if (wakeUpAlarmInterval) return;
  playWakeUpAlarmBeep();
  wakeUpAlarmInterval = setInterval(playWakeUpAlarmBeep, ALARM_REPEAT_MS);
}

function stopWakeUpAlarm() {
  if (wakeUpAlarmInterval) {
    clearInterval(wakeUpAlarmInterval);
    wakeUpAlarmInterval = null;
  }
}

function setupPostureOverlay() {
  let overlay = document.getElementById('myzen-posture-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'myzen-posture-overlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;pointer-events:none;z-index:99998;opacity:0;' +
      'box-shadow:inset 0 0 180px 90px rgba(255,60,60,0.45),inset 0 0 0 4px rgba(255,80,80,0.5);transition:opacity 0.4s ease;';
    document.body.appendChild(overlay);
  }
  return overlay;
}

function updatePostureOverlay(visible) {
  const overlay = document.getElementById('myzen-posture-overlay') || setupPostureOverlay();
  overlay.style.opacity = visible ? '1' : '0';
}

function setupAIStatusPanel() {
  if (document.getElementById('myzen-ai-panel')) return;
  const panel = document.createElement('div');
  panel.id = 'myzen-ai-panel';
  panel.style.cssText = 'position:fixed;bottom:80px;right:20px;z-index:99999;background:#1e293b;border:1px solid #334155;border-radius:8px;padding:8px;font-family:system-ui,sans-serif;font-size:12px;color:#e2e8f0;box-shadow:0 4px 12px rgba(0,0,0,0.3);max-width:260px;';
  const header = document.createElement('div');
  header.style.cssText = 'font-weight:600;margin-bottom:4px;';
  header.textContent = 'MyZen';
  const status = document.createElement('div');
  status.id = 'myzen-ai-status';
  status.style.cssText = 'font-size:11px;color:#94a3b8;line-height:1.4;';
  status.textContent = 'Posture: — | Emotion: —';
  panel.appendChild(header);
  panel.appendChild(status);
  document.body.appendChild(panel);
}

function updateAIStatus(text) {
  const el = document.getElementById('myzen-ai-status');
  if (el) el.textContent = text;
}

/** Request screenshot from background, returns base64 (data URL without prefix) or null. */
async function captureScreenshot() {
  try {
    const dataUrl = await chrome.runtime.sendMessage({ type: 'CAPTURE_SCREENSHOT' });
    if (!dataUrl || typeof dataUrl !== 'string') return null;
    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    return base64;
  } catch (e) {
    log({ error: 'Screenshot capture failed', e: String(e) });
    return null;
  }
}

async function sendScreenshotAndGetAnalysis() {
  if (!meetConfig.meetingId || !meetConfig.email || !meetConfig.backendUrl) return;
  if (!isMeetPage()) return;

  const base64 = await captureScreenshot();
  if (!base64) return;

  try {
    const res = await fetch(`${meetConfig.backendUrl}/api/meeting/analyze-frame`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meetingId: meetConfig.meetingId,
        participantEmail: meetConfig.email,
        screenshotBase64: base64,
        timestamp: Date.now(),
      }),
    });
    if (!res.ok) {
      let errText = await res.text();
      try {
        const errJson = JSON.parse(errText);
        if (errJson.detail) errText = errJson.detail;
        else if (errJson.error) errText = errJson.error;
      } catch (_) {}
      updateAIStatus('Backend error: ' + (errText || res.statusText));
      return;
    }
    const data = await res.json();
    lastAIAnalysis = data.analysis || null;
    if (lastAIAnalysis) {
      const short = `Posture: ${lastAIAnalysis.posture || '—'} | Emotion: ${lastAIAnalysis.emotion || '—'}`;
      updateAIStatus(short);
      const postureScore = lastAIAnalysis.postureScore;
      const focusScore = lastAIAnalysis.focusScore;
      const emotion = (lastAIAnalysis.emotion || '').toLowerCase();
      const showTint = postureScore != null && postureScore <= 0.5;
      updatePostureOverlay(showTint);
      const needsWakeUp =
        (postureScore ?? 1) < 0.4 &&
        (focusScore ?? 1) < 0.4 &&
        (emotion.includes('tired') || emotion.includes('distracted'));
      if (needsWakeUp) {
        startWakeUpAlarm();
      } else {
        stopWakeUpAlarm();
      }
      const lowEmotions = ['tired', 'distracted', 'bored', 'confused', 'sad', 'stressed', 'anxious', 'frustrated', 'angry'];
      const emotionLow = lowEmotions.some((e) => emotion.includes(e));
      const allBelow60 =
        (postureScore ?? 1) < 0.6 &&
        (focusScore ?? 1) < 0.6 &&
        emotionLow;
      if (allBelow60 && Date.now() - lastWellnessMessageAt >= WELLNESS_MESSAGE_COOLDOWN_MS) {
        lastWellnessMessageAt = Date.now();
        const msg = lastAIAnalysis.message || '[MyZen] Posture, focus, or energy could use a boost—try a quick stretch or look at the screen?';
        sendToMeetChat(msg);
      }
    }
  } catch (e) {
    log({ error: 'Failed to send screenshot', e: String(e) });
    updateAIStatus('Failed to send screenshot. Is backend running?');
  }
}

async function pollAndSend() {
  if (!meetConfig.meetingId || !meetConfig.email || !meetConfig.backendUrl) return;
  if (!isMeetPage()) return;

  const caption = readLiveCaption();
  if (caption && caption !== lastCaption) {
    lastCaption = caption;
    try {
      await fetch(`${meetConfig.backendUrl}/api/meeting/transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meetingId: meetConfig.meetingId,
          speaker: getSpeakerName(),
          text: caption,
          timestamp: Date.now(),
        }),
      });
    } catch (e) {
      log({ error: 'Failed to send transcript', e: String(e) });
    }
  }

  const focusScore = lastAIAnalysis?.focusScore ?? estimateAttentionFromTitle();
  const postureScore = lastAIAnalysis?.postureScore ?? estimatePostureScore();
  const payload = {
    meetingId: meetConfig.meetingId,
    participantEmail: meetConfig.email,
    timestamp: Date.now(),
    focusScore,
    postureScore,
  };
  if (lastAIAnalysis?.emotion) {
    payload.emotion = lastAIAnalysis.emotion;
    payload.emotionProbability = lastAIAnalysis.emotionConfidence ?? 0.8;
  }
  try {
    await fetch(`${meetConfig.backendUrl}/api/meeting/metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    try {
      chrome.storage.local.set({ lastActivity: Date.now(), lastActivityType: 'metrics' });
    } catch (_) {}
  } catch (e) {
    log({ error: 'Failed to send metrics', e: String(e) });
  }
}

async function pollAlerts() {
  if (!meetConfig.meetingId || !meetConfig.email || !meetConfig.backendUrl) return;
  if (!isMeetPage()) return;
  try {
    const url = `${meetConfig.backendUrl}/api/meeting/alerts?meetingId=${encodeURIComponent(meetConfig.meetingId)}&participantEmail=${encodeURIComponent(meetConfig.email)}`;
    const r = await fetch(url);
    const data = await r.json();
    const alerts = data.alerts || [];
    if (alerts.length === 0) return;
    for (const a of alerts) {
      sendToMeetChat(a.message);
      await new Promise((res) => setTimeout(res, 600));
    }
    try {
      chrome.storage.local.set({ lastActivity: Date.now(), lastActivityType: 'alerts' });
    } catch (_) {}
    const ids = alerts.map((a) => a.id);
    await fetch(`${meetConfig.backendUrl}/api/meeting/alerts/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertIds: ids }),
    });
  } catch (e) {
    log({ error: 'Failed to fetch alerts', e: String(e) });
  }
}

async function pollTranscriptSummary() {
  if (!meetConfig.meetingId || !meetConfig.email || !meetConfig.backendUrl) return;
  if (!isMeetPage()) return;
  const now = Date.now();
  if (now - lastTranscriptSummarySent < TRANSCRIPT_SUMMARY_INTERVAL_MS) return;
  lastTranscriptSummarySent = now;
  try {
    const url = `${meetConfig.backendUrl}/api/meeting/transcript-summary?meetingId=${encodeURIComponent(meetConfig.meetingId)}`;
    const r = await fetch(url);
    const data = await r.json();
    const summary = data.summary;
    if (summary) {
      sendToMeetChat(summary);
      try {
        chrome.storage.local.set({ lastActivity: Date.now(), lastActivityType: 'summary' });
      } catch (_) {}
    }
  } catch (e) {
    log({ error: 'Failed to fetch transcript summary', e: String(e) });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'MEET_CONFIG_UPDATED') {
    meetConfig.meetingId = message.meetingId;
    meetConfig.email = message.email;
    meetConfig.backendUrl = message.backendUrl;
    log({ msg: 'Config updated from popup', meetConfig });
    setupPostureOverlay();
    setupAIStatusPanel();
    if (!hasSentJoinMessage) {
      hasSentJoinMessage = true;
      sendToMeetChat('[MyZen] Hi! I’m here to help with posture, focus, and wellness. I’ll chime in if I notice you could use a nudge.');
    }
    sendResponse();
    return true;
  }
  if (message.type === 'SEND_TEST_CHAT') {
    const text = message.text || '[MyZen] Test message. If you see this, chat is working.';
    sendToMeetChat(text, (ok) => {
      try {
        chrome.storage.local.set({ lastTestChatResult: { ok, ts: Date.now() } });
      } catch (_) {}
      sendResponse({ ok });
    });
    return true;
  }
  if (message.type === 'ASK_QUESTION') {
    (async () => {
      const backendUrl = message.backendUrl || meetConfig.backendUrl;
      const meetingId = message.meetingId || meetConfig.meetingId;
      const question = message.question || '';
      if (!backendUrl || !meetingId || !question.trim()) {
        sendResponse({ error: 'Missing config or question. Save Meeting ID, Backend URL, and enter a question.' });
        return;
      }
      const base64 = await captureScreenshot();
      if (!base64) {
        sendResponse({ error: 'Could not capture screenshot.' });
        return;
      }
      try {
        const r = await fetch(`${backendUrl}/api/meeting/qa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ meetingId, question: question.trim(), screenshotBase64: base64 }),
        });
        const data = await r.json();
        if (!r.ok) {
          const errMsg = data.detail || data.error || r.statusText || 'QA request failed';
          sendResponse({ error: errMsg });
          return;
        }
        const answer = data.answer || '';
        if (answer) sendToMeetChat('[MyZen] ' + answer);
        sendResponse({ ok: true, answer });
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        const friendly = /failed to fetch|network error|load failed/i.test(msg)
          ? 'Backend not reachable. Start it: npm run dev'
          : msg;
        sendResponse({ error: friendly });
      }
    })();
    return true;
  }
  if (message.type === 'TRIGGER_TEST_ALERT') {
    (async () => {
      const backendUrl = message.backendUrl || meetConfig.backendUrl;
      const meetingId = message.meetingId || meetConfig.meetingId;
      const participantEmail = message.participantEmail || meetConfig.email;
      if (!backendUrl || !meetingId || !participantEmail) {
        sendResponse({ ok: false, error: 'Missing config. Save Meeting ID, email, and backend URL first.' });
        return;
      }
      try {
        const createRes = await fetch(`${backendUrl}/api/meeting/test-alert`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ meetingId, participantEmail }),
        });
        if (!createRes.ok) {
          const errText = await createRes.text();
          sendResponse({ ok: false, error: `Backend ${createRes.status}: ${errText || createRes.statusText}` });
          return;
        }
        const alertUrl = `${backendUrl}/api/meeting/alerts?meetingId=${encodeURIComponent(meetingId)}&participantEmail=${encodeURIComponent(participantEmail)}`;
        const r = await fetch(alertUrl);
        if (!r.ok) {
          sendResponse({ ok: false, error: `Backend ${r.status}. Is it running at ${backendUrl}?` });
          return;
        }
        const data = await r.json();
        const alerts = data.alerts || [];
        if (alerts.length > 0) {
          sendToMeetChat(alerts[0].message);
          await fetch(`${backendUrl}/api/meeting/alerts/ack`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ alertIds: [alerts[0].id] }),
          });
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, error: 'No alert returned. Check backend URL and try again.' });
        }
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        const isNetworkError = /failed to fetch|network error|load failed/i.test(msg);
        const friendlyError = isNetworkError
          ? 'Backend not reachable at ' + backendUrl + '. Start it: npm run dev'
          : msg;
        log({ error: 'Trigger test alert failed', e: msg });
        sendResponse({ ok: false, error: friendlyError });
      }
    })();
    return true;
  }
  sendResponse();
  return false;
});

function init() {
  if (!isMeetPage()) return;
  if (window[CONFIG_KEY]) return;
  window[CONFIG_KEY] = true;
  chrome.storage.sync.get(['meetingId', 'email', 'backendUrl'], (data) => {
    if (data.meetingId && data.email && data.backendUrl) {
      meetConfig = {
        meetingId: data.meetingId,
        email: data.email,
        backendUrl: data.backendUrl.replace(/\/$/, ''),
      };
      log({ msg: 'Loaded config from storage', meetConfig });
      setupPostureOverlay();
      setupAIStatusPanel();
    }
  });
  setInterval(sendScreenshotAndGetAnalysis, 10000);
  setInterval(pollAndSend, 3000);
  setInterval(pollAlerts, 15000);
  setInterval(pollTranscriptSummary, 30000);
}

init();
