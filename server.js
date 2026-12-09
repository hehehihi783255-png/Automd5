const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 3000);
const SOURCE_API = process.env.SOURCE_API || "https://get-md5-lc79.onrender.com/";
const POLL_INTERVAL_MS = Math.max(2000, Number(process.env.POLL_INTERVAL_MS || 5000));
const MAX_HISTORY = Math.max(100, Number(process.env.MAX_HISTORY || 5000));
const ADMIN = "@DENIUS09";
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");

const PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31];
const WEIGHTS = [1.6, 1.4, 1.2, 1.0];

function rotl32(x, n) {
  const s = n & 31;
  return ((x << s) | (x >>> (32 - s))) >>> 0;
}

function pop32(x) {
  let v = x >>> 0, c = 0;
  while (v) {
    v &= v - 1;
    c++;
  }
  return c;
}

// E1 — Cascade ARX + Popcount
function engineArx(hex) {
  let state = 0xa5a5a5a5;

  for (let i = 0; i < 4; i++) {
    const blk = parseInt(hex.slice(i * 8, i * 8 + 8), 16) >>> 0;
    state = (state + blk + i * 0x9e3779b9) >>> 0;
    state = rotl32(state, 7 + i * 3);
    state = (state ^ rotl32(blk, 13 - i * 2)) >>> 0;
  }

  const ones = pop32(state);

  return {
    force: Math.tanh((ones - 16) / 4.5),
    sub: `bit1=${ones}/32`
  };
}

// E2 — Xung lực cửa sổ trượt 4-Hex
function engineWindowImpulse(hex) {
  const d = [...hex].map(c => parseInt(c, 16));
  let impulseSum = 0;
  let peak = 0;

  for (let i = 0; i <= d.length - 4; i++) {
    const delta = d[i] + d[i + 1] + d[i + 2] + d[i + 3] - 30;

    impulseSum += delta;

    if (Math.abs(delta) > Math.abs(peak)) {
      peak = delta;
    }
  }

  return {
    force: Math.tanh((impulseSum / 28 + peak / 14)),
    sub: `impulse=${impulseSum}; peak=${peak}`
  };
}

// E3 — Biến thiên bước nhảy và phân chia 0-7 / 8-f
function engineJumpAndSplit(hex) {
  const d = [...hex].map(c => parseInt(c, 16));
  let jumps = 0;

  for (let i = 1; i < d.length; i++) {
    jumps += d[i] - d[i - 1];
  }

  const lowFirst = d.slice(0, 16).filter(v => v < 8).length;
  const highSecond = d.slice(16).filter(v => v >= 8).length;

  const balance = (highSecond - lowFirst) + jumps / 18;

  return {
    force: Math.tanh(balance / 4.2),
    sub: `jumps=${jumps}; split=${highSecond - lowFirst}`
  };
}

// E4 — Index nguyên tố đối xứng + modulo động
function enginePrimeSymmetry(hex) {
  const rev = [...hex].reverse().join("");
  let score = 0;

  for (const idx of PRIMES) {
    score +=
      (parseInt(hex[idx], 16) + parseInt(rev[idx], 16)) - 15;
  }

  const zeroBoost = ((hex.match(/0/g) || []).length - 2) * 1.4;

  return {
    force: Math.tanh((score + zeroBoost) / 14),
    sub: `prime=${score}; zero=${zeroBoost.toFixed(1)}`
  };
}

// Tổng hợp 4 động cơ
function runEngines(hex) {
  const list = [
    engineArx(hex),
    engineWindowImpulse(hex),
    engineJumpAndSplit(hex),
    enginePrimeSymmetry(hex)
  ];

  let weightedSum = 0;
  let maxWeight = 0;
  let votesT = 0;
  let votesX = 0;

  list.forEach((item, i) => {
    weightedSum += item.force * WEIGHTS[i];
    maxWeight += WEIGHTS[i];

    if (item.force >= 0) votesT++;
    else votesX++;
  });

  const net = weightedSum / maxWeight;
  const probT = ((net + 1) / 2) * 100;
  const probX = 100 - probT;
  const rawPick = net >= 0 ? "T" : "X";
  const agree = rawPick === "T" ? votesT : votesX;

  return {
    list,
    net,
    probT,
    probX,
    rawPick,
    agree,
    passedGate: Math.abs(net) >= 0.14 && agree >= 3
  };
}

// Độ bền lật bit
function calcFlipDurability(hex, targetPick) {
  const locs = [1, 5, 9, 13, 17, 21, 25, 29];
  let keep = 0;

  for (const p of locs) {
    const flipped = (
      (parseInt(hex[p], 16) + 8) % 16
    ).toString(16);

    const nextHex =
      hex.slice(0, p) + flipped + hex.slice(p + 1);

    if (runEngines(nextHex).rawPick === targetPick) {
      keep++;
    }
  }

  return Math.round(keep / locs.length * 100);
}

// Đọc kết quả 3 xúc xắc từ md5Raw
function parseOutcome(previousSession) {
  const raw = String(previousSession?.md5Raw || "");
  const match = raw.match(/\{(\d+)-(\d+)-(\d+)\}/);

  if (!match) return null;

  const dice = match.slice(1).map(Number);
  const total = dice.reduce((a, b) => a + b, 0);

  return {
    dice,
    total,
    result: total >= 11 ? "T" : "X"
  };
}

// Khởi tạo dữ liệu
function emptyStore() {
  return {
    observations: [],
    predictions: [],
    state: {
      skipStreak: 0,
      skippedChecks: [],
      flipMode: false
    },
    lastSourceSession: null,
    updatedAt: null
  };
}

let store = emptyStore();
let pgPool = null;
let syncing = false;
let lastSyncError = null;

// Khởi tạo lưu trữ
async function initStorage() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");

    pgPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === "false"
        ? false
        : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 30000
    });

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS denius_md5_store (
        id integer PRIMARY KEY,
        payload jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const result = await pgPool.query(
      "SELECT payload FROM denius_md5_store WHERE id = 1"
    );

    if (result.rows[0]?.payload) {
      store = normalizeStore(result.rows[0].payload);
    } else {
      await persistStore();
    }

    console.log("Storage: PostgreSQL");

  } else {
    try {
      if (fs.existsSync(DATA_FILE)) {
        store = normalizeStore(
          JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))
        );
      } else {
        await persistStore();
      }

    } catch (err) {
      console.error("Không đọc được data.json:", err.message);
      store = emptyStore();
      await persistStore();
    }

    console.log(
      `Storage: JSON (${DATA_FILE}). Render cần Persistent Disk nếu không dùng DATABASE_URL.`
    );
  }
}

// Chuẩn hóa dữ liệu
function normalizeStore(value) {
  const base = emptyStore();

  return {
    ...base,
    ...value,

    observations: Array.isArray(value.observations)
      ? value.observations
      : [],

    predictions: Array.isArray(value.predictions)
      ? value.predictions
      : [],

    state: {
      ...base.state,
      ...(value.state || {})
    }
  };
}

// Lưu dữ liệu
async function persistStore() {
  store.updatedAt = new Date().toISOString();

  if (pgPool) {
    await pgPool.query(
      `INSERT INTO denius_md5_store
       (id, payload, updated_at)
       VALUES (1, $1::jsonb, now())
       ON CONFLICT (id)
       DO UPDATE SET
       payload = EXCLUDED.payload,
       updated_at = now()`,
      [JSON.stringify(store)]
    );

  } else {
    const tmp = `${DATA_FILE}.tmp`;

    fs.writeFileSync(
      tmp,
      JSON.stringify(store, null, 2)
    );

    fs.renameSync(tmp, DATA_FILE);
  }
}

// Định dạng JSON API
function publicPrediction(item) {
  return {
    Phien: Number(item.sessionId),

    Du_doan:
      item.prediction === "T"
        ? "Tài"
        : item.prediction === "X"
          ? "Xỉu"
          : "Bỏ qua",

    Do_tin_cay:
      item.confidence == null
        ? null
        : `${item.confidence}%`,

    KetQua:
      item.status === "correct"
        ? "✅ ĐÚNG"
        : item.status === "wrong"
          ? "❌ SAI"
          : "⏳ CHỜ KẾT QUẢ",

    ADMIN,

    ...(item.note ? { Ghi_chu: item.note } : {})
  };
}

// Giới hạn lịch sử
function trimHistory() {
  store.observations =
    store.observations.slice(-MAX_HISTORY);

  store.predictions =
    store.predictions.slice(-MAX_HISTORY);
}

// Phân tích phiên mới
function addObservation(session) {
  const id = Number(session?.id);
  const md5 = String(session?.md5Game || "").toLowerCase();

  if (
    !Number.isSafeInteger(id) ||
    !/^[a-f0-9]{32}$/.test(md5)
  ) {
    throw new Error(
      "currentSession thiếu id hoặc md5Game không hợp lệ"
    );
  }

  // Chống lưu trùng phiên
  if (
    store.observations.some(
      x => Number(x.sessionId) === id
    )
  ) {
    return false;
  }

  const result = runEngines(md5);
  const durability = calcFlipDurability(
    md5,
    result.rawPick
  );

  const skipped = !result.passedGate;

  let prediction = null;
  let note = null;

  if (skipped) {
    store.state.skipStreak =
      Number(store.state.skipStreak || 0) + 1;

    note = "NO EDGE — lưu tín hiệu ảo để đánh giá chuỗi bỏ qua";

  } else {
    store.state.skipStreak = 0;

    prediction = store.state.flipMode
      ? (result.rawPick === "T" ? "X" : "T")
      : result.rawPick;

    if (store.state.flipMode) {
      note = "ĐANG BẺ TÍN HIỆU";
    }
  }

  const confidence = Math.round(
    Math.max(result.probT, result.probX)
  );

  const observation = {
    sessionId: id,
    md5,
    rawPick: result.rawPick,
    skipped,
    prediction,
    confidence,
    net: Number(result.net.toFixed(6)),
    agree: result.agree,
    durability,
    status: "pending",
    outcome: null,
    createdAt: new Date().toISOString(),
    note,

    engines: result.list.map((x, i) => ({
      engine: `E${i + 1}`,
      force: Number(x.force.toFixed(6)),
      detail: x.sub
    }))
  };

  store.observations.push(observation);

  if (!skipped) {
    store.predictions.push({
      sessionId: id,
      prediction,
      confidence,
      status: "pending",
      note,
      createdAt: observation.createdAt,
      net: observation.net,
      agree: observation.agree,
      durability
    });
  }

  trimHistory();

  return true;
}

// Đối chiếu kết quả phiên trước
function settlePrevious(previousSession) {
  const id = Number(previousSession?.id);
  const outcome = parseOutcome(previousSession);

  if (!Number.isSafeInteger(id) || !outcome) {
    return false;
  }

  const obs = store.observations.find(
    x => Number(x.sessionId) === id
  );

  if (!obs || obs.status !== "pending") {
    return false;
  }

  obs.status = "settled";
  obs.outcome = outcome.result;
  obs.dice = outcome.dice;
  obs.total = outcome.total;
  obs.settledAt = new Date().toISOString();

  if (obs.skipped) {
    const hit = obs.rawPick === outcome.result;

    store.state.skippedChecks = [
      ...(store.state.skippedChecks || []),
      hit
    ].slice(-5);

    const checks = store.state.skippedChecks;

    // Chỉ kích hoạt bẻ khi đã bỏ ít nhất 3 phiên
    // và tín hiệu ảo gần đây đúng không quá 50%.
    if (
      Number(store.state.skipStreak || 0) >= 3 &&
      checks.length >= 3
    ) {
      const accuracy =
        checks.filter(Boolean).length / checks.length;

      if (accuracy <= 0.5) {
        store.state.flipMode = true;
      }
    }

    obs.virtualCorrect = hit;

  } else {
    const correct = obs.prediction === outcome.result;

    obs.correct = correct;

    const prediction = store.predictions.find(
      x => Number(x.sessionId) === id
    );

    if (prediction) {
      prediction.status = correct ? "correct" : "wrong";
      prediction.result = outcome.result;
      prediction.dice = outcome.dice;
      prediction.total = outcome.total;
      prediction.settledAt = obs.settledAt;
    }

    // Đang bẻ mà dự đoán sai thì trở về bình thường.
    if (store.state.flipMode && !correct) {
      store.state.flipMode = false;
    }

    store.state.skippedChecks = [];
  }

  return true;
}

// Lấy dữ liệu API gốc
async function fetchSource() {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    12000
  );

  try {
    const response = await fetch(SOURCE_API, {
      method: "GET",

      headers: {
        "accept": "application/json",
        "user-agent": "Denius-MD5-API/1.0"
      },

      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(
        `API gốc HTTP ${response.status}`
      );
    }

    const json = await response.json();

    if (
      json?.success !== true ||
      !json?.data?.currentSession ||
      !json?.data?.previousSession
    ) {
      throw new Error(
        "INVALID API RESPONSE: thiếu currentSession/previousSession"
      );
    }

    return json.data;

  } finally {
    clearTimeout(timeout);
  }
}

// Đồng bộ API
async function syncOnce() {
  if (syncing) {
    return {
      skipped: true,
      reason: "sync đang chạy"
    };
  }

  syncing = true;

  try {
    const data = await fetchSource();

    // Chốt phiên cũ trước
    settlePrevious(data.previousSession);

    // Phân tích phiên hiện tại
    addObservation(data.currentSession);

    store.lastSourceSession =
      Number(data.currentSession.id);

    await persistStore();

    lastSyncError = null;

    return {
      ok: true,
      currentSession: store.lastSourceSession
    };

  } catch (err) {
    lastSyncError = err.message || String(err);

    console.error("Sync lỗi:", lastSyncError);

    return {
      ok: false,
      error: lastSyncError
    };

  } finally {
    syncing = false;
  }
}

// Trả JSON
function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",

    "access-control-allow-origin":
      process.env.CORS_ORIGIN || "*",

    "access-control-allow-methods": "GET, OPTIONS",

    "access-control-allow-headers": "Content-Type",

    "cache-control": "no-store"
  });

  res.end(JSON.stringify(body, null, 2));
}

// HTTP Server
const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 200, {
      success: true
    });
  }

  const url = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`
  );

  if (req.method !== "GET") {
    return sendJson(res, 405, {
      success: false,
      error: "METHOD_NOT_ALLOWED"
    });
  }

  // Ping / kiểm tra server
  if (
    url.pathname === "/health" ||
    url.pathname === "/ping"
  ) {
    return sendJson(res, 200, {
      success: true,
      status: "online",
      storage: pgPool ? "postgresql" : "json",
      lastSession: store.lastSourceSession,
      updatedAt: store.updatedAt,
      lastSyncError
    });
  }

  // Đồng bộ thủ công
  if (url.pathname === "/api/sync") {
    const result = await syncOnce();

    return sendJson(
      res,
      result.ok ? 200 : 502,
      result
    );
  }

  // Lịch sử
  if (url.pathname === "/api/history") {
    const limit = Math.min(
      1000,
      Math.max(
        1,
        Number(url.searchParams.get("limit") || 100)
      )
    );

    return sendJson(res, 200, {
      success: true,
      total: store.predictions.length,

      data: store.predictions
        .slice(-limit)
        .reverse()
        .map(publicPrediction)
    });
  }

  // API chính
  if (url.pathname === "/") {
    const limit = Math.min(
      1000,
      Math.max(
        1,
        Number(url.searchParams.get("limit") || 100)
      )
    );

    return sendJson(res, 200, {
      success: true,
      ADMIN,

      latest: store.predictions.length
        ? publicPrediction(
            store.predictions[
              store.predictions.length - 1
            ]
          )
        : null,

      total: store.predictions.length,

      data: store.predictions
        .slice(-limit)
        .reverse()
        .map(publicPrediction)
    });
  }

  return sendJson(res, 404, {
    success: false,
    error: "NOT_FOUND",

    endpoints: [
      "/",
      "/health",
      "/ping",
      "/api/history",
      "/api/sync"
    ]
  });
});

// Khởi động
async function main() {
  await initStorage();

  server.listen(PORT, "0.0.0.0", () => {
    console.log(
      `Denius MD5 API listening on 0.0.0.0:${PORT}`
    );
  });

  await syncOnce();

  setInterval(
    syncOnce,
    POLL_INTERVAL_MS
  ).unref();
}

main().catch(err => {
  console.error(
    "Không thể khởi động server:",
    err
  );

  process.exit(1);
});

// Tắt server an toàn
process.on("SIGTERM", async () => {
  try {
    if (pgPool) await pgPool.end();
  } finally {
    process.exit(0);
  }
});

process.on("SIGINT", async () => {
  try {
    if (pgPool) await pgPool.end();
  } finally {
    process.exit(0);
  }
});
