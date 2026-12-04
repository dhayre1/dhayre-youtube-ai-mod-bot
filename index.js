require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { google } = require('googleapis');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 8080;
const CONFIG_FILE = path.join(__dirname, 'bot-config.json');
const STARTED_AT = Date.now();
const MAX_LOGS = 250;

// -------------------- YouTube OAuth2 Client --------------------
function getRedirectUri(req) {
  if (process.env.YOUTUBE_REDIRECT_URI) return process.env.YOUTUBE_REDIRECT_URI;
  if (req) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    return `${proto}://${host}/auth/youtube/callback`;
  }
  return `http://localhost:${PORT}/auth/youtube/callback`;
}

const oauth2Client = new google.auth.OAuth2(
  process.env.YOUTUBE_CLIENT_ID || '',
  process.env.YOUTUBE_CLIENT_SECRET || '',
  process.env.YOUTUBE_REDIRECT_URI || `http://localhost:${PORT}/auth/youtube/callback`
);

if (process.env.YOUTUBE_REFRESH_TOKEN) {
  oauth2Client.setCredentials({ refresh_token: process.env.YOUTUBE_REFRESH_TOKEN });
}

const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

// -------------------- Default Config & Persistence --------------------
const defaultConfig = {
  lastVideoInput: '',
  autoWatchEnabled: true,
  autoWatchChannel: process.env.YOUTUBE_WATCH_CHANNEL || '', // e.g. @Siscallingff or UC...
  aiEnabled: true,
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
  actionMode: 'timeout_and_delete', // timeout_and_delete | timeout_only | delete_only | dry_run
  timeoutSeconds: 300,
  minConfidence: 0.75,
  floodLimit: 4,
  sendWarningInChat: false,
  whitelist: [],
  customRules:
    'Flag spam, repeated gibberish, self-promotion (sub4sub, check my channel), suspicious/phishing links, fake diamond/redeem code scams, hate speech, and severe abuse in English, Hindi, or Hinglish. Allow normal gaming hype (OP, GG, headshot, clutch, bro, LOL, emojis).',
  scheduledMessages: [
    {
      id: 'msg-welcome-1',
      text: 'Welcome to the stream! Drop a like, subscribe, and keep the chat clean & respectful!',
      intervalSeconds: 300,
      enabled: false,
      lastSentAt: 0
    }
  ],
  streamlabs: {
    enabled: false,
    channel: process.env.STREAMLABS_CHANNEL || '',
    accessToken: process.env.STREAMLABS_ACCESS_TOKEN || '',
    triggers: ['!points', '!pts'],
    currencyName: 'Points',
    replyCooldownSeconds: 15,
    replyTemplate: '@{user}, you currently have {points} {currency}!'
  }
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return {
        ...defaultConfig,
        ...raw,
        streamlabs: { ...defaultConfig.streamlabs, ...(raw.streamlabs || {}) }
      };
    }
  } catch (err) {
    console.error('Failed to load config:', err.message);
  }
  return { ...defaultConfig, streamlabs: { ...defaultConfig.streamlabs } };
}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not persist config to disk:', err.message);
  }
}

let config = loadConfig();

// -------------------- Runtime State --------------------
const state = {
  oauthConnected: Boolean(process.env.YOUTUBE_REFRESH_TOKEN),
  botChannelId: null,
  botChannelTitle: null,
  active: false,
  videoId: null,
  liveChatId: null,
  streamTitle: null,
  streamChannel: null,
  nextPageToken: null,
  pollTimer: null,
  pollingIntervalMs: 5000,
  initialSyncDone: false,
  lastPollAt: null,
  lastLiveCheckAt: null,
  lastError: null,
  consecutivePollErrors: 0,
  stats: {
    messagesScanned: 0,
    autoMessagesSent: 0,
    timeoutsIssued: 0,
    messagesDeleted: 0,
    aiCalls: 0,
    floodBlocks: 0,
    pointsReplies: 0
  },
  logs: [],
  userMessageHistory: new Map(),
  pointsCooldowns: new Map(),
  syncedPointsCache: {}
};

function addLog(type, title, details = {}) {
  const entry = {
    id: crypto.randomBytes(4).toString('hex'),
    timestamp: new Date().toISOString(),
    type, // 'system' | 'chat' | 'mod' | 'auto_msg' | 'points' | 'error'
    title,
    ...details
  };
  state.logs.unshift(entry);
  if (state.logs.length > MAX_LOGS) {
    state.logs.length = MAX_LOGS;
  }
  console.log(`[${entry.type.toUpperCase()}] ${title}`, details.message ? `- ${details.message}` : '');
  return entry;
}

// -------------------- Optional Dashboard Password Middleware --------------------
function requireAuth(req, res, next) {
  const pass = process.env.DASHBOARD_PASSWORD;
  if (!pass) return next();
  const provided = req.headers['x-dashboard-password'] || req.query.key;
  if (provided === pass) return next();
  return res.status(401).json({ error: 'Unauthorized: invalid dashboard password' });
}

// -------------------- Helper Functions --------------------
function extractVideoId(input) {
  if (!input) return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const patterns = [
    /[?&]v=([a-zA-Z0-9_-]{11})/,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/live\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/
  ];
  for (const regex of patterns) {
    const match = trimmed.match(regex);
    if (match && match[1]) return match[1];
  }
  return null;
}

function buildChannelLiveUrl(channelInput) {
  if (!channelInput) return null;
  const raw = channelInput.trim().replace(/\/+$/, '');
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    return raw.endsWith('/live') ? raw : `${raw}/live`;
  }
  if (raw.startsWith('UC') && raw.length >= 20) {
    return `https://www.youtube.com/channel/${raw}/live`;
  }
  const handle = raw.startsWith('@') ? raw : `@${raw}`;
  return `https://www.youtube.com/${handle}/live`;
}

// Zero-quota check: detects if a YouTube channel is currently live without using YouTube API quota
async function detectChannelLiveVideo(channelInput) {
  const liveUrl = buildChannelLiveUrl(channelInput);
  if (!liveUrl) return { isLive: false, reason: 'No channel configured' };

  const res = await fetch(liveUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
  const html = await res.text();
  const isLiveNow = /"isLiveNow"\s*:\s*true/.test(html);
  if (!isLiveNow) {
    return { isLive: false, liveUrl };
  }

  let videoId = null;
  const canonicalMatch = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})"/);
  if (canonicalMatch) videoId = canonicalMatch[1];
  if (!videoId) {
    const vidMatch = html.match(/"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/);
    if (vidMatch) videoId = vidMatch[1];
  }

  return { isLive: Boolean(videoId), videoId, liveUrl };
}

async function fetchBotIdentity() {
  try {
    const res = await youtube.channels.list({ part: ['snippet'], mine: true });
    const ch = res.data.items && res.data.items[0];
    if (ch) {
      state.botChannelId = ch.id;
      state.botChannelTitle = ch.snippet.title;
      state.oauthConnected = true;
      addLog('system', `Authenticated as YouTube account: ${ch.snippet.title}`);
    }
  } catch (err) {
    addLog('error', `Could not verify YouTube account identity: ${err.message}`);
  }
}

async function connectToVideoId(videoId, sourceLabel = 'manual') {
  if (!state.oauthConnected) {
    throw new Error('Connect your YouTube Moderator account first.');
  }

  const vRes = await youtube.videos.list({
    part: ['liveStreamingDetails', 'snippet'],
    id: [videoId]
  });

  const video = vRes.data.items && vRes.data.items[0];
  if (!video) throw new Error('YouTube video not found.');

  const activeLiveChatId = video.liveStreamingDetails?.activeLiveChatId;
  if (!activeLiveChatId) {
    throw new Error('This video does not have an active live chat right now.');
  }

  if (state.pollTimer) clearTimeout(state.pollTimer);

  state.active = true;
  state.videoId = videoId;
  state.liveChatId = activeLiveChatId;
  state.streamTitle = video.snippet?.title || 'Live Stream';
  state.streamChannel = video.snippet?.channelTitle || '';
  state.nextPageToken = null;
  state.initialSyncDone = false;
  state.lastError = null;
  state.consecutivePollErrors = 0;

  const now = Date.now();
  config.scheduledMessages.forEach((m) => {
    m.lastSentAt = now;
  });
  saveConfig();

  addLog('system', `Auto-connected (${sourceLabel}) to live stream: ${state.streamTitle}`, {
    message: `Channel: ${state.streamChannel} | Video ID: ${videoId}`
  });

  pollLiveChat();

  return {
    videoId,
    liveChatId: activeLiveChatId,
    streamTitle: state.streamTitle,
    streamChannel: state.streamChannel
  };
}

function stopBot(reason = 'Stopped by moderator') {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
  const wasActive = state.active;
  state.active = false;
  state.liveChatId = null;
  state.nextPageToken = null;
  state.initialSyncDone = false;
  state.consecutivePollErrors = 0;
  if (wasActive) {
    addLog('system', `Bot turned OFF: ${reason}`);
  }
}

async function sendLiveChatMessage(text) {
  if (!state.liveChatId) throw new Error('Not connected to an active live chat');
  const safeText = String(text || '').trim().slice(0, 200);
  if (!safeText) throw new Error('Message cannot be empty');

  await youtube.liveChatMessages.insert({
    part: ['snippet'],
    requestBody: {
      snippet: {
        liveChatId: state.liveChatId,
        type: 'textMessageEvent',
        textMessageDetails: {
          messageText: safeText
        }
      }
    }
  });
  return safeText;
}

async function timeoutUser(channelId, displayName, durationSeconds) {
  if (!state.liveChatId) throw new Error('Not connected to an active live chat');
  const seconds = Math.max(10, Math.min(86400, Number(durationSeconds) || 300));
  await youtube.liveChatBans.insert({
    part: ['snippet'],
    requestBody: {
      snippet: {
        liveChatId: state.liveChatId,
        type: 'temporary',
        banDurationSeconds: seconds,
        bannedUserDetails: {
          channelId
        }
      }
    }
  });
  state.stats.timeoutsIssued += 1;
  return seconds;
}

async function deleteChatMessage(messageId) {
  await youtube.liveChatMessages.delete({ id: messageId });
  state.stats.messagesDeleted += 1;
}

// -------------------- Streamlabs Loyalty Points Lookup --------------------
async function fetchStreamlabsPoints(username) {
  const sl = config.streamlabs || {};
  const token = sl.accessToken || process.env.STREAMLABS_ACCESS_TOKEN;
  const channel = sl.channel || process.env.STREAMLABS_CHANNEL;

  if (!token || !channel) {
    throw new Error('Streamlabs Access Token and Channel Name are not linked yet.');
  }

  const url = new URL('https://streamlabs.com/api/v2.0/points');
  url.searchParams.set('username', username);
  url.searchParams.set('channel', channel);

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    }
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Streamlabs API (${response.status}): ${errText.slice(0, 140)}`);
  }

  const data = await response.json();
  const points = typeof data.points === 'number' ? data.points : Number(data.points || 0);

  state.syncedPointsCache[username.toLowerCase()] = {
    username,
    points,
    syncedAt: new Date().toISOString()
  };

  return { username, points, raw: data };
}

async function handlePointsRequest(authorName, authorChannelId, messageText) {
  const sl = config.streamlabs || {};
  if (!sl.enabled) return false;

  const trimmed = messageText.trim().toLowerCase();
  const triggers = (sl.triggers || ['!points', '!pts']).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  const matched = triggers.some((trig) => trimmed === trig || trimmed.startsWith(trig + ' '));
  if (!matched) return false;

  const now = Date.now();
  const cooldownMs = Math.max(5, Number(sl.replyCooldownSeconds || 15)) * 1000;
  const lastReply = state.pointsCooldowns.get(authorChannelId) || 0;
  if (now - lastReply < cooldownMs) return true;
  state.pointsCooldowns.set(authorChannelId, now);

  try {
    const { points } = await fetchStreamlabsPoints(authorName);
    const template = sl.replyTemplate || '@{user}, you currently have {points} {currency}!';
    const reply = template
      .replace(/\{user\}/gi, authorName)
      .replace(/\{points\}/gi, String(points))
      .replace(/\{currency\}/gi, sl.currencyName || 'Points');

    await sendLiveChatMessage(reply);
    state.stats.pointsReplies += 1;
    addLog('points', `Replied to ${authorName} (${points} ${sl.currencyName || 'Points'})`, {
      message: reply
    });
  } catch (err) {
    addLog('error', `Streamlabs points lookup failed for ${authorName}: ${err.message}`);
  }
  return true;
}

// -------------------- Local Flood Detector --------------------
function checkLocalFlood(channelId, text) {
  const now = Date.now();
  const normalized = text.trim().toLowerCase();
  const history = state.userMessageHistory.get(channelId) || [];
  const recent = history.filter((item) => now - item.ts < 15000);
  recent.push({ text: normalized, ts: now });
  state.userMessageHistory.set(channelId, recent);

  if (recent.length >= Number(config.floodLimit || 4)) {
    return {
      isSpam: true,
      severity: 'high',
      category: 'flood_spam',
      reason: `Sent ${recent.length} messages within 15 seconds`,
      confidence: 0.99,
      source: 'local_flood'
    };
  }

  const sameCount = recent.filter((item) => item.text === normalized && normalized.length >= 4).length;
  if (sameCount >= 3) {
    return {
      isSpam: true,
      severity: 'high',
      category: 'repeat_spam',
      reason: 'Repeated the exact same message 3 times rapidly',
      confidence: 0.98,
      source: 'local_flood'
    };
  }

  return null;
}

// -------------------- Google Gemini Free-Tier AI Classifier --------------------
async function analyzeMessageWithGemini(authorName, messageText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return {
      isSpam: false,
      severity: 'low',
      category: 'none',
      reason: 'GEMINI_API_KEY is not configured',
      confidence: 0,
      source: 'disabled'
    };
  }

  state.stats.aiCalls += 1;
  const model = config.geminiModel || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const promptText = [
    'You are an AI live-stream chat moderator for a YouTube gaming channel.',
    'Evaluate the chat message against the moderation rules and respond ONLY with a valid JSON object matching this schema:',
    '{"isSpam": boolean, "severity": "low"|"medium"|"high", "category": "clean"|"spam"|"self_promo"|"scam_link"|"toxicity"|"hate_speech"|"flood", "reason": "short 5-12 word explanation", "confidence": number between 0 and 1}',
    `Moderation Rules: ${config.customRules}`,
    `Author: ${authorName}`,
    `Message: ${messageText}`
  ].join('\n');

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 160,
        responseMimeType: 'application/json'
      }
    })
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Gemini API (${res.status}): ${errBody.slice(0, 160)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned);

  return {
    isSpam: Boolean(parsed.isSpam),
    severity: parsed.severity || 'low',
    category: parsed.category || 'clean',
    reason: parsed.reason || 'No reason provided',
    confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
    source: 'gemini'
  };
}

// -------------------- Process Single Chat Message --------------------
async function handleChatMessage(item) {
  const snippet = item.snippet || {};
  const author = item.authorDetails || {};
  if (snippet.type !== 'textMessageEvent') return;

  const messageId = item.id;
  const messageText = snippet.displayMessage || snippet.textMessageDetails?.messageText || '';
  const authorName = author.displayName || 'Unknown';
  const authorChannelId = author.channelId;

  state.stats.messagesScanned += 1;

  addLog('chat', authorName, {
    authorChannelId,
    messageId,
    message: messageText,
    isMod: Boolean(author.isChatModerator),
    isOwner: Boolean(author.isChatOwner)
  });

  if (state.botChannelId && authorChannelId === state.botChannelId) {
    return;
  }

  // Handle Streamlabs !points request before spam moderation
  const handledAsPoints = await handlePointsRequest(authorName, authorChannelId, messageText);
  if (handledAsPoints) return;

  if (!config.aiEnabled || author.isChatOwner || author.isChatModerator) {
    return;
  }

  const whitelistLower = (config.whitelist || []).map((w) => String(w).trim().toLowerCase()).filter(Boolean);
  if (whitelistLower.includes(authorName.toLowerCase())) {
    return;
  }

  try {
    let verdict = checkLocalFlood(authorChannelId, messageText);
    if (verdict) {
      state.stats.floodBlocks += 1;
    } else if (process.env.GEMINI_API_KEY) {
      verdict = await analyzeMessageWithGemini(authorName, messageText);
    }

    if (!verdict || !verdict.isSpam || verdict.confidence < Number(config.minConfidence || 0.75)) {
      return;
    }

    const mode = config.actionMode || 'timeout_and_delete';
    const actionsTaken = [];

    if (mode === 'dry_run') {
      actionsTaken.push(`DRY RUN (would timeout ${config.timeoutSeconds}s)`);
    } else {
      if (mode === 'timeout_and_delete' || mode === 'delete_only') {
        try {
          await deleteChatMessage(messageId);
          actionsTaken.push('Deleted');
        } catch (delErr) {
          actionsTaken.push(`Delete failed: ${delErr.message}`);
        }
      }
      if (mode === 'timeout_and_delete' || mode === 'timeout_only') {
        try {
          const secs = await timeoutUser(authorChannelId, authorName, config.timeoutSeconds);
          actionsTaken.push(`Timed out ${secs}s`);
        } catch (banErr) {
          actionsTaken.push(`Timeout failed: ${banErr.message}`);
        }
      }
      if (config.sendWarningInChat) {
        try {
          await sendLiveChatMessage(`@${authorName} timed out for ${verdict.category}: ${verdict.reason}`);
        } catch (_) {}
      }
    }

    addLog('mod', `${authorName} — ${actionsTaken.join(' + ')}`, {
      authorChannelId,
      message: messageText,
      category: verdict.category,
      reason: verdict.reason,
      confidence: verdict.confidence,
      source: verdict.source
    });
  } catch (err) {
    addLog('error', `Gemini Moderation error for ${authorName}: ${err.message}`);
  }
}

// -------------------- Live Chat Polling Loop (With Auto-Stop on Stream End) --------------------
async function pollLiveChat() {
  if (!state.active || !state.liveChatId) return;

  try {
    const res = await youtube.liveChatMessages.list({
      liveChatId: state.liveChatId,
      part: ['snippet', 'authorDetails'],
      pageToken: state.nextPageToken || undefined
    });

    state.lastPollAt = new Date().toISOString();
    state.lastError = null;
    state.consecutivePollErrors = 0;

    // If YouTube reports the chat is offline/ended, turn off automatically
    if (res.data.offlineAt) {
      stopBot('Live stream ended (chat offline)');
      return;
    }

    state.nextPageToken = res.data.nextPageToken || state.nextPageToken;
    state.pollingIntervalMs = Math.max(res.data.pollingIntervalMillis || 5000, 4000);

    const items = res.data.items || [];

    if (!state.initialSyncDone) {
      state.initialSyncDone = true;
      addLog('system', `Live chat synced (skipped ${items.length} older messages). Now monitoring live chat.`);
    } else {
      for (const item of items) {
        await handleChatMessage(item);
      }
    }
  } catch (err) {
    const msg = String(err.message || '');
    state.lastError = msg;
    state.consecutivePollErrors += 1;

    // Auto-stop immediately when live chat ends
    if (/liveChatEnded|liveChatNotFound|disabled|403|404/i.test(msg)) {
      stopBot(`Live stream ended (${msg.slice(0, 80)})`);
      return;
    }

    addLog('error', `Chat polling error: ${msg}`);
    if (state.consecutivePollErrors >= 5) {
      stopBot('Too many consecutive chat errors — assuming stream ended');
      return;
    }
    state.pollingIntervalMs = 10000;
  }

  if (state.active) {
    state.pollTimer = setTimeout(pollLiveChat, state.pollingIntervalMs);
  }
}

// -------------------- Auto-Interval Message Scheduler --------------------
setInterval(async () => {
  if (!state.active || !state.liveChatId) return;
  const now = Date.now();

  for (const msg of config.scheduledMessages) {
    if (!msg.enabled || !msg.text || !msg.intervalSeconds) continue;
    const intervalMs = Math.max(15, Number(msg.intervalSeconds)) * 1000;
    if (!msg.lastSentAt) {
      msg.lastSentAt = now;
      continue;
    }
    if (now - msg.lastSentAt >= intervalMs) {
      msg.lastSentAt = now;
      try {
        const sent = await sendLiveChatMessage(msg.text);
        state.stats.autoMessagesSent += 1;
        addLog('auto_msg', `Sent interval message (every ${msg.intervalSeconds}s)`, { message: sent });
      } catch (err) {
        addLog('error', `Failed to send interval message: ${err.message}`);
      }
    }
  }
}, 1000);

// Auto-Watch check every 60s while container is awake
async function runAutoWatchCheck(triggerSource = 'watchdog') {
  state.lastLiveCheckAt = new Date().toISOString();
  if (!config.autoWatchEnabled || !config.autoWatchChannel) {
    return { checked: false, live: state.active, reason: 'Auto-watch disabled or no channel set' };
  }

  if (state.active) {
    return { checked: true, live: true, active: true, videoId: state.videoId, streamTitle: state.streamTitle };
  }

  if (!state.oauthConnected) {
    return { checked: true, live: false, reason: 'YouTube Moderator account not connected yet' };
  }

  try {
    const check = await detectChannelLiveVideo(config.autoWatchChannel);
    if (check.isLive && check.videoId) {
      const info = await connectToVideoId(check.videoId, triggerSource);
      return { checked: true, live: true, started: true, ...info };
    }
    return { checked: true, live: false, active: false, message: 'Channel is offline — staying idle' };
  } catch (err) {
    addLog('error', `Auto-watch check failed: ${err.message}`);
    return { checked: true, live: false, error: err.message };
  }
}

setInterval(() => {
  if (config.autoWatchEnabled && config.autoWatchChannel && !state.active && state.oauthConnected) {
    runAutoWatchCheck('interval-watchdog');
  }
}, 60000);

setInterval(() => {
  const cutoff = Date.now() - 60000;
  for (const [key, list] of state.userMessageHistory.entries()) {
    const filtered = list.filter((i) => i.ts > cutoff);
    if (filtered.length === 0) state.userMessageHistory.delete(key);
    else state.userMessageHistory.set(key, filtered);
  }
}, 120000);

// -------------------- Routes: Dashboard, Health & Auto-Live Trigger --------------------
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
    startedAt: new Date(STARTED_AT).toISOString(),
    botActive: state.active,
    oauthConnected: state.oauthConnected,
    streamTitle: state.streamTitle,
    timestamp: new Date().toISOString()
  });
});

// Ping this endpoint from cron-job.org (e.g., every 5 min during stream hours)
// Wakes the host, checks if channel is live (0 YouTube quota), starts bot if live, otherwise sleeps again
app.get('/api/check-live', async (req, res) => {
  const result = await runAutoWatchCheck('cron-trigger');
  res.json(result);
});

// -------------------- Routes: Built-in YouTube OAuth2 Flow --------------------
app.get('/auth/youtube', requireAuth, (req, res) => {
  if (!process.env.YOUTUBE_CLIENT_ID || !process.env.YOUTUBE_CLIENT_SECRET) {
    return res
      .status(400)
      .send('Missing YOUTUBE_CLIENT_ID or YOUTUBE_CLIENT_SECRET in environment variables.');
  }
  const redirectUri = getRedirectUri(req);
  oauth2Client.redirectUri = redirectUri;
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/youtube.force-ssl'],
    redirect_uri: redirectUri
  });
  res.redirect(authUrl);
});

app.get('/auth/youtube/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.status(400).send(`Google OAuth Error: ${error}`);
  if (!code) return res.status(400).send('Missing OAuth authorization code.');

  try {
    const redirectUri = getRedirectUri(req);
    const { tokens } = await oauth2Client.getToken({ code, redirect_uri: redirectUri });
    oauth2Client.setCredentials(tokens);
    state.oauthConnected = true;
    await fetchBotIdentity();

    const refreshToken =
      tokens.refresh_token ||
      '(Already authorized earlier — revoke access in Google Account if you need a new refresh token)';

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>YouTube Connected</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #080b14; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { max-width: 520px; width: 100%; background: #111827; border: 1px solid #1f2937; border-radius: 16px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.5); }
    h2 { margin-top: 0; color: #34d399; }
    .token-box { background: #030712; border: 1px solid #374151; border-radius: 10px; padding: 12px; word-break: break-all; font-family: monospace; font-size: 13px; color: #38bdf8; margin: 14px 0; }
    button, a { display: inline-block; padding: 10px 16px; border-radius: 10px; border: none; font-weight: 600; cursor: pointer; text-decoration: none; margin-right: 8px; margin-top: 8px; }
    .btn-copy { background: #6366f1; color: white; }
    .btn-home { background: #1f2937; color: #e2e8f0; }
  </style>
</head>
<body>
  <div class="card">
    <h2>YouTube Moderator Account Connected!</h2>
    <p>Logged in as: <strong>${state.botChannelTitle || 'YouTube Account'}</strong></p>
    <p>Copy this value and save it as <code>YOUTUBE_REFRESH_TOKEN</code> in your host's Environment Variables so your login stays saved after sleep/restarts:</p>
    <div class="token-box" id="tok">${refreshToken}</div>
    <button class="btn-copy" onclick="navigator.clipboard.writeText(document.getElementById('tok').innerText); this.innerText='Copied!';">Copy Refresh Token</button>
    <a class="btn-home" href="/">Back to Dashboard</a>
  </div>
</body>
</html>`);
  } catch (err) {
    addLog('error', `OAuth callback failed: ${err.message}`);
    res.status(500).send(`OAuth token exchange failed: ${err.message}`);
  }
});

// -------------------- Routes: Bot API --------------------
app.get('/api/status', requireAuth, (req, res) => {
  const safeConfig = {
    ...config,
    streamlabs: {
      ...config.streamlabs,
      hasToken: Boolean(config.streamlabs?.accessToken || process.env.STREAMLABS_ACCESS_TOKEN),
      accessToken: ''
    }
  };
  res.json({
    uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
    startedAt: new Date(STARTED_AT).toISOString(),
    oauthConnected: state.oauthConnected,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    passwordProtected: Boolean(process.env.DASHBOARD_PASSWORD),
    botChannelId: state.botChannelId,
    botChannelTitle: state.botChannelTitle,
    active: state.active,
    videoId: state.videoId,
    liveChatId: state.liveChatId,
    streamTitle: state.streamTitle,
    streamChannel: state.streamChannel,
    pollingIntervalMs: state.pollingIntervalMs,
    lastPollAt: state.lastPollAt,
    lastLiveCheckAt: state.lastLiveCheckAt,
    lastError: state.lastError,
    stats: state.stats,
    syncedPointsCache: Object.values(state.syncedPointsCache).slice(0, 20),
    config: safeConfig
  });
});

app.get('/api/logs', requireAuth, (req, res) => {
  const { type } = req.query;
  const filtered = type && type !== 'all' ? state.logs.filter((l) => l.type === type) : state.logs;
  res.json({ logs: filtered });
});

app.delete('/api/logs', requireAuth, (req, res) => {
  state.logs = [];
  addLog('system', 'Logs cleared by moderator');
  res.json({ ok: true });
});

app.post('/api/connect', requireAuth, async (req, res) => {
  try {
    const videoInput = req.body.videoInput || config.lastVideoInput;
    const videoId = extractVideoId(videoInput);
    if (!videoId) return res.status(400).json({ error: 'Invalid YouTube Live URL or Video ID.' });
    config.lastVideoInput = videoInput;
    const info = await connectToVideoId(videoId, 'manual');
    res.json({ ok: true, ...info });
  } catch (err) {
    state.lastError = err.message;
    addLog('error', `Failed to connect to stream: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/disconnect', requireAuth, (req, res) => {
  stopBot('Disconnected manually from dashboard');
  res.json({ ok: true });
});

app.post('/api/autowatch', requireAuth, async (req, res) => {
  config.autoWatchEnabled = Boolean(req.body.autoWatchEnabled);
  if (req.body.autoWatchChannel !== undefined) {
    config.autoWatchChannel = String(req.body.autoWatchChannel).trim();
  }
  saveConfig();
  addLog('system', `Auto-Start/Auto-Stop ${config.autoWatchEnabled ? 'enabled' : 'disabled'} for ${config.autoWatchChannel || '(no channel)'}`);
  const check = config.autoWatchEnabled && config.autoWatchChannel ? await runAutoWatchCheck('save-check') : null;
  res.json({ ok: true, check });
});

app.post('/api/config', requireAuth, (req, res) => {
  const allowed = [
    'aiEnabled',
    'geminiModel',
    'actionMode',
    'timeoutSeconds',
    'minConfidence',
    'floodLimit',
    'sendWarningInChat',
    'whitelist',
    'customRules'
  ];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      config[key] = req.body[key];
    }
  }
  saveConfig();
  addLog('system', 'Gemini moderation settings updated');
  res.json({ ok: true });
});

app.post('/api/streamlabs/config', requireAuth, (req, res) => {
  const { enabled, channel, accessToken, triggers, currencyName, replyCooldownSeconds, replyTemplate } = req.body;
  config.streamlabs = {
    ...config.streamlabs,
    enabled: Boolean(enabled),
    channel: channel !== undefined ? String(channel).trim() : config.streamlabs.channel,
    accessToken: accessToken && String(accessToken).trim() ? String(accessToken).trim() : config.streamlabs.accessToken,
    triggers: Array.isArray(triggers)
      ? triggers.map((t) => String(t).trim()).filter(Boolean)
      : config.streamlabs.triggers,
    currencyName: currencyName !== undefined ? String(currencyName).trim() || 'Points' : config.streamlabs.currencyName,
    replyCooldownSeconds: Number(replyCooldownSeconds) || config.streamlabs.replyCooldownSeconds || 15,
    replyTemplate: replyTemplate !== undefined ? String(replyTemplate).trim() : config.streamlabs.replyTemplate
  };
  saveConfig();
  addLog('system', `Streamlabs points settings saved (${config.streamlabs.enabled ? 'Enabled' : 'Disabled'})`);
  res.json({ ok: true });
});

app.post('/api/streamlabs/sync-user', requireAuth, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    if (!username) return res.status(400).json({ error: 'Enter a viewer username to sync/check.' });
    const result = await fetchStreamlabsPoints(username);
    addLog('points', `Synced Streamlabs points for ${result.username}: ${result.points}`);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/messages', requireAuth, (req, res) => {
  const { action, id, text, intervalSeconds, enabled } = req.body;

  if (action === 'add') {
    const cleanText = String(text || '').trim().slice(0, 200);
    if (!cleanText) return res.status(400).json({ error: 'Message text is required' });
    const secs = Math.max(15, Number(intervalSeconds) || 180);
    const newMsg = {
      id: 'msg-' + crypto.randomBytes(4).toString('hex'),
      text: cleanText,
      intervalSeconds: secs,
      enabled: enabled !== false,
      lastSentAt: state.active ? Date.now() : 0
    };
    config.scheduledMessages.push(newMsg);
    saveConfig();
    addLog('system', `Added interval message (every ${secs}s)`, { message: cleanText });
    return res.json({ ok: true, scheduledMessages: config.scheduledMessages });
  }

  if (action === 'toggle') {
    const target = config.scheduledMessages.find((m) => m.id === id);
    if (!target) return res.status(404).json({ error: 'Message not found' });
    target.enabled = Boolean(enabled);
    if (target.enabled && state.active) target.lastSentAt = Date.now();
    saveConfig();
    addLog('system', `${target.enabled ? 'Enabled' : 'Paused'} interval message`, { message: target.text });
    return res.json({ ok: true, scheduledMessages: config.scheduledMessages });
  }

  if (action === 'delete') {
    config.scheduledMessages = config.scheduledMessages.filter((m) => m.id !== id);
    saveConfig();
    addLog('system', 'Deleted scheduled interval message');
    return res.json({ ok: true, scheduledMessages: config.scheduledMessages });
  }

  res.status(400).json({ error: 'Unknown action' });
});

app.post('/api/messages/send-now', requireAuth, async (req, res) => {
  try {
    const { text, id } = req.body;
    let messageToSend = text;
    if (id) {
      const found = config.scheduledMessages.find((m) => m.id === id);
      if (found) {
        messageToSend = found.text;
        found.lastSentAt = Date.now();
      }
    }
    const sent = await sendLiveChatMessage(messageToSend);
    state.stats.autoMessagesSent += 1;
    addLog('auto_msg', 'Sent message manually from dashboard', { message: sent });
    res.json({ ok: true, sent });
  } catch (err) {
    addLog('error', `Manual send failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/manual-timeout', requireAuth, async (req, res) => {
  try {
    const { authorChannelId, authorName, durationSeconds } = req.body;
    if (!authorChannelId) return res.status(400).json({ error: 'Missing authorChannelId' });
    const secs = await timeoutUser(authorChannelId, authorName || 'User', durationSeconds || config.timeoutSeconds);
    addLog('mod', `${authorName || authorChannelId} — Manual timeout (${secs}s)`, {
      authorChannelId,
      reason: 'Moderator manual action from dashboard'
    });
    res.json({ ok: true, durationSeconds: secs });
  } catch (err) {
    addLog('error', `Manual timeout failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/test-ai', requireAuth, async (req, res) => {
  try {
    const { message, authorName } = req.body;
    if (!message) return res.status(400).json({ error: 'Enter a test message' });
    const verdict = await analyzeMessageWithGemini(authorName || 'TestViewer', message);
    res.json({ ok: true, verdict });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------- Start Server --------------------
app.listen(PORT, async () => {
  addLog('system', `YouTube Gemini Mod Bot & Dashboard running on port ${PORT}`);
  if (state.oauthConnected) {
    await fetchBotIdentity();
    if (config.autoWatchEnabled && config.autoWatchChannel) {
      await runAutoWatchCheck('startup');
    }
  }
});
