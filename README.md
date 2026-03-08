# Meet Health & Notes Bot (Hackathon Starter)

AI assistant for Google Meet lectures that:

- Follows the presentation transcript and **creates summaries + action items** with OpenAI.
- Tracks **focus and posture/emotion (extensible)**.
- Sends **personalized health check-ins** and **Q&A answers** during the call.
- Emails the **host a post‑meeting report** with when people struggled, focus trends, health metrics, and action items.

> This repo is a hackathon‑friendly starter. You can demo end‑to‑end behavior locally and then harden/extend as needed.

---

## 1. High‑level architecture

- **Backend (`backend/`, TypeScript/Node)**  
  - REST endpoints for:
    - streaming **transcripts** from the browser extension
    - streaming **focus/posture/emotion metrics**
    - **OpenAI Q&A** (`/api/meeting/qa`)
    - **Host summary generation** (`/api/meeting/summary`)
  - In‑memory store of all per‑meeting data (fine for hackathons).
  - Uses `openai` (OpenAI API) and `nodemailer` (email stub).

- **Chrome Extension (`extension/`)**
  - Runs on `https://meet.google.com/*`.
  - **Popup UI** to configure `meetingId`, participant email, and backend URL.
  - **Content script**:
    - Watches the Meet page and sends:
      - rough **transcript snippets** (DOM‑based) to `/api/meeting/transcript`
      - lightweight **focus score** (currently heuristic, easy to swap with webcam/pose model) to `/api/meeting/metrics`

You can add more sophisticated **posture/emotion/focus** detection by:

- Capturing webcam frames in the extension and running **TensorFlow.js / MediaPipe** models.
- Sending only **metrics/labels** (not raw video) to the backend for privacy.

---

## 2. Prerequisites

- **Node.js 20+**
- **Chrome** (or Chromium‑based browser) for the extension.
- **OpenAI** API key (`https://platform.openai.com/api-keys`).

---

## 3. Install dependencies

From the project root (`meet-health-bot`):

```bash
npm install
```

---

## 4. Configure environment

Create a `.env` (or export env vars in your shell). For local dev, you can just export shell vars before running:

```bash
export OPENAI_API_KEY="YOUR_OPENAI_API_KEY_HERE"

# Optional email settings (leave as default to just log emails)
export SMTP_HOST="smtp.gmail.com"
export SMTP_PORT="587"
export SMTP_USER="your-smtp-user"
export SMTP_PASS="your-smtp-password"
export SMTP_FROM="meet-bot@example.com"
```

If `SMTP_HOST` is not set (or left as the default `smtp.example.com`), the backend will **log** emails instead of actually sending them. This is perfect for demos.

---

## 5. Run the backend

```bash
npm run dev
```

Backend will start on `http://localhost:4000`.

Key endpoints (all JSON):

- `POST /api/meeting/start` – register `meetingId` + host email
- `POST /api/meeting/transcript` – transcript chunks from extension
- `POST /api/meeting/metrics` – focus/posture/emotion metrics
- `POST /api/meeting/qa` – OpenAI Q&A based on transcript
- `POST /api/meeting/summary` – host summary + health analytics + email

---

## 6. Load the Chrome extension

1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **“Load unpacked”** and select the `extension/` folder.
4. You should see **“Meet Health & Notes Bot”** appear.

While the backend is running:

1. Join a Google Meet at `https://meet.google.com/...`.
2. Click the extension icon to open the **popup**.
3. Fill in:
   - **Meeting ID** – any string, e.g. `cs-lecture-1`
   - **Your email** – the address to personalize metrics for
   - **Backend URL** – `http://localhost:4000`
4. Click **“Save & Attach to Meet”**.

The content script will now:

- Periodically send **captions** (as it can read them from the DOM) to the backend.
- Periodically send **focusScore** and **postureScore** (heuristics; swap with MediaPipe later) to `/api/meeting/metrics`.
- **Send alerts into Google Meet chat** when:
  - Focus drops (e.g. tab muted)
  - Posture is poor (e.g. window unfocused as proxy)
- **Send transcript summaries into Meet chat** every 2 minutes (OpenAI-generated).

> To plug in real posture/emotion:
> - Use `navigator.mediaDevices.getUserMedia({ video: true })` in `content.js`.
> - Run face/pose models in the browser (e.g. MediaPipe, TF.js) and send scores (0–1) + emotions as extra fields in the `metrics` payload.

---

## 7. Using OpenAI Q&A during the call

Once some transcript has been collected for a given `meetingId`, you can call:

```bash
curl -X POST http://localhost:4000/api/meeting/qa \
  -H "Content-Type: application/json" \
  -d '{
    "meetingId": "cs-lecture-1",
    "question": "Can you re-explain backpropagation?"
  }'
```

Response:

```json
{ "answer": "OpenAI-generated answer based on the transcript..." }
```

You could easily expose this through:

- A **companion web UI** (chat box),
- A **bot in Google Chat**,
- Or DM via email/Slack/Discord.

---

## 8. Generating the host summary report

When the lecture ends, trigger:

```bash
curl -X POST http://localhost:4000/api/meeting/summary \
  -H "Content-Type: application/json" \
  -d '{ "meetingId": "cs-lecture-1" }'
```

The backend will:

- Aggregate **transcript** and **focus scores** per participant.
- Compute simple **“struggle points”** where focus was low.
- Ask OpenAI to produce:
  - A **meeting summary**
  - **Struggle moments**
  - **Engagement/wellbeing analysis**
  - **Action items** for host + participants
- Email the **host** (if SMTP configured) or **log** the message to the console.

---

## 9. Hackathon extension ideas

- **Richer posture/emotion tracking**
  - Run pose detection and classify “slouching vs upright”.
  - Use facial expression recognition to tag confusion/engagement.
  - Turn these into `postureScore`, `emotion` fields sent to `/api/meeting/metrics`.

- **Personalized participant nudges**
  - On the backend, watch for sustained low focus or negative emotion.
  - Email or chat‑DM short, empathetic messages:
    - “Hey Alex, you look a bit tired. Want me to recap the last section?”

- **Live dashboard for the host**
  - Small React app that subscribes to WebSocket events.
  - Shows real‑time focus/health trends and “who is lost now”.

---

## 10. Running it quickly for a demo

1. **Set OPENAI_API_KEY**.
2. `npm install`
3. `npm run dev` (backend)
4. Load the **Chrome extension** from `extension/`.
5. Join a **Google Meet**, set config in the popup, talk for a bit.
6. Call `/api/meeting/summary` for your `meetingId` and show the generated summary + action items.

This should give you a strong **end‑to‑end hackathon demo**: health‑aware, teaching‑assistant‑style AI companion for Google Meet.

