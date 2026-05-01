import dotenv from "dotenv";
import express from "express";

dotenv.config();

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.HUNYUAN_PROXY_PORT || 8787);
let HUNYUAN_API_KEY = String(process.env.HUNYUAN_API_KEY || "").trim();
if (/^bearer\s+/i.test(HUNYUAN_API_KEY)) {
  HUNYUAN_API_KEY = HUNYUAN_API_KEY.replace(/^bearer\s+/i, "").trim();
}
const ENDPOINT =
  String(process.env.HUNYUAN_API_ENDPOINT || "").trim() ||
  "https://tokenhub.tencentmaas.com/v1/chat/completions";
const CORS_ALLOW_CREDENTIALS = String(process.env.CORS_ALLOW_CREDENTIALS || "").trim() === "1";
const ALLOWED_ORIGINS = String(process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOW_ALL_ORIGINS = ALLOWED_ORIGINS.includes("*");

function isOriginAllowed(origin) {
  if (!origin) return false;
  if (ALLOW_ALL_ORIGINS) return true;
  return ALLOWED_ORIGINS.includes(origin);
}

app.use((req, res, next) => {
  const origin = String(req.headers.origin || "").trim();
  if (isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    if (CORS_ALLOW_CREDENTIALS) {
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    return res.status(origin && !isOriginAllowed(origin) ? 403 : 204).end();
  }
  next();
});

if (!HUNYUAN_API_KEY) {
  console.error("Missing HUNYUAN_API_KEY (set in .env or environment).");
  process.exit(1);
}

function summarizeUpstreamError(status, data) {
  const d = data && typeof data === "object" ? data : {};
  const err = d.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object" && err.message) return String(err.message);
  if (d.message) return String(d.message);
  if (d.msg) return String(d.msg);
  if (status === 401) {
    return "401 未授权：请确认 .env 里 HUNYUAN_API_KEY 为腾讯大模型 TokenHub 控制台发放的 sk- 密钥，无多余空格，且未过期。";
  }
  return "上游错误 " + status;
}

function safeJsonClone(obj) {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return null;
  }
}
const MODEL = "hy3-preview";
const ROOM_CODE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const ROOM_CODE_LEN = 6;
const ROOM_TTL_MS = 5 * 60 * 1000;
const rooms = new Map();

function cleanupExpiredRooms() {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    const lastActiveAt = room ? Number(room.updatedAt || room.createdAt || 0) : 0;
    if (!room || now - lastActiveAt > ROOM_TTL_MS) {
      rooms.delete(code);
    }
  }
}

function createRoomCode() {
  cleanupExpiredRooms();
  let code = "";
  do {
    code = Array.from({ length: ROOM_CODE_LEN }, () => {
      const idx = Math.floor(Math.random() * ROOM_CODE_CHARS.length);
      return ROOM_CODE_CHARS[idx];
    }).join("");
  } while (rooms.has(code));
  return code;
}

function genPlayerId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function roomPublicState(room) {
  return {
    code: room.code,
    createdAt: room.createdAt,
    joined: Boolean(room.players.B),
    settings: room.settings,
    hasQuestions: Array.isArray(room.questionBank) && room.questionBank.length > 0,
    hasReview: Boolean(room.aiReview),
    records: room.records,
    answersByIndex: room.answersByIndex,
  };
}

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(HUNYUAN_API_KEY),
    endpoint: ENDPOINT,
    model: MODEL,
    corsOrigins: ALLOW_ALL_ORIGINS ? "*" : ALLOWED_ORIGINS,
    corsAllowCredentials: CORS_ALLOW_CREDENTIALS,
  });
});

app.post("/api/rooms", (req, res) => {
  cleanupExpiredRooms();
  const settings = req.body && typeof req.body === "object" ? req.body : {};
  const code = createRoomCode();
  const hostPlayerId = genPlayerId();
  const now = Date.now();
  const room = {
    code,
    createdAt: now,
    updatedAt: now,
    settings: {
      theme: String(settings.theme || "默认主题"),
      testType: settings.testType === "knowledge" ? "knowledge" : "interest",
      knowledgeDifficulty: String(settings.knowledgeDifficulty || "basic"),
      questionPreset: String(settings.questionPreset || "random"),
    },
    players: {
      A: hostPlayerId,
      B: null,
    },
    questionBank: [],
    answersByIndex: {},
    records: [],
    aiReview: null,
  };
  rooms.set(code, room);
  res.json({
    ok: true,
    roomCode: code,
    playerId: hostPlayerId,
    role: "A",
    room: roomPublicState(room),
  });
});

app.post("/api/rooms/join", (req, res) => {
  cleanupExpiredRooms();
  const roomCode = String(req.body?.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, ROOM_CODE_LEN);
  if (!/^[A-Z0-9]{6}$/.test(roomCode)) return res.status(400).json({ ok: false, error: "INVALID_ROOM_CODE" });
  const room = rooms.get(roomCode);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  if (room.players.B) return res.status(409).json({ ok: false, error: "ROOM_FULL" });
  const joinerPlayerId = genPlayerId();
  room.players.B = joinerPlayerId;
  room.updatedAt = Date.now();
  res.json({
    ok: true,
    roomCode,
    playerId: joinerPlayerId,
    role: "B",
    room: roomPublicState(room),
  });
});

app.get("/api/rooms/:code", (req, res) => {
  cleanupExpiredRooms();
  const code = String(req.params.code || "").toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  room.updatedAt = Date.now();
  res.json({ ok: true, room: roomPublicState(room) });
});

app.post("/api/rooms/:code/questions", (req, res) => {
  cleanupExpiredRooms();
  const code = String(req.params.code || "").toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  const playerId = String(req.body?.playerId || "");
  if (!playerId || room.players.A !== playerId) {
    return res.status(403).json({ ok: false, error: "ONLY_HOST_CAN_SET_QUESTIONS" });
  }
  const questionBank = Array.isArray(req.body?.questionBank) ? req.body.questionBank : [];
  if (!questionBank.length) {
    return res.status(400).json({ ok: false, error: "EMPTY_QUESTION_BANK" });
  }
  room.questionBank = questionBank;
  room.updatedAt = Date.now();
  res.json({ ok: true });
});

app.get("/api/rooms/:code/questions", (req, res) => {
  cleanupExpiredRooms();
  const code = String(req.params.code || "").toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  room.updatedAt = Date.now();
  res.json({
    ok: true,
    hasQuestions: Array.isArray(room.questionBank) && room.questionBank.length > 0,
    questionBank: room.questionBank || [],
  });
});

app.post("/api/rooms/:code/answers", (req, res) => {
  cleanupExpiredRooms();
  const code = String(req.params.code || "").toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  const playerId = String(req.body?.playerId || "");
  const role = room.players.A === playerId ? "A" : room.players.B === playerId ? "B" : "";
  if (!role) return res.status(403).json({ ok: false, error: "INVALID_PLAYER" });
  const questionIndex = Number(req.body?.questionIndex);
  const answer = String(req.body?.answer || "");
  if (!Number.isInteger(questionIndex) || questionIndex < 0) {
    return res.status(400).json({ ok: false, error: "INVALID_QUESTION_INDEX" });
  }
  if (!answer) return res.status(400).json({ ok: false, error: "EMPTY_ANSWER" });
  if (!room.answersByIndex[questionIndex]) {
    room.answersByIndex[questionIndex] = { A: null, B: null, resolved: false };
  }
  const slot = room.answersByIndex[questionIndex];
  slot[role] = answer;
  room.updatedAt = Date.now();
  if (!slot.resolved && slot.A && slot.B) {
    const question = room.questionBank[questionIndex] || null;
    const matched = slot.A === slot.B;
    room.records[questionIndex] = {
      question: question?.question || "",
      options: Array.isArray(question?.options) ? question.options : [],
      correctAnswer: String(question?.correctAnswer || ""),
      answerA: slot.A,
      answerB: slot.B,
      matched,
    };
    slot.resolved = true;
  }
  const record = room.records[questionIndex] || null;
  res.json({
    ok: true,
    resolved: Boolean(record),
    record,
    answers: { A: slot.A, B: slot.B },
  });
});

app.get("/api/rooms/:code/review", (req, res) => {
  cleanupExpiredRooms();
  const code = String(req.params.code || "").toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  room.updatedAt = Date.now();
  return res.json({ ok: true, review: room.aiReview || null });
});

app.post("/api/rooms/:code/review", (req, res) => {
  cleanupExpiredRooms();
  const code = String(req.params.code || "").toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: "ROOM_NOT_FOUND" });
  const review = req.body?.review;
  if (!review || typeof review !== "object") {
    return res.status(400).json({ ok: false, error: "INVALID_REVIEW" });
  }
  if (!room.aiReview) {
    room.aiReview = review;
    room.updatedAt = Date.now();
  }
  return res.json({ ok: true, review: room.aiReview });
});

app.post("/api/hunyuan/chat", async (req, res) => {
  try {
    const { systemPrompt, userPrompt } = req.body || {};
    if (!systemPrompt || !userPrompt) {
      return res.status(400).json({ error: "systemPrompt and userPrompt are required" });
    }

    const body = JSON.stringify({
      model: MODEL,
      temperature: 0.9,
      messages: [
        { role: "system", content: String(systemPrompt) },
        { role: "user", content: String(userPrompt) },
      ],
    });

    const upstream = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${HUNYUAN_API_KEY}`,
      },
      body,
    });

    const upstreamText = await upstream.text();
    let data = {};
    if (upstreamText) {
      try {
        data = JSON.parse(upstreamText);
      } catch {
        data = { message: upstreamText.slice(0, 400) };
      }
    }

    if (!upstream.ok) {
      const message = summarizeUpstreamError(upstream.status, data);
      console.warn("[hunyuan-proxy] upstream HTTP", upstream.status, message);
      const payload = {
        ok: false,
        error: message,
        upstreamStatus: upstream.status,
      };
      const safeRaw = safeJsonClone(data);
      if (safeRaw) payload.raw = safeRaw;
      // 始终 200，避免浏览器/中间层丢弃 4xx 响应体导致前端只看到「HTTP_401（无说明）」
      return res.status(200).json(payload);
    }

    const content = data?.choices?.[0]?.message?.content || "";
    return res.status(200).json({ ok: true, content });
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : "Unknown proxy error" });
  }
});

app.listen(PORT, () => {
  console.log(`Hunyuan proxy running on http://localhost:${PORT}`);
});
