const ROOM_CODE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const ROOM_CODE_LEN = 6;
const ROOM_TTL_SECONDS = 5 * 60;
const MODEL = "hy3-preview";
const DEFAULT_ENDPOINT = "https://tokenhub.tencentmaas.com/v1/chat/completions";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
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
    records: room.records || [],
    answersByIndex: room.answersByIndex || {},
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

function roomKey(code) {
  return "room:" + code;
}

async function loadRoom(env, code) {
  if (!env.ROOMS_KV) return null;
  const raw = await env.ROOMS_KV.get(roomKey(code), "json");
  return raw && typeof raw === "object" ? raw : null;
}

async function saveRoom(env, room) {
  await env.ROOMS_KV.put(roomKey(room.code), JSON.stringify(room), {
    expirationTtl: ROOM_TTL_SECONDS,
  });
}

async function createUniqueRoomCode(env) {
  for (let i = 0; i < 64; i += 1) {
    const code = Array.from({ length: ROOM_CODE_LEN }, () => {
      const idx = Math.floor(Math.random() * ROOM_CODE_CHARS.length);
      return ROOM_CODE_CHARS[idx];
    }).join("");
    const exists = await loadRoom(env, code);
    if (!exists) return code;
  }
  return "";
}

async function handleHealth(env) {
  if (!env.ROOMS_KV) {
    return json({
      ok: false,
      error: "ROOMS_KV_NOT_CONFIGURED",
      hasApiKey: Boolean(String(env.HUNYUAN_API_KEY || "").trim()),
      endpoint: String(env.HUNYUAN_API_ENDPOINT || "").trim() || DEFAULT_ENDPOINT,
      model: MODEL,
      corsOrigins: parseAllowedOrigins(env),
    }, 500);
  }
  return json({
    ok: true,
    hasApiKey: Boolean(String(env.HUNYUAN_API_KEY || "").trim()),
    endpoint: String(env.HUNYUAN_API_ENDPOINT || "").trim() || DEFAULT_ENDPOINT,
    model: MODEL,
    corsOrigins: parseAllowedOrigins(env),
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
  if (!env.ROOMS_KV) return json({ ok: false, error: "ROOMS_KV_NOT_CONFIGURED" }, 500);

  if (request.method === "POST" && pathParts.length === 0) {
    const settings = await request.json().catch(() => ({}));
    const code = await createUniqueRoomCode(env);
    if (!code) return json({ ok: false, error: "ROOM_CREATE_FAILED" }, 503);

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
    await saveRoom(env, room);
    return json({
      ok: true,
      roomCode: code,
      playerId: hostPlayerId,
      role: "A",
      room: roomPublicState(room),
    });
  }

  if (request.method === "POST" && pathParts.length === 1 && pathParts[0] === "join") {
    const body = await request.json().catch(() => ({}));
    const roomCode = normalizeRoomCode(body.roomCode);
    const incomingPlayerId = String(body.playerId || "").trim();
    if (!isValidRoomCode(roomCode)) return json({ ok: false, error: "INVALID_ROOM_CODE" }, 400);

    const room = await loadRoom(env, roomCode);
    if (!room) return json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
    if (incomingPlayerId && room.players.A === incomingPlayerId) {
      room.updatedAt = Date.now();
      await saveRoom(env, room);
      return json({
        ok: true,
        roomCode,
        playerId: incomingPlayerId,
        role: "A",
        room: roomPublicState(room),
      });
    }
    if (incomingPlayerId && room.players.B === incomingPlayerId) {
      room.updatedAt = Date.now();
      await saveRoom(env, room);
      return json({
        ok: true,
        roomCode,
        playerId: incomingPlayerId,
        role: "B",
        room: roomPublicState(room),
      });
    }
    if (room.players.B) return json({ ok: false, error: "ROOM_FULL" }, 409);

    const joinerPlayerId = incomingPlayerId || genPlayerId();
    room.players.B = joinerPlayerId;
    room.updatedAt = Date.now();
    await saveRoom(env, room);
    return json({
      ok: true,
      roomCode,
      playerId: joinerPlayerId,
      role: "B",
      room: roomPublicState(room),
    });
  }

  if (pathParts.length >= 1) {
    const code = normalizeRoomCode(pathParts[0]);
    if (!isValidRoomCode(code)) return json({ ok: false, error: "INVALID_ROOM_CODE" }, 400);
    const room = await loadRoom(env, code);
    if (!room) return json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);

    if (request.method === "GET" && pathParts.length === 1) {
      room.updatedAt = Date.now();
      await saveRoom(env, room);
      return json({ ok: true, room: roomPublicState(room) });
    }

    if (pathParts.length === 2 && pathParts[1] === "questions") {
      if (request.method === "GET") {
        room.updatedAt = Date.now();
        await saveRoom(env, room);
        return json({
          ok: true,
          hasQuestions: Array.isArray(room.questionBank) && room.questionBank.length > 0,
          questionBank: room.questionBank || [],
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const playerId = String(body.playerId || "");
        if (!playerId || room.players.A !== playerId) {
          return json({ ok: false, error: "ONLY_HOST_CAN_SET_QUESTIONS" }, 403);
        }
        const questionBank = Array.isArray(body.questionBank) ? body.questionBank : [];
        if (!questionBank.length) return json({ ok: false, error: "EMPTY_QUESTION_BANK" }, 400);

        room.questionBank = questionBank;
        room.updatedAt = Date.now();
        await saveRoom(env, room);
        return json({ ok: true });
      }
    }

    if (pathParts.length === 2 && pathParts[1] === "answers" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const playerId = String(body.playerId || "");
      const role = room.players.A === playerId ? "A" : room.players.B === playerId ? "B" : "";
      if (!role) return json({ ok: false, error: "INVALID_PLAYER" }, 403);

      const questionIndex = Number(body.questionIndex);
      const answer = String(body.answer || "");
      if (!Number.isInteger(questionIndex) || questionIndex < 0) {
        return json({ ok: false, error: "INVALID_QUESTION_INDEX" }, 400);
      }
      if (!answer) return json({ ok: false, error: "EMPTY_ANSWER" }, 400);

      if (!room.answersByIndex[questionIndex]) {
        room.answersByIndex[questionIndex] = { A: null, B: null, resolved: false };
      }
      const slot = room.answersByIndex[questionIndex];
      if (slot[role] === answer) {
        const record = room.records[questionIndex] || null;
        return json({
          ok: true,
          resolved: Boolean(record),
          record,
          answers: { A: slot.A, B: slot.B },
        });
      }
      if (slot.resolved) {
        const record = room.records[questionIndex] || null;
        return json({
          ok: true,
          resolved: Boolean(record),
          record,
          answers: { A: slot.A, B: slot.B },
        });
      }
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

      await saveRoom(env, room);
      const record = room.records[questionIndex] || null;
      return json({
        ok: true,
        resolved: Boolean(record),
        record,
        answers: { A: slot.A, B: slot.B },
      });
    }

    if (pathParts.length === 2 && pathParts[1] === "review") {
      if (request.method === "GET") {
        room.updatedAt = Date.now();
        await saveRoom(env, room);
        return json({ ok: true, review: room.aiReview || null });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const review = body.review;
        if (!review || typeof review !== "object") return json({ ok: false, error: "INVALID_REVIEW" }, 400);
        if (!room.aiReview) {
          room.aiReview = review;
          room.updatedAt = Date.now();
          await saveRoom(env, room);
        }
        return json({ ok: true, review: room.aiReview });
      }
    }
  }

  return json({ ok: false, error: "NOT_FOUND" }, 404);
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const cors = buildCorsHeaders(request, env);

  if (request.method === "OPTIONS") {
    const status = cors.allowOrigin || !request.headers.get("Origin") ? 204 : 403;
    return new Response(null, { status, headers: cors.headers });
  }

  let response;
  if (url.pathname === "/api/health" && request.method === "GET") {
    response = await handleHealth(env);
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

  return context.next();
}
