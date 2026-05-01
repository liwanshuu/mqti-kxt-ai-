const ROOM_CODE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const ROOM_CODE_LEN = 6;
const ROOM_TTL_MS = 5 * 60 * 1000;
const MODEL = "hy3-preview";
const DEFAULT_ENDPOINT = "https://tokenhub.tencentmaas.com/v1/chat/completions";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function normalizeRoomCode(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, ROOM_CODE_LEN);
}

function isValidRoomCode(code) {
  return new RegExp(`^[A-Z0-9]{${ROOM_CODE_LEN}}$`).test(String(code || ""));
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

function summarizeUpstreamError(status, data) {
  const d = data && typeof data === "object" ? data : {};
  const err = d.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object" && err.message) return String(err.message);
  if (d.message) return String(d.message);
  if (d.msg) return String(d.msg);
  if (status === 401) {
    return "401 未授权：请确认 HUNYUAN_API_KEY 为腾讯 TokenHub 控制台发放的 sk- 密钥，且未过期。";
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

function parseAllowedOrigins(env) {
  return String(env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const configured = parseAllowedOrigins(env);
  const allowAll = configured.includes("*");
  const allowOrigin = allowAll ? origin : configured.includes(origin) ? origin : "";
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
  if (allowOrigin) headers["Access-Control-Allow-Origin"] = allowOrigin;
  if (String(env.CORS_ALLOW_CREDENTIALS || "").trim() === "1") {
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return { headers, allowOrigin };
}

function withCors(response, corsHeaders) {
  const headers = new Headers(response.headers);
  Object.entries(corsHeaders).forEach(([k, v]) => headers.set(k, v));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function roomHubFetch(env, payload) {
  const id = env.ROOMS_DO.idFromName("global-room-hub");
  const stub = env.ROOMS_DO.get(id);
  const res = await stub.fetch("https://room-hub.internal/room", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({ ok: false, error: "ROOM_HUB_BAD_RESPONSE" }));
  return { status: res.status, data };
}

async function handleHealth(request, env) {
  const roomHub = await roomHubFetch(env, { type: "health" });
  return json({
    ok: true,
    hasApiKey: Boolean(String(env.HUNYUAN_API_KEY || "").trim()),
    endpoint: String(env.HUNYUAN_API_ENDPOINT || "").trim() || DEFAULT_ENDPOINT,
    model: MODEL,
    corsOrigins: parseAllowedOrigins(env),
    roomHub: roomHub.data,
  });
}

async function handleHunyuanChat(request, env) {
  const bodyIn = await request.json().catch(() => ({}));
  const systemPrompt = bodyIn && bodyIn.systemPrompt;
  const userPrompt = bodyIn && bodyIn.userPrompt;
  if (!systemPrompt || !userPrompt) {
    return json({ error: "systemPrompt and userPrompt are required" }, 400);
  }

  const apiKeyRaw = String(env.HUNYUAN_API_KEY || "").trim();
  const apiKey = /^bearer\s+/i.test(apiKeyRaw) ? apiKeyRaw.replace(/^bearer\s+/i, "").trim() : apiKeyRaw;
  if (!apiKey) return json({ ok: false, error: "Missing HUNYUAN_API_KEY in Pages Secrets." }, 500);

  const endpoint = String(env.HUNYUAN_API_ENDPOINT || "").trim() || DEFAULT_ENDPOINT;
  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.9,
        messages: [
          { role: "system", content: String(systemPrompt) },
          { role: "user", content: String(userPrompt) },
        ],
      }),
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
      const payload = {
        ok: false,
        error: message,
        upstreamStatus: upstream.status,
      };
      const safeRaw = safeJsonClone(data);
      if (safeRaw) payload.raw = safeRaw;
      return json(payload, 200);
    }

    const content = data?.choices?.[0]?.message?.content || "";
    return json({ ok: true, content });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Unknown proxy error" }, 500);
  }
}

async function handleRooms(request, env, pathParts) {
  if (request.method === "POST" && pathParts.length === 0) {
    const body = await request.json().catch(() => ({}));
    const result = await roomHubFetch(env, { type: "createRoom", settings: body });
    return json(result.data, result.status);
  }
  if (request.method === "POST" && pathParts.length === 1 && pathParts[0] === "join") {
    const body = await request.json().catch(() => ({}));
    const result = await roomHubFetch(env, { type: "joinRoom", roomCode: body.roomCode });
    return json(result.data, result.status);
  }

  if (pathParts.length >= 1) {
    const code = normalizeRoomCode(pathParts[0]);
    if (!isValidRoomCode(code)) return json({ ok: false, error: "INVALID_ROOM_CODE" }, 400);

    if (request.method === "GET" && pathParts.length === 1) {
      const result = await roomHubFetch(env, { type: "getRoom", code });
      return json(result.data, result.status);
    }

    if (pathParts.length === 2 && pathParts[1] === "questions") {
      if (request.method === "GET") {
        const result = await roomHubFetch(env, { type: "getQuestions", code });
        return json(result.data, result.status);
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const result = await roomHubFetch(env, {
          type: "setQuestions",
          code,
          playerId: body.playerId,
          questionBank: body.questionBank,
        });
        return json(result.data, result.status);
      }
    }

    if (pathParts.length === 2 && pathParts[1] === "answers" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const result = await roomHubFetch(env, {
        type: "submitAnswer",
        code,
        playerId: body.playerId,
        questionIndex: body.questionIndex,
        answer: body.answer,
      });
      return json(result.data, result.status);
    }

    if (pathParts.length === 2 && pathParts[1] === "review") {
      if (request.method === "GET") {
        const result = await roomHubFetch(env, { type: "getReview", code });
        return json(result.data, result.status);
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const result = await roomHubFetch(env, { type: "setReview", code, review: body.review });
        return json(result.data, result.status);
      }
    }
  }

  return json({ ok: false, error: "NOT_FOUND" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = buildCorsHeaders(request, env);
    if (request.method === "OPTIONS") {
      const status = cors.allowOrigin || !request.headers.get("Origin") ? 204 : 403;
      return new Response(null, { status, headers: cors.headers });
    }

    let response;
    if (url.pathname === "/api/health" && request.method === "GET") {
      response = await handleHealth(request, env);
      return withCors(response, cors.headers);
    }
    if (url.pathname === "/api/hunyuan/chat" && request.method === "POST") {
      response = await handleHunyuanChat(request, env);
      return withCors(response, cors.headers);
    }
    if (url.pathname.startsWith("/api/rooms")) {
      const path = url.pathname.replace(/^\/api\/rooms\/?/, "");
      const pathParts = path ? path.split("/") : [];
      response = await handleRooms(request, env, pathParts);
      return withCors(response, cors.headers);
    }

    response = await env.ASSETS.fetch(request);
    return response;
  },
};

export class RoomsDurableObject {
  constructor(state) {
    this.state = state;
  }

  async _loadRooms() {
    const rooms = (await this.state.storage.get("rooms")) || {};
    return rooms && typeof rooms === "object" ? rooms : {};
  }

  _cleanupExpiredRooms(rooms) {
    const now = Date.now();
    let changed = false;
    for (const [code, room] of Object.entries(rooms)) {
      const lastActiveAt = room ? Number(room.updatedAt || room.createdAt || 0) : 0;
      if (!room || now - lastActiveAt > ROOM_TTL_MS) {
        delete rooms[code];
        changed = true;
      }
    }
    return changed;
  }

  _buildCode(rooms) {
    for (let i = 0; i < 64; i += 1) {
      const code = Array.from({ length: ROOM_CODE_LEN }, () => {
        const idx = Math.floor(Math.random() * ROOM_CODE_CHARS.length);
        return ROOM_CODE_CHARS[idx];
      }).join("");
      if (!rooms[code]) return code;
    }
    return "";
  }

  async fetch(request) {
    if (request.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
    const body = await request.json().catch(() => ({}));
    const type = String(body.type || "");
    const rooms = await this._loadRooms();
    const changedByCleanup = this._cleanupExpiredRooms(rooms);

    let response = json({ ok: false, error: "UNKNOWN_ACTION" }, 400);
    let shouldSave = changedByCleanup;

    if (type === "health") {
      response = json({ ok: true, rooms: Object.keys(rooms).length });
    } else if (type === "createRoom") {
      const settings = body.settings && typeof body.settings === "object" ? body.settings : {};
      const code = this._buildCode(rooms);
      if (!code) {
        response = json({ ok: false, error: "ROOM_CREATE_FAILED" }, 503);
      } else {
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
          players: { A: hostPlayerId, B: null },
          questionBank: [],
          answersByIndex: {},
          records: [],
          aiReview: null,
        };
        rooms[code] = room;
        shouldSave = true;
        response = json({
          ok: true,
          roomCode: code,
          playerId: hostPlayerId,
          role: "A",
          room: roomPublicState(room),
        });
      }
    } else if (type === "joinRoom") {
      const roomCode = normalizeRoomCode(body.roomCode);
      if (!isValidRoomCode(roomCode)) {
        response = json({ ok: false, error: "INVALID_ROOM_CODE" }, 400);
      } else {
        const room = rooms[roomCode];
        if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
        else if (room.players.B) response = json({ ok: false, error: "ROOM_FULL" }, 409);
        else {
          const joinerPlayerId = genPlayerId();
          room.players.B = joinerPlayerId;
          room.updatedAt = Date.now();
          shouldSave = true;
          response = json({
            ok: true,
            roomCode,
            playerId: joinerPlayerId,
            role: "B",
            room: roomPublicState(room),
          });
        }
      }
    } else if (type === "getRoom") {
      const code = normalizeRoomCode(body.code);
      const room = rooms[code];
      if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      else {
        room.updatedAt = Date.now();
        shouldSave = true;
        response = json({ ok: true, room: roomPublicState(room) });
      }
    } else if (type === "getQuestions") {
      const code = normalizeRoomCode(body.code);
      const room = rooms[code];
      if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      else {
        room.updatedAt = Date.now();
        shouldSave = true;
        response = json({
          ok: true,
          hasQuestions: Array.isArray(room.questionBank) && room.questionBank.length > 0,
          questionBank: room.questionBank || [],
        });
      }
    } else if (type === "setQuestions") {
      const code = normalizeRoomCode(body.code);
      const room = rooms[code];
      if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      else {
        const playerId = String(body.playerId || "");
        if (!playerId || room.players.A !== playerId) {
          response = json({ ok: false, error: "ONLY_HOST_CAN_SET_QUESTIONS" }, 403);
        } else {
          const questionBank = Array.isArray(body.questionBank) ? body.questionBank : [];
          if (!questionBank.length) response = json({ ok: false, error: "EMPTY_QUESTION_BANK" }, 400);
          else {
            room.questionBank = questionBank;
            room.updatedAt = Date.now();
            shouldSave = true;
            response = json({ ok: true });
          }
        }
      }
    } else if (type === "submitAnswer") {
      const code = normalizeRoomCode(body.code);
      const room = rooms[code];
      if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      else {
        const playerId = String(body.playerId || "");
        const role = room.players.A === playerId ? "A" : room.players.B === playerId ? "B" : "";
        if (!role) {
          response = json({ ok: false, error: "INVALID_PLAYER" }, 403);
        } else {
          const questionIndex = Number(body.questionIndex);
          const answer = String(body.answer || "");
          if (!Number.isInteger(questionIndex) || questionIndex < 0) {
            response = json({ ok: false, error: "INVALID_QUESTION_INDEX" }, 400);
          } else if (!answer) {
            response = json({ ok: false, error: "EMPTY_ANSWER" }, 400);
          } else {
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
            shouldSave = true;
            const record = room.records[questionIndex] || null;
            response = json({
              ok: true,
              resolved: Boolean(record),
              record,
              answers: { A: slot.A, B: slot.B },
            });
          }
        }
      }
    } else if (type === "getReview") {
      const code = normalizeRoomCode(body.code);
      const room = rooms[code];
      if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      else {
        room.updatedAt = Date.now();
        shouldSave = true;
        response = json({ ok: true, review: room.aiReview || null });
      }
    } else if (type === "setReview") {
      const code = normalizeRoomCode(body.code);
      const room = rooms[code];
      if (!room) response = json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      else {
        const review = body.review;
        if (!review || typeof review !== "object") response = json({ ok: false, error: "INVALID_REVIEW" }, 400);
        else {
          if (!room.aiReview) {
            room.aiReview = review;
            room.updatedAt = Date.now();
            shouldSave = true;
          }
          response = json({ ok: true, review: room.aiReview });
        }
      }
    }

    if (shouldSave) {
      await this.state.storage.put("rooms", rooms);
    }
    return response;
  }
}
