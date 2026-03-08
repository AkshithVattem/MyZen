import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import OpenAI, { RateLimitError } from 'openai';
import nodemailer from 'nodemailer';
import { z } from 'zod';

const PORT = Number(process.env.PORT) || 4000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';

if (!OPENAI_API_KEY) {
  console.warn('OPENAI_API_KEY is not set. AI features will be disabled.');
}

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
const app = express();

app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'MyZen backend',
    endpoints: { 'POST /api/meeting/analyze-frame': true },
  });
});

type ParticipantMetric = {
  timestamp: number;
  postureScore?: number;
  focusScore?: number;
  emotion?: string;
  emotionProbability?: number;
  sceneDescription?: string;
};

type TranscriptChunk = {
  timestamp: number;
  speaker: string;
  text: string;
};

type MeetingState = {
  id: string;
  hostEmail: string;
  participants: Set<string>;
  transcript: TranscriptChunk[];
  metricsByParticipant: Map<string, ParticipantMetric[]>;
};

const meetings = new Map<string, MeetingState>();

const startMeetingSchema = z.object({
  meetingId: z.string(),
  hostEmail: z.string().email(),
});

const transcriptSchema = z.object({
  meetingId: z.string(),
  speaker: z.string(),
  text: z.string(),
  timestamp: z.number(),
});

const metricSchema = z.object({
  meetingId: z.string(),
  participantEmail: z.string().email(),
  timestamp: z.number(),
  postureScore: z.number().min(0).max(1).optional(),
  focusScore: z.number().min(0).max(1).optional(),
  emotion: z.string().optional(),
  emotionProbability: z.number().min(0).max(1).optional(),
});

const EMOTIONS_NEEDING_SUPPORT = ['confused', 'sad', 'stressed', 'angry', 'tired', 'frustrated', 'anxious', 'bored'];
const EMOTION_ALERT_PROBABILITY_THRESHOLD = 0.5;

const analyzeFrameSchema = z.object({
  meetingId: z.string(),
  participantEmail: z.string().email(),
  screenshotBase64: z.string(),
  timestamp: z.number(),
});

const qaSchema = z.object({
  meetingId: z.string(),
  question: z.string(),
  screenshotBase64: z.string().optional(),
});

const summarySchema = z.object({
  meetingId: z.string(),
});

const alertsSchema = z.object({
  meetingId: z.string(),
  participantEmail: z.string().email(),
  alertIds: z.array(z.string()),
});

type PendingAlert = {
  id: string;
  meetingId: string;
  participantEmail: string;
  type: 'focus' | 'posture' | 'emotion';
  message: string;
  timestamp: number;
};

const pendingAlerts: PendingAlert[] = [];
const acknowledgedAlertIds = new Set<string>();
const ALERT_COOLDOWN_MS = 60_000;

const WELLNESS_STATIC_MESSAGES: Record<string, string> = {
  focus: `[MyZen] Your focus seems to be dropping. How are you feeling? Need a quick break?`,
  posture: `[MyZen] How's your posture feeling? A quick sit-up stretch can help—want a nudge to try?`,
  confused: `[MyZen] You look a bit confused. Anything unclear? I can recap or answer questions.`,
  sad: `[MyZen] How are you doing? Take a moment if you need—I'm here.`,
  stressed: `[MyZen] You seem stressed. Want to take a breather? I can summarize when you're back.`,
  angry: `[MyZen] Things okay? Step away for a minute if it helps.`,
  tired: `[MyZen] You look tired. How about some water or a quick stretch?`,
  frustrated: `[MyZen] Frustration happens. Take a breath—I can help clarify anything.`,
  anxious: `[MyZen] Feeling anxious? A short break can help. I'm here when you're back.`,
  bored: `[MyZen] Good moment for a micro-break. How are you holding up?`,
};

async function generateWellnessQuestion(
  type: PendingAlert['type'],
  context: { posture?: string; emotion?: string },
): Promise<string> {
  if (!OPENAI_API_KEY) return WELLNESS_STATIC_MESSAGES[type] ?? WELLNESS_STATIC_MESSAGES.focus;
  const ctxParts: string[] = [];
  if (context.posture) ctxParts.push(`posture: ${context.posture}`);
  if (context.emotion) ctxParts.push(`emotion: ${context.emotion}`);
  const ctxStr = ctxParts.length ? `\nContext from meeting screenshot: ${ctxParts.join(', ')}` : '';

  try {
    const q = await withRetry(async () => {
      const completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: `You are a supportive wellbeing assistant in a video call. Generate ONE short, warm wellness check question (1 sentence) based on the alert type and context. Start with "[MyZen]". Be caring, non-judgmental, and encouraging. Acknowledge slight improvement. Do NOT give advice—only ask a question.`,
          },
          {
            role: 'user',
            content: `Alert type: ${type}.${ctxStr}\nGenerate a brief wellness check question:`,
          },
        ],
        max_tokens: 80,
      });
      return completion.choices[0]?.message?.content?.trim() ?? '';
    });
    if (q && q.length > 20) return q.startsWith('[MyZen]') ? q : `[MyZen] ${q}`;
  } catch (e) {
    console.warn('generateWellnessQuestion failed', e);
  }
  const key = context.emotion?.toLowerCase() || type;
  return WELLNESS_STATIC_MESSAGES[key] ?? WELLNESS_STATIC_MESSAGES.focus;
}

function maybeCreateAlert(meetingId: string, participantEmail: string, type: PendingAlert['type'], message: string) {
  const cutoff = Date.now() - ALERT_COOLDOWN_MS;
  const recent = pendingAlerts.some(
    (a) =>
      a.meetingId === meetingId &&
      a.participantEmail === participantEmail &&
      a.type === type &&
      a.timestamp > cutoff &&
      !acknowledgedAlertIds.has(a.id),
  );
  if (recent) return;
  const id = `alert-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  pendingAlerts.push({
    id,
    meetingId,
    participantEmail,
    type,
    message,
    timestamp: Date.now(),
  });
}

function getOrCreateMeeting(meetingId: string, hostEmail: string): MeetingState {
  let m = meetings.get(meetingId);
  if (!m) {
    m = {
      id: meetingId,
      hostEmail,
      participants: new Set<string>(),
      transcript: [],
      metricsByParticipant: new Map(),
    };
    meetings.set(meetingId, m);
  }
  return m;
}

app.post('/api/meeting/start', (req, res) => {
  const parsed = startMeetingSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId, hostEmail } = parsed.data;
  const meeting = getOrCreateMeeting(meetingId, hostEmail);
  return res.json({ ok: true, meetingId: meeting.id });
});

app.post('/api/meeting/transcript', (req, res) => {
  const parsed = transcriptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId, speaker, text, timestamp } = parsed.data;
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Unknown meeting' });
  meeting.transcript.push({ timestamp, speaker, text });
  meeting.participants.add(speaker);
  res.json({ ok: true });
});

app.post('/api/meeting/metrics', async (req, res) => {
  const parsed = metricSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId, participantEmail, ...rest } = parsed.data;
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Unknown meeting' });
  meeting.participants.add(participantEmail);
  const list = meeting.metricsByParticipant.get(participantEmail) ?? [];
  list.push(rest as ParticipantMetric);
  meeting.metricsByParticipant.set(participantEmail, list);

  if ((rest.focusScore ?? 1) < 0.4) {
    const msg = await generateWellnessQuestion('focus', { emotion: rest.emotion });
    maybeCreateAlert(meetingId, participantEmail, 'focus', msg);
  }
  if (rest.postureScore !== undefined && rest.postureScore < 0.5) {
    const msg = await generateWellnessQuestion('posture', { posture: 'slumped', emotion: rest.emotion });
    maybeCreateAlert(meetingId, participantEmail, 'posture', msg);
  }
  const emotion = rest.emotion ? String(rest.emotion).toLowerCase().trim() : '';
  const emotionProb = rest.emotionProbability ?? 0;
  if (
    emotion &&
    emotionProb >= EMOTION_ALERT_PROBABILITY_THRESHOLD &&
    EMOTIONS_NEEDING_SUPPORT.some((e) => emotion.includes(e))
  ) {
    const msg = await generateWellnessQuestion('emotion', { emotion: rest.emotion });
    maybeCreateAlert(meetingId, participantEmail, 'emotion', msg);
  }

  res.json({ ok: true });
});

const FRAME_ANALYSIS_PROMPT = `You are a wellbeing assistant analyzing a screenshot from a video call (Google Meet).
Analyze the visible participant(s) and meeting content:

1. SCENE (sceneDescription): In 1 short sentence, describe what is visible on screen—e.g. shared slide content, presentation topic, who is visible, screen share showing code/diagram, etc. What is being shown or discussed?

2. POSTURE (postureScore 0-1, 1=ideal): Be lenient. Use: good / slumped / leaning / hunched / rounded_shoulders / turned_away / unclear.

3. FOCUS (focusScore 0-1, 1=fully focused): Where is the person looking? Screen center = high; off to side = lower.

4. EMOTION: one word (happy, focused, confused, sad, stressed, tired, bored, anxious, neutral, engaged, distracted). emotionConfidence 0-1.

5. MESSAGE: brief supportive message (1 sentence) if strain, confusion, or low engagement. Otherwise "".

Respond with ONLY a valid JSON object:
{"sceneDescription":"...","posture":"...","postureScore":0.0,"focusScore":0.0,"emotion":"...","emotionConfidence":0.0,"message":"..."}
If you cannot see clearly: sceneDescription "unclear", posture "unclear", focusScore 0.5, emotion "unknown", message "".`;

app.get('/api/meeting/analyze-frame', (_req, res) => {
  res.status(405).json({ error: 'Use POST with meetingId, participantEmail, screenshotBase64, timestamp' });
});

app.post('/api/meeting/analyze-frame', async (req, res) => {
  const parsed = analyzeFrameSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId, participantEmail, screenshotBase64, timestamp } = parsed.data;
  const meeting = getOrCreateMeeting(meetingId, participantEmail);
  meeting.participants.add(participantEmail);

  try {
    const raw = await runOpenAIWithImage(
      FRAME_ANALYSIS_PROMPT,
      screenshotBase64,
      'image/jpeg',
    );
    let analysis: {
      sceneDescription?: string;
      posture?: string;
      postureScore?: number;
      focusScore?: number;
      emotion?: string;
      emotionConfidence?: number;
      message?: string;
    } = {};
    try {
      const cleaned = raw.replace(/```json\s*|\s*```/g, '').trim();
      analysis = JSON.parse(cleaned);
    } catch {
      analysis = { sceneDescription: 'unclear', posture: 'unclear', emotion: 'unknown', message: '' };
    }

    const list = meeting.metricsByParticipant.get(participantEmail) ?? [];
    const metric: ParticipantMetric = { timestamp };
    if (analysis.postureScore !== undefined) metric.postureScore = analysis.postureScore;
    if (analysis.focusScore !== undefined) metric.focusScore = analysis.focusScore;
    if (analysis.emotion !== undefined) metric.emotion = analysis.emotion;
    if (analysis.emotionConfidence !== undefined) metric.emotionProbability = analysis.emotionConfidence;
    if (analysis.sceneDescription) metric.sceneDescription = analysis.sceneDescription;
    const prev = list.length > 0 ? list[list.length - 1]! : null;
    list.push(metric);
    meeting.metricsByParticipant.set(participantEmail, list);
    const prevPostureBad = prev && (prev.postureScore ?? 1) < 0.5;
    const prevEmotionBad =
      prev?.emotion &&
      EMOTIONS_NEEDING_SUPPORT.some((e) => String(prev.emotion).toLowerCase().includes(e));

    const emotion = analysis.emotion ? String(analysis.emotion).toLowerCase().trim() : '';
    const emotionConf = analysis.emotionConfidence ?? 0;
    const emotionNeedsSupport =
      emotion &&
      emotionConf >= EMOTION_ALERT_PROBABILITY_THRESHOLD &&
      EMOTIONS_NEEDING_SUPPORT.some((e) => emotion.includes(e));
    if (emotionNeedsSupport && !prevEmotionBad) {
      const msg = await generateWellnessQuestion('emotion', {
        posture: analysis.posture,
        emotion: analysis.emotion,
      });
      maybeCreateAlert(meetingId, participantEmail, 'emotion', msg);
    }

    const postureBad = analysis.postureScore !== undefined && analysis.postureScore < 0.5;
    if (postureBad && !prevPostureBad) {
      const postureMsg = await generateWellnessQuestion('posture', {
        posture: analysis.posture,
        emotion: analysis.emotion,
      });
      maybeCreateAlert(meetingId, participantEmail, 'posture', postureMsg);
    }

    res.json({ ok: true, analysis });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('analyze-frame error', err);
    res.status(500).json({
      error: 'Failed to analyze frame',
      detail: msg,
    });
  }
});

app.get('/api/meeting/vitals', (req, res) => {
  const meetingId = String(req.query.meetingId ?? '');
  const participantEmail = String(req.query.participantEmail ?? '');
  if (!meetingId || !participantEmail) {
    return res.status(400).json({ error: 'meetingId and participantEmail required' });
  }
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.json({ latestPostureScore: null, latestFocusScore: null, latestEmotion: null });

  const metrics = meeting.metricsByParticipant.get(participantEmail) ?? [];
  const withPosture = metrics.filter((m) => m.postureScore != null);
  const withFocus = metrics.filter((m) => m.focusScore != null);
  const withEmotion = metrics.filter((m) => m.emotion != null);

  const latestPostureScore = withPosture.length > 0 ? withPosture[withPosture.length - 1].postureScore ?? null : null;
  const latestFocusScore = withFocus.length > 0 ? withFocus[withFocus.length - 1].focusScore ?? null : null;
  const latestEmotion = withEmotion.length > 0 ? withEmotion[withEmotion.length - 1].emotion ?? null : null;

  res.json({
    latestPostureScore,
    latestFocusScore,
    latestEmotion,
  });
});

app.get('/api/meeting/alerts', (req, res) => {
  const meetingId = String(req.query.meetingId ?? '');
  const participantEmail = String(req.query.participantEmail ?? '');
  if (!meetingId || !participantEmail) {
    return res.status(400).json({ error: 'meetingId and participantEmail required' });
  }
  const alerts = pendingAlerts.filter(
    (a) =>
      a.meetingId === meetingId &&
      a.participantEmail === participantEmail &&
      !acknowledgedAlertIds.has(a.id),
  );
  res.json({ alerts });
});

app.post('/api/meeting/alerts/ack', (req, res) => {
  const parsed = z.object({ alertIds: z.array(z.string()) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  for (const id of parsed.data.alertIds) {
    acknowledgedAlertIds.add(id);
  }
  res.json({ ok: true });
});

const testAlertSchema = z.object({
  meetingId: z.string(),
  participantEmail: z.string().email(),
});

app.post('/api/meeting/test-alert', (req, res) => {
  const parsed = testAlertSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId, participantEmail } = parsed.data;
  const id = `test-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  pendingAlerts.push({
    id,
    meetingId,
    participantEmail,
    type: 'focus',
    message: '[MyZen] This is a test alert. MyZen is working.',
    timestamp: Date.now(),
  });
  res.json({ ok: true });
});

app.get('/api/meeting/session-summary', async (req, res) => {
  const meetingId = String(req.query.meetingId ?? '');
  const participantEmail = String(req.query.participantEmail ?? '');
  if (!meetingId || !participantEmail) return res.status(400).json({ error: 'meetingId and participantEmail required' });
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Unknown meeting' });

  const metrics = meeting.metricsByParticipant.get(participantEmail) ?? [];
  const postureScores = metrics.filter((m) => m.postureScore != null).map((m) => m.postureScore!);
  const focusScores = metrics.filter((m) => m.focusScore != null).map((m) => m.focusScore!);
  const emotions = metrics.filter((m) => m.emotion).map((m) => m.emotion!);
  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const pctBelow = (arr: number[], thresh: number) => (arr.length ? (arr.filter((v) => v < thresh).length / arr.length) * 100 : 0);
  const emotionCounts: Record<string, number> = {};
  for (const e of emotions) {
    emotionCounts[e] = (emotionCounts[e] ?? 0) + 1;
  }
  const topEmotions = Object.entries(emotionCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([e, c]) => `${e} (${c})`)
    .join(', ');

  const stats = {
    posture: postureScores.length
      ? { avg: Math.round(avg(postureScores)! * 100) / 100, pctBelow50: Math.round(pctBelow(postureScores, 0.5)) }
      : null,
    focus: focusScores.length ? { avg: Math.round(avg(focusScores)! * 100) / 100 } : null,
    emotions: topEmotions || null,
    sampleCount: metrics.length,
    duration: metrics.length >= 2
      ? Math.round((Math.max(...metrics.map((m) => m.timestamp)) - Math.min(...metrics.map((m) => m.timestamp))) / 60000)
      : 0,
  };

  const sceneDescriptions = metrics
    .filter((m) => m.sceneDescription && m.sceneDescription !== 'unclear')
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((m) => m.sceneDescription)
    .filter((s, i, arr) => s !== arr[i - 1]);
  const sceneText = sceneDescriptions.slice(0, 40).join('\n');

  const transcriptText = meeting.transcript
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((t) => `${t.speaker}: ${t.text}`)
    .join('\n');

  try {
    const healthCtx = [
      stats.posture ? `Posture: avg ${stats.posture.avg * 100}% good` : '',
      stats.focus ? `Focus: avg ${stats.focus.avg * 100}%` : '',
      stats.emotions ? `Emotions: ${stats.emotions}` : '',
      stats.duration ? `Duration: ~${stats.duration} min` : '',
    ]
      .filter(Boolean)
      .join('. ');

    const contentSource = sceneText.trim()
      ? `Screenshots from the meeting (chronological order—what was visible on screen):
${sceneText}`
      : transcriptText.trim()
        ? `Transcript: ${transcriptText}`
        : '';

    const fullPrompt =
      contentSource || healthCtx
        ? `Summarize this meeting in two parts based on what actually happened:

1. MEETING CONTENT (main focus): Based on the screenshots/transcript below, what was discussed, presented, reviewed, or covered? Key topics, slides, shared content, decisions, action items. 3–5 bullet points describing what actually happened.
2. WELLNESS NOTES (brief): ${healthCtx || 'N/A'} One short sentence.

${contentSource || 'No content data.'}`
        : '';

    const summary =
      fullPrompt && OPENAI_API_KEY
        ? await runOpenAIPrompt(
            'Summarize meetings based on what actually happened (screenshots describe what was on screen). Part 1: meeting content. Part 2: brief wellness. Be concise.',
            fullPrompt,
          )
        : fullPrompt || 'No data yet. Join a meeting with MyZen to capture screenshots.';

    return res.json({ summary, stats });
  } catch (err) {
    console.error(err);
    return res.json({ summary: 'Could not generate AI summary. Raw stats: ' + JSON.stringify(stats, null, 2), stats });
  }
});

app.get('/api/meeting/transcript-summary', async (req, res) => {
  const meetingId = String(req.query.meetingId ?? '');
  if (!meetingId) return res.status(400).json({ error: 'meetingId required' });
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Unknown meeting' });
  const transcriptText = meeting.transcript
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((t) => `${new Date(t.timestamp).toISOString()} - ${t.speaker}: ${t.text}`)
    .join('\n');
  if (!transcriptText.trim()) {
    return res.json({ summary: '[MyZen] No transcript yet. Enable live captions and speak to build a summary.' });
  }
  try {
    const summary = await runOpenAIPrompt(
      'You are a lecture assistant. Summarize the transcript in 3–5 brief bullet points for participants following along. Be concise.',
      `TRANSCRIPT:\n${transcriptText}`,
    );
    res.json({ summary: `[MyZen] 📝 Live summary:\n\n${summary}` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to generate transcript summary' });
  }
});

const MAX_RETRIES = 3;

function parseRetryAfterMs(err: unknown): number | null {
  if (err && typeof err === 'object' && 'headers' in err) {
    const headers = (err as { headers?: Record<string, string> | Headers }).headers;
    if (headers) {
      const get = (k: string) =>
        typeof headers.get === 'function'
          ? (headers as Headers).get(k)
          : (headers as Record<string, string>)[k] ?? (headers as Record<string, string>)[k.toLowerCase()];
      const retryMs = get('retry-after-ms') ?? get('Retry-After-Ms');
      if (retryMs) {
        const ms = parseFloat(retryMs);
        if (!Number.isNaN(ms)) return Math.min(ms, 60_000);
      }
      const retrySec = get('retry-after') ?? get('Retry-After');
      if (retrySec) {
        const sec = parseFloat(retrySec);
        if (!Number.isNaN(sec)) return Math.min(sec * 1000, 60_000);
      }
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/try\s+after\s+(\d+)\s*ms/i) ?? msg.match(/retry[\s\-]?after[\s\-]?(\d+)\s*ms/i);
  if (m) return Math.min(parseInt(m[1], 10), 60_000);
  // Token-per-minute limits need longer wait - 60s for TPM reset
  if (/tokens\s+per\s+min|TPM|rate\s+limit.*tokens/i.test(msg)) return 60_000;
  return null;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const isRateLimit = err instanceof RateLimitError || (err && typeof err === 'object' && (err as { status?: number }).status === 429);
      if (!isRateLimit || attempt >= MAX_RETRIES - 1) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const waitMs = parseRetryAfterMs(err) ?? (/TPM|tokens\s+per\s+min/i.test(msg) ? 60_000 : 500 * Math.pow(2, attempt));
      console.warn(`Rate limited, retrying after ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function runOpenAIWithImage(
  prompt: string,
  imageBase64: string,
  mimeType: string = 'image/jpeg',
): Promise<string> {
  if (!OPENAI_API_KEY) {
    return JSON.stringify({ posture: 'unknown', emotion: 'unknown', message: 'OpenAI not configured.' });
  }
  return withRetry(async () => {
  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${imageBase64}` },
          },
          { type: 'text', text: prompt },
        ],
      },
    ],
    max_tokens: 500,
  });
  const text = completion.choices[0]?.message?.content ?? '';
  return text;
  });
}

async function runOpenAIPrompt(systemPrompt: string, userContent: string) {
  if (!OPENAI_API_KEY) {
    return 'OpenAI is not configured (missing OPENAI_API_KEY).';
  }
  return withRetry(async () => {
  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    max_tokens: 1000,
  });
  const text = completion.choices[0]?.message?.content ?? '';
  return text;
  });
}

app.post('/api/meeting/qa', async (req, res) => {
  const parsed = qaSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId, question, screenshotBase64 } = parsed.data;
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Unknown meeting' });

  const transcriptText = meeting.transcript
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((t) => `${new Date(t.timestamp).toISOString()} - ${t.speaker}: ${t.text}`)
    .join('\n');

  try {
    let answer: string;
    if (screenshotBase64 && screenshotBase64.length > 100) {
      const prompt = `You are a helpful teaching assistant in a live lecture. Use the meeting screenshot and transcript to answer the participant question clearly and concisely. Reference what you see on screen if relevant.

TRANSCRIPT:
${transcriptText || '(No transcript yet.)'}

QUESTION: ${question}`;
      answer = await runOpenAIWithImage(prompt, screenshotBase64, 'image/jpeg');
    } else {
      answer = await runOpenAIPrompt(
        'You are a helpful teaching assistant in a live lecture. Use the transcript to answer the participant question clearly and concisely.',
        `TRANSCRIPT:\n${transcriptText}\n\nQUESTION:\n${question}`,
      );
    }
    res.json({ answer });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('QA error', err);
    const isRateLimit = /429|rate limit|quota|tokens per min|TPM/i.test(msg);
    res.status(500).json({
      error: 'Failed to call OpenAI for QA',
      detail: isRateLimit
        ? 'Rate limit reached. Wait ~1 minute and try again.'
        : msg,
    });
  }
});

function computeFocusSummary(meeting: MeetingState) {
  const issues: string[] = [];
  for (const [participant, metrics] of meeting.metricsByParticipant) {
    if (!metrics.length) continue;
    const avgFocus =
      metrics.reduce((acc, m) => acc + (m.focusScore ?? 0), 0) /
      metrics.filter((m) => m.focusScore !== undefined).length || 0;
    if (avgFocus < 0.4) {
      issues.push(`${participant} had low average focus (${(avgFocus * 100).toFixed(0)}%).`);
    }
  }
  return issues;
}

async function buildMeetingSummary(meeting: MeetingState) {
  const transcriptText = meeting.transcript
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((t) => `${new Date(t.timestamp).toISOString()} - ${t.speaker}: ${t.text}`)
    .join('\n');

  const healthTextLines: string[] = [];
  for (const [participant, metrics] of meeting.metricsByParticipant) {
    if (!metrics.length) continue;
    const focusValues = metrics
      .map((m) => m.focusScore)
      .filter((v): v is number => v !== undefined);
    const avgFocus =
      focusValues.reduce((acc, v) => acc + v, 0) / (focusValues.length || 1);

    healthTextLines.push(
      `Participant ${participant}: avg focus ${(avgFocus * 100).toFixed(0)}%.`,
    );
  }

  const healthText = healthTextLines.join('\n') || 'No health metrics collected.';

  const struggles = computeFocusSummary(meeting).join('\n') || 'No clear struggle points detected.';

  const prompt = `You are summarizing a live lecture/meeting.

TRANSCRIPT:
${transcriptText}

AGGREGATED HEALTH + FOCUS METRICS:
${healthText}

STRUGGLE POINTS:
${struggles}

Write for the meeting host:
- A concise summary (5-8 bullet points)
- Key moments where participants struggled or focus dropped
- Overall engagement and wellbeing assessment
- Concrete action items for the host and for participants
`;

  const summary = await runOpenAIPrompt(
    'You are an expert teaching coach and wellbeing assistant.',
    prompt,
  );

  return { summary, healthText, struggles };
}

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.example.com',
  port: Number(process.env.SMTP_PORT || 587),
  secure: false,
  auth: {
    user: process.env.SMTP_USER || 'user@example.com',
    pass: process.env.SMTP_PASS || 'password',
  },
});

async function sendEmail(to: string, subject: string, text: string) {
  try {
    if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.example.com') {
      console.log('Email stub:', { to, subject, text: text.slice(0, 200) + '...' });
      return;
    }
    await transporter.sendMail({
      from: process.env.SMTP_FROM || 'meet-bot@example.com',
      to,
      subject,
      text,
    });
  } catch (err) {
    console.error('Failed to send email', err);
  }
}

app.post('/api/meeting/summary', async (req, res) => {
  const parsed = summarySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error);
  const { meetingId } = parsed.data;
  const meeting = meetings.get(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Unknown meeting' });

  try {
    const { summary, healthText, struggles } = await buildMeetingSummary(meeting);
    const text = `Meeting ID: ${meeting.id}

Health & Focus Overview:
${healthText}

Struggle Highlights:
${struggles}

AI-Generated Summary & Action Items:
${summary}
`;

    await sendEmail(meeting.hostEmail, `Meeting summary for ${meeting.id}`, text);
    res.json({ ok: true, summary: text });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to generate summary' });
  }
});

function tryListen(port: number) {
  const server = app.listen(port, () => {
    console.log(`Backend listening on http://localhost:${port}`);
    console.log('  POST /api/meeting/analyze-frame ready');
    if (port !== PORT) {
      console.log(`  (Port ${PORT} was in use. Using ${port}. Set Backend URL to http://localhost:${port})`);
    }
    const wss = new WebSocketServer({ server });
    wss.on('connection', (socket) => {
      socket.on('message', (data) => {
        try {
          const payload = JSON.parse(data.toString());
          if (payload.type === 'checkin') {
            console.log('Received participant checkin', payload);
          }
        } catch (err) {
          console.error('Invalid WS message', err);
        }
      });
    });
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && port === PORT) {
      console.warn(`Port ${PORT} in use. Trying ${PORT + 1}...`);
      tryListen(PORT + 1);
    } else {
      throw err;
    }
  });
}

tryListen(PORT);

