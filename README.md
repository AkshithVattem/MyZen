<div align="center">

# 🧘 MyZen

### 🏅 Honorable Mention at Stang Hacks

**An AI wellness companion for Google Meet.**
MyZen watches your posture, focus, and mood during long calls and lectures, and gently nudges you in the Meet chat when you need a stretch, a break, or a recap.

![Chrome Extension](https://img.shields.io/badge/Chrome-Extension_(MV3)-4285F4?logo=googlechrome&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express_5-000000?logo=express&logoColor=white)
![OpenAI](https://img.shields.io/badge/OpenAI-GPT--4o--mini_Vision-412991?logo=openai&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

</div>

<p align="center">
  <img src="docs/screenshot.png" alt="The MyZen extension popup: meeting setup, live vitals, and an AI session summary" width="100%">
  <br><sub>The MyZen popup: attach to a meeting, watch live vitals, and get an AI session summary (sample session shown).</sub>
</p>

---

## 💡 Why MyZen?

Hours of back-to-back video calls and online lectures take a real toll: slouched shoulders, drifting attention, and fatigue that creeps in unnoticed. MyZen is a friendly co-pilot that sits inside Google Meet, notices when you're struggling, and checks in *before* it becomes a problem. It also helps you keep up with the content.

## ✨ Features

| | Feature | What it does |
|---|---|---|
| 🪑 | **Posture tracking** | Every 10 seconds MyZen analyzes a frame of your Meet tab with GPT-4o-mini Vision and scores your posture (slumped, leaning, hunched…). Bad posture adds a soft red glow around your screen as a visual cue. |
| 🎯 | **Focus & emotion detection** | Estimates where you're looking and how you're feeling (tired, confused, stressed, engaged…). |
| 💬 | **Wellness nudges in chat** | When something's off, MyZen posts a short, warm, AI-generated check-in to the Meet chat ("You look tired. How about some water or a quick stretch?"). Cooldowns keep it from spamming. |
| ⏰ | **Wake-up alarm** | If posture, focus, *and* energy all crash at once, a gentle audio alarm brings you back. |
| 📝 | **Live summaries** | Reads Meet's live captions and posts a bullet-point recap to chat every 2 minutes. |
| ❓ | **Ask anything** | Ask a question from the popup ("What was that last point?"). MyZen uses the current screen and the transcript as context and replies in chat. |
| 📊 | **Vitals dashboard** | The popup shows live posture, focus, and emotion readings, refreshed every few seconds. |
| 📧 | **End-of-meeting report** | Generates a session summary covering meeting content plus wellness stats, and can email the host a full report with struggle points and action items. |

## 🏗️ How it works

```mermaid
flowchart LR
    subgraph Browser["Chrome Extension"]
        CS["content.js<br/>(runs in Google Meet)"]
        BG["background.js<br/>(captures tab screenshot)"]
        POP["popup<br/>Meet · Vitals · Summary"]
    end

    subgraph Server["Node.js Backend (Express)"]
        API["REST API"]
        MEM[("In-memory<br/>meeting store")]
    end

    OAI["OpenAI<br/>GPT-4o-mini Vision"]
    MAIL["SMTP<br/>(optional)"]

    CS -- "screenshot / captions / metrics" --> API
    BG -- "JPEG frame" --> CS
    POP -- "vitals / summary / Q&A" --> API
    API <--> MEM
    API <--> OAI
    API --> MAIL
    API -- "wellness alerts" --> CS
    CS -- "posts messages" --> MEET["Google Meet chat"]
```

1. The **content script** runs on `meet.google.com`. Every 10 s it asks the background worker for a screenshot of the tab and sends it to the backend.
2. The **backend** sends the frame to GPT-4o-mini with a structured prompt and gets back JSON: posture, focus score, emotion, a scene description, and an optional supportive message.
3. Scores are stored per participant. If they cross wellness thresholds, the backend queues an **alert**, written by the AI with a static fallback.
4. The content script polls for alerts and **types them into the Meet chat** for you. It also tints the screen and plays the wake-up alarm locally.
5. Captions, scene descriptions, and metrics feed the **live summaries**, **Q&A**, and the **end-of-meeting report**.

## 🚀 Getting started

### Prerequisites

- **Node.js 20+**
- **Google Chrome** (or any Chromium-based browser)
- An **OpenAI API key**: [platform.openai.com/api-keys](https://platform.openai.com/api-keys)

### 1. Install and configure the backend

```bash
git clone https://github.com/AkshithVattem/MyZen.git
cd MyZen
npm install
cp .env.example .env   # then paste your OPENAI_API_KEY into .env
```

### 2. Run the backend

```bash
npm run dev
```

The server starts on **http://localhost:4001**. Check it at [`/health`](http://localhost:4001/health).

> Without an API key the server still runs, using static wellness messages instead of AI-generated ones, which is handy for poking at the UI.

### 3. Load the Chrome extension

1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder.
3. Pin **MyZen** to your toolbar.

### 4. Use it in a meeting

1. Join a call at `meet.google.com`.
2. Open the MyZen popup and fill in:
   - **Meeting ID**: any label, e.g. `cs-lecture-1`
   - **Your email**: used to identify you in the session
   - **Backend URL**: `http://localhost:4001`
3. Click **Save & Attach to Meet**. MyZen says hi in the chat and starts monitoring.
4. Turn on Meet's **live captions** for transcript summaries and Q&A.
5. Check the **Vitals** tab for live readings and the **Summary** tab at the end.

Use **Test message** or **Send test alert** in the popup to confirm chat posting works.

## ⚙️ Configuration

All settings are environment variables (see [`.env.example`](.env.example)):

| Variable | Required | Default | Description |
|---|---|---|---|
| `OPENAI_API_KEY` | ✅ for AI | | Enables vision analysis, Q&A, and summaries |
| `PORT` | | `4001` | Backend port. Falls back to `PORT + 1` if taken. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | | | Email delivery for host reports. If unset, emails are logged to the console. |

## 🔌 API reference

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Health check (also reports whether AI is enabled) |
| `POST` | `/api/meeting/start` | Register a meeting `{ meetingId, hostEmail }` |
| `POST` | `/api/meeting/analyze-frame` | Analyze a screenshot for posture, focus, and emotion |
| `POST` | `/api/meeting/metrics` | Submit focus/posture/emotion scores (0–1) |
| `POST` | `/api/meeting/transcript` | Submit a caption chunk |
| `GET` | `/api/meeting/vitals` | Latest readings for a participant |
| `GET` | `/api/meeting/alerts` | Pending wellness alerts for a participant |
| `POST` | `/api/meeting/alerts/ack` | Acknowledge delivered alerts |
| `POST` | `/api/meeting/qa` | Ask a question (optional screenshot context) |
| `GET` | `/api/meeting/transcript-summary` | Rolling bullet-point summary of captions |
| `GET` | `/api/meeting/session-summary` | Per-participant content and wellness summary |
| `POST` | `/api/meeting/summary` | Full host report (emailed if SMTP is configured) |
| `POST` | `/api/meeting/test-alert` | Queue a test alert |

<details>
<summary>Example: ask a question with curl</summary>

```bash
curl -X POST http://localhost:4001/api/meeting/qa \
  -H "Content-Type: application/json" \
  -d '{ "meetingId": "cs-lecture-1", "question": "Can you re-explain backpropagation?" }'
```

```json
{ "answer": "Backpropagation computes gradients by applying the chain rule..." }
```
</details>

## 📁 Project structure

```
MyZen/
├── backend/
│   └── server.ts        # Express API, OpenAI integration, alert logic, email
├── extension/
│   ├── manifest.json    # Chrome MV3 manifest
│   ├── background.js    # Service worker: captures tab screenshots
│   ├── content.js       # Runs in Meet: analysis loop, overlay, chat posting
│   ├── popup.html       # Popup UI (Meet / Vitals / Summary tabs)
│   └── popup.js
├── docs/
│   └── screenshot.png
├── .env.example
├── LICENSE
├── package.json
└── tsconfig.json
```

## 🔒 Privacy notes

- Screenshots of the active Meet tab are sent to your backend and then to OpenAI for analysis. **They are not saved to disk.** Only the derived scores and short scene descriptions are kept.
- All meeting data lives **in memory** and disappears when the server restarts.
- Everything runs locally against your own API key. Nothing goes to a third-party server besides OpenAI.
- Only use MyZen in meetings where participants are comfortable with screen analysis.

## 🛣️ Roadmap

- [ ] On-device posture detection (MediaPipe / TF.js) so frames never leave the browser
- [ ] Persistent storage and a host dashboard with focus trends over time
- [ ] Private nudges via notifications instead of the shared Meet chat
- [ ] Support for Zoom and Microsoft Teams

## 🏆 Hackathon

MyZen was built in a weekend at **Stang Hacks**, where it received an **Honorable Mention**.

### Team

- Akshith Vattem ([@AkshithVattem](https://github.com/AkshithVattem))
- Kushal Mamidala ([@kushalmamidala](https://github.com/kushalmamidala))
- Rithvik Illuri

## 📄 License

Released under the [MIT License](LICENSE).
