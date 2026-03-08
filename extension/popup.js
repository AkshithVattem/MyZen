const meetingIdInput = document.getElementById('meetingId');
const emailInput = document.getElementById('email');
const backendUrlInput = document.getElementById('backendUrl');
const saveBtn = document.getElementById('saveBtn');
const statusEl = document.getElementById('status');
const runningBox = document.getElementById('runningBox');
const lastActivityEl = document.getElementById('lastActivity');
const lastChatErrorEl = document.getElementById('lastChatError');
const testMsgBtn = document.getElementById('testMsgBtn');
const testAlertBtn = document.getElementById('testAlertBtn');
const checkBackendBtn = document.getElementById('checkBackendBtn');
const questionInput = document.getElementById('questionInput');
const askBtn = document.getElementById('askBtn');
const askStatusEl = document.getElementById('askStatus');

const tabBtns = document.querySelectorAll('.tab-btn');
const meetPanel = document.getElementById('meetPanel');
const vitalsPanel = document.getElementById('vitalsPanel');
const summaryPanel = document.getElementById('summaryPanel');

function switchTab(tabName) {
  tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  meetPanel.classList.toggle('active', tabName === 'meet');
  vitalsPanel.classList.toggle('active', tabName === 'vitals');
  summaryPanel.classList.toggle('active', tabName === 'summary');
  if (tabName === 'vitals') fetchVitals();
}

tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

function formatAgo(ts) {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return s + 's ago';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  return Math.floor(m / 60) + 'h ago';
}

function refreshRunningState() {
  chrome.storage.sync.get(['meetingId', 'email', 'backendUrl'], (sync) => {
    const hasConfig = !!(sync.meetingId && sync.email && sync.backendUrl);
    if (hasConfig) {
      runningBox.style.display = 'block';
      try {
        chrome.action.setBadgeText({ text: 'ON' });
        chrome.action.setBadgeBackgroundColor({ color: '#22c55e' });
      } catch (_) {}
    } else {
      runningBox.style.display = 'none';
      try {
        chrome.action.setBadgeText({ text: '' });
      } catch (_) {}
    }
  });
  chrome.storage.local.get(['lastActivity', 'lastActivityType', 'lastChatError', 'lastTestChatResult'], (local) => {
    if (local.lastActivity) {
      lastActivityEl.textContent = 'Last activity: ' + formatAgo(local.lastActivity) + (local.lastActivityType ? ' (' + local.lastActivityType + ')' : '');
      lastActivityEl.style.display = 'block';
    } else {
      lastActivityEl.textContent = 'Waiting for activity…';
      lastActivityEl.style.display = 'block';
    }
    if (local.lastChatError && Date.now() - local.lastChatError.ts < 60000) {
      lastChatErrorEl.textContent = 'Chat: ' + local.lastChatError.message;
      lastChatErrorEl.style.display = 'block';
    } else {
      lastChatErrorEl.style.display = 'none';
    }
  });
}

chrome.storage.sync.get(['meetingId', 'email', 'backendUrl'], (data) => {
  if (data.meetingId) meetingIdInput.value = data.meetingId;
  if (data.email) emailInput.value = data.email;
  backendUrlInput.value = data.backendUrl || 'http://localhost:4001';
  refreshRunningState();
  startVitalsPolling();
});

let refreshInterval = setInterval(refreshRunningState, 1000);
window.addEventListener('unload', () => {
  clearInterval(refreshInterval);
  if (vitalsInterval) clearInterval(vitalsInterval);
});

saveBtn.addEventListener('click', () => {
  const meetingId = meetingIdInput.value.trim();
  const email = emailInput.value.trim();
  const backendUrl = backendUrlInput.value.trim().replace(/\/$/, '');
  if (!meetingId || !email || !backendUrl) {
    statusEl.textContent = 'Please fill all fields.';
    statusEl.style.color = '#f97373';
    return;
  }

  chrome.storage.sync.set({ meetingId, email, backendUrl }, () => {
    fetch(`${backendUrl}/api/meeting/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meetingId, hostEmail: email }),
    }).catch(() => {});
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab || !tab.id) {
        statusEl.textContent = 'No active tab.';
        statusEl.style.color = '#f97373';
        return;
      }
      const isMeet = tab.url && tab.url.includes('meet.google.com');
      if (!isMeet) {
        statusEl.textContent = 'Saved. Switch to a Google Meet tab and click Save again to attach MyZen.';
        statusEl.style.color = '#22c55e';
        refreshRunningState();
        return;
      }
      const payload = { type: 'MEET_CONFIG_UPDATED', meetingId, email, backendUrl };
      chrome.tabs.sendMessage(tab.id, payload, () => {
        if (isReceivingEndError()) {
          injectContentScriptThenSend(tab.id, payload, () => {
            if (chrome.runtime.lastError && isReceivingEndError()) {
              statusEl.textContent = 'Refresh the Meet page (F5), then click Save again.';
              statusEl.style.color = '#f97316';
            } else {
              statusEl.textContent = 'Saved. MyZen is now attached. Check "Last activity" below.';
              statusEl.style.color = '#22c55e';
              refreshRunningState();
            }
          });
        } else {
          statusEl.textContent = 'Saved. MyZen is now attached. Check "Last activity" below.';
          statusEl.style.color = '#22c55e';
          refreshRunningState();
        }
      });
    });
  });
});

function getMeetTab(cb) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (!tab || !tab.id || !tab.url || !tab.url.includes('meet.google.com')) {
      cb(null);
      return;
    }
    cb(tab);
  });
}

function isReceivingEndError() {
  const err = chrome.runtime.lastError;
  return err && (err.message || '').toLowerCase().includes('receiving end');
}

function injectContentScriptThenSend(tabId, message, callback) {
  chrome.scripting.executeScript(
    { target: { tabId }, files: ['content.js'] },
    (results) => {
      if (chrome.runtime.lastError) {
        if (typeof callback === 'function') {
          callback({
            error: 'Could not load MyZen on this tab. Refresh the Meet page (F5), then try again.',
          });
        }
        return;
      }
      setTimeout(() => {
        chrome.tabs.sendMessage(tabId, message, (res) => {
          if (typeof callback === 'function') callback(res);
        });
      }, 400);
    },
  );
}

testMsgBtn.addEventListener('click', () => {
  getMeetTab((tab) => {
    if (!tab) {
      statusEl.textContent = 'Open a Google Meet tab first, then try again.';
      statusEl.style.color = '#f97373';
      return;
    }
    statusEl.textContent = 'Sending test message…';
    statusEl.style.color = '#94a3b8';
    const send = () => {
      chrome.tabs.sendMessage(tab.id, { type: 'SEND_TEST_CHAT' }, (res) => {
        if (isReceivingEndError()) {
          injectContentScriptThenSend(tab.id, { type: 'SEND_TEST_CHAT' }, (retryRes) => {
            if (retryRes && retryRes.error) {
              statusEl.textContent = retryRes.error;
              statusEl.style.color = '#f97316';
              return;
            }
            if (chrome.runtime.lastError && isReceivingEndError()) {
              statusEl.textContent = 'Refresh the Meet page (F5), then try again.';
              statusEl.style.color = '#f97316';
              return;
            }
            statusEl.textContent = retryRes && retryRes.ok ? 'Test message sent. Check Meet chat.' : 'Could not find chat input. See console.';
            statusEl.style.color = retryRes && retryRes.ok ? '#22c55e' : '#f97316';
          });
          return;
        }
        statusEl.textContent = res && res.ok ? 'Test message sent. Check Meet chat.' : 'Could not find chat input. See console.';
        statusEl.style.color = res && res.ok ? '#22c55e' : '#f97316';
      });
    };
    send();
  });
});

function checkOneUrl(url) {
  return fetch(url + (url.endsWith('/') ? '' : '/') + 'health')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status} ${r.statusText}`))));
}

checkBackendBtn.addEventListener('click', () => {
  let backendUrl = backendUrlInput.value.trim().replace(/\/$/, '');
  if (!backendUrl) {
    statusEl.textContent = 'Enter a backend URL first (e.g. http://localhost:4001).';
    statusEl.style.color = '#f97373';
    return;
  }
  statusEl.textContent = 'Checking…';
  statusEl.style.color = '#94a3b8';
  const altUrl = backendUrl.replace(/localhost/i, '127.0.0.1');
  checkOneUrl(backendUrl)
    .then(() => {
      statusEl.textContent = 'Backend reachable at ' + backendUrl;
      statusEl.style.color = '#22c55e';
    })
    .catch(() => {
      if (altUrl !== backendUrl) {
        return checkOneUrl(altUrl).then(() => {
          statusEl.textContent = 'Backend reachable at ' + altUrl + '. Use this as Backend URL.';
          statusEl.style.color = '#22c55e';
          backendUrlInput.value = altUrl;
        });
      }
      throw new Error('fetch failed');
    })
    .catch(() => {
      statusEl.textContent = 'Cannot reach backend. 1) Open Terminal. 2) cd meet-health-bot  3) npm run dev  4) Leave it running. 5) Set Backend URL to http://127.0.0.1:4001 and click Check connection again.';
      statusEl.style.color = '#f97373';
    });
});

askBtn.addEventListener('click', () => {
  const question = (questionInput && questionInput.value || '').trim();
  if (!question) {
    if (askStatusEl) {
      askStatusEl.textContent = 'Enter a question first.';
      askStatusEl.style.color = '#f97373';
    }
    return;
  }
  getMeetTab((tab) => {
    if (!tab) {
      if (askStatusEl) {
        askStatusEl.textContent = 'Open a Google Meet tab first, then try again.';
        askStatusEl.style.color = '#f97373';
      }
      return;
    }
    const backendUrl = backendUrlInput.value.trim().replace(/\/$/, '');
    const meetingId = meetingIdInput.value.trim();
    if (!backendUrl || !meetingId) {
      if (askStatusEl) {
        askStatusEl.textContent = 'Save Meeting ID and Backend URL first.';
        askStatusEl.style.color = '#f97373';
      }
      return;
    }
    if (askStatusEl) {
      askStatusEl.textContent = 'Capturing screenshot & asking…';
      askStatusEl.style.color = '#94a3b8';
    }
    const payload = { type: 'ASK_QUESTION', question, backendUrl, meetingId };
    const onResult = (res) => {
      if (!askStatusEl) return;
      if (res && res.error) {
        askStatusEl.textContent = res.error;
        askStatusEl.style.color = '#f97316';
        return;
      }
      if (res && res.answer) {
        const preview = res.answer.length > 100 ? res.answer.slice(0, 100) + '…' : res.answer;
        askStatusEl.textContent = 'Sent to Meet chat. If nothing appeared, open the chat panel first. Answer: ' + preview;
        askStatusEl.style.color = '#22c55e';
      } else {
        askStatusEl.textContent = res && res.ok ? 'Answer sent to Meet chat.' : 'Failed to get answer.';
        askStatusEl.style.color = (res && res.ok) ? '#22c55e' : '#f97316';
      }
    };
    chrome.tabs.sendMessage(tab.id, payload, (res) => {
      if (isReceivingEndError()) {
        injectContentScriptThenSend(tab.id, payload, (retryRes) => {
          if (retryRes && retryRes.error) {
            askStatusEl.textContent = retryRes.error;
            askStatusEl.style.color = '#f97316';
            return;
          }
          if (chrome.runtime.lastError && isReceivingEndError()) {
            askStatusEl.textContent = 'Refresh the Meet page (F5), then try again.';
            askStatusEl.style.color = '#f97316';
            return;
          }
          onResult(retryRes);
        });
        return;
      }
      onResult(res);
    });
  });
});

let vitalsInterval = null;

function fetchVitals() {
  const backendUrl = (backendUrlInput.value || '').trim().replace(/\/$/, '');
  const meetingId = (meetingIdInput.value || '').trim();
  const participantEmail = (emailInput.value || '').trim();

  function doFetch(url, mid, email) {
    const postureEl = document.getElementById('postureValue');
    const focusEl = document.getElementById('focusValue');
    const emotionEl = document.getElementById('emotionValue');
    const vitalsStatusEl = document.getElementById('vitalsStatus');

    if (!url || !mid || !email) {
      vitalsStatusEl.textContent = 'Save Meeting ID, email, and Backend URL in Meet tab first.';
      return;
    }
    vitalsStatusEl.textContent = 'Fetching…';
    fetch(`${url}/api/meeting/vitals?meetingId=${encodeURIComponent(mid)}&participantEmail=${encodeURIComponent(email)}`)
    .then((r) => r.json())
    .then((data) => {
      const pct = (v) => (v != null ? Math.round(v * 100) + '%' : '—');
      postureEl.textContent = pct(data.latestPostureScore);
      focusEl.textContent = pct(data.latestFocusScore);
      emotionEl.textContent = data.latestEmotion || '—';
      vitalsStatusEl.textContent = 'Last update: just now';
    })
    .catch(() => {
      vitalsStatusEl.textContent = 'Cannot reach backend. Start with npm run dev.';
      postureEl.textContent = focusEl.textContent = emotionEl.textContent = '—';
    });
  }

  if (backendUrl && meetingId && participantEmail) {
    doFetch(backendUrl, meetingId, participantEmail);
  } else {
    chrome.storage.sync.get(['meetingId', 'email', 'backendUrl'], (d) => {
      const url = backendUrl || (d.backendUrl || '').trim().replace(/\/$/, '');
      const mid = meetingId || (d.meetingId || '').trim();
      const email = participantEmail || (d.email || '').trim();
      doFetch(url, mid, email);
    });
  }
}

function fetchSessionSummary() {
  const backendUrl = (backendUrlInput.value || '').trim().replace(/\/$/, '');
  const meetingId = (meetingIdInput.value || '').trim();
  const participantEmail = (emailInput.value || '').trim();
  const statusEl = document.getElementById('summaryStatus');
  const contentEl = document.getElementById('summaryContent');
  const statsEl = document.getElementById('summaryStats');

  function doFetch(url, mid, email) {
    if (!url || !mid || !email) {
      statusEl.textContent = 'Save Meeting ID, email, and Backend URL in Meet tab first.';
      return;
    }
    statusEl.textContent = 'Fetching summary…';
    statusEl.style.color = '#94a3b8';
    contentEl.style.display = 'none';
    statsEl.style.display = 'none';
    fetch(`${url}/api/meeting/session-summary?meetingId=${encodeURIComponent(mid)}&participantEmail=${encodeURIComponent(email)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) {
          statusEl.textContent = data.error;
          statusEl.style.color = '#f97316';
          return;
        }
        contentEl.textContent = data.summary || 'No summary available.';
        contentEl.style.display = 'block';
        if (data.stats) {
          const s = data.stats;
          const parts = [];
          if (s.posture) parts.push(`Posture: avg ${Math.round(s.posture.avg * 100)}%, ${s.posture.pctBelow50}% below 50%`);
          if (s.focus) parts.push(`Focus: avg ${Math.round(s.focus.avg * 100)}%`);
          if (s.emotions) parts.push(`Emotions: ${s.emotions}`);
          if (s.duration) parts.push(`~${s.duration} min`);
          statsEl.textContent = parts.join(' · ');
          statsEl.style.display = 'block';
        }
        statusEl.textContent = '';
        statusEl.style.color = '';
      })
      .catch(() => {
        statusEl.textContent = 'Cannot reach backend. Start with npm run dev.';
        statusEl.style.color = '#f97316';
      });
  }

  if (backendUrl && meetingId && participantEmail) {
    doFetch(backendUrl, meetingId, participantEmail);
  } else {
    chrome.storage.sync.get(['meetingId', 'email', 'backendUrl'], (d) => {
      const url = backendUrl || (d.backendUrl || '').trim().replace(/\/$/, '');
      const mid = meetingId || (d.meetingId || '').trim();
      const email = participantEmail || (d.email || '').trim();
      doFetch(url, mid, email);
    });
  }
}

document.getElementById('fetchSummaryBtn')?.addEventListener('click', fetchSessionSummary);

function startVitalsPolling() {
  if (vitalsInterval) clearInterval(vitalsInterval);
  vitalsInterval = setInterval(() => {
    if (vitalsPanel.classList.contains('active')) fetchVitals();
  }, 3000);
}

testAlertBtn.addEventListener('click', () => {
  getMeetTab((tab) => {
    if (!tab) {
      statusEl.textContent = 'Open a Google Meet tab first, then try again.';
      statusEl.style.color = '#f97373';
      return;
    }
    const backendUrl = backendUrlInput.value.trim().replace(/\/$/, '');
    const meetingId = meetingIdInput.value.trim();
    const participantEmail = emailInput.value.trim();
    if (!backendUrl || !meetingId || !participantEmail) {
      statusEl.textContent = 'Fill Meeting ID, email, and backend URL first.';
      statusEl.style.color = '#f97373';
      return;
    }
    statusEl.textContent = 'Triggering test alert…';
    statusEl.style.color = '#94a3b8';
    const payload = { type: 'TRIGGER_TEST_ALERT', backendUrl, meetingId, participantEmail };
    chrome.tabs.sendMessage(tab.id, payload, (res) => {
      if (isReceivingEndError()) {
        injectContentScriptThenSend(tab.id, payload, (retryRes) => {
          if (retryRes && retryRes.error) {
            statusEl.textContent = retryRes.error;
            statusEl.style.color = '#f97316';
            return;
          }
          if (chrome.runtime.lastError && isReceivingEndError()) {
            statusEl.textContent = 'Refresh the Meet page (F5), then try again.';
            statusEl.style.color = '#f97316';
            return;
          }
          const retryFail = (retryRes && retryRes.error) ? retryRes.error : 'Failed. Is the backend running? Run: npm run dev';
          statusEl.textContent = retryRes && retryRes.ok ? 'Test alert sent to Meet chat.' : retryFail;
          statusEl.style.color = retryRes && retryRes.ok ? '#22c55e' : '#f97316';
        });
        return;
      }
      const failMsg = (res && res.error) ? res.error : 'Failed. Is the backend running? Run: npm run dev';
      statusEl.textContent = res && res.ok ? 'Test alert sent to Meet chat.' : failMsg;
      statusEl.style.color = res && res.ok ? '#22c55e' : '#f97316';
    });
  });
});

