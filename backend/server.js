const http = require("http");
const https = require("https");
const { URL } = require("url");
const { MongoClient } = require("mongodb");

// ====== ENV ======
const BOT_TOKEN = process.env.BOT_TOKEN;
const FRONTEND_URL = (process.env.FRONTEND_URL || "").replace(/\/$/, "");
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID; // your telegram user/chat id
const MONGODB_URI = process.env.MONGODB_URI;
const ADMIN_KEY = process.env.ADMIN_KEY || ""; // optional: protect admin APIs
const PORT = process.env.PORT || 10000;

if (!BOT_TOKEN) console.error("Missing BOT_TOKEN env var");
if (!FRONTEND_URL) console.error("Missing FRONTEND_URL env var");
if (!MONGODB_URI) console.error("Missing MONGODB_URI env var");

// ====== Mongo ======
let mongo;
let db;
let users;
let configCol;
let withdrawals;

async function connectMongo() {
  if (db) return;
  mongo = new MongoClient(MONGODB_URI);
  await mongo.connect();
  db = mongo.db();
  users = db.collection("users");
  configCol = db.collection("config");
  withdrawals = db.collection("withdrawals");

  // Ensure unique user id
  await users.createIndex({ telegramId: 1 }, { unique: true });
  await withdrawals.createIndex({ createdAt: -1 });

  console.log("Mongo connected");
}

async function getConfig() {
  await connectMongo();
  const doc = await configCol.findOne({ _id: "app" });
  return (
    doc?.value || {
      miningRate: 0.05,
      miningDuration: 3600,
      referralReward: 500,
      minWithdraw: 10000,
      exchangeRate: 1000
    }
  );
}

async function setConfig(value) {
  await connectMongo();
  await configCol.updateOne(
    { _id: "app" },
    { $set: { value, updatedAt: new Date() } },
    { upsert: true }
  );
}

// ====== Telegram API (HTTPS) ======
function telegramRequest(method, payload) {
  if (!BOT_TOKEN) return;
  const data = JSON.stringify(payload);

  const req = https.request(
    {
      hostname: "api.telegram.org",
      path: `/bot${BOT_TOKEN}/${method}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data)
      }
    },
    (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 300) {
          console.error("Telegram API non-200:", res.statusCode, body.slice(0, 300));
        }
      });
    }
  );

  req.on("error", (err) => console.error("Telegram error:", err.message));
  req.write(data);
  req.end();
}

function sendMessage(chatId, text, extra = {}) {
  telegramRequest("sendMessage", { chat_id: chatId, text, ...extra });
}

// ====== Helpers ======
function json(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
  });
  res.end(JSON.stringify(obj));
}

function text(res, status, t) {
  res.writeHead(status, {
    "Content-Type": "text/plain",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
  });
  res.end(t);
}

async function readBody(req) {
  return await new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

function normalizeTgId(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

// ====== Referral Logic ======
// Store "pending" referral when user sends /start ref<inviterId>
async function markPendingReferral(newUserId, inviterId) {
  await connectMongo();
  if (!newUserId || !inviterId) return;
  if (newUserId === inviterId) return;

  await users.updateOne(
    { telegramId: newUserId },
    {
      $setOnInsert: {
        telegramId: newUserId,
        points: 0,
        referrals: [],
        createdAt: new Date()
      },
      $set: {
        referredBy: inviterId
      }
    },
    { upsert: true }
  );
}

async function applyReferralIfNeeded(userId) {
  await connectMongo();
  const cfg = await getConfig();
  const u = await users.findOne({ telegramId: userId });
  if (!u) return;

  const inviterId = normalizeTgId(u.referredBy);
  if (!inviterId) return;
  if (u.referralApplied) return;

  // Make sure inviter exists
  const inviter = await users.findOne({ telegramId: inviterId });
  if (!inviter) return;

  // Add points + referral entry
  const entry = {
    id: `ref_${userId}_${Date.now()}`,
    telegramId: userId,
    username: u.username || "",
    earned: cfg.referralReward,
    date: new Date().toISOString().slice(0, 10)
  };

  await users.updateOne(
    { telegramId: inviterId },
    { $inc: { points: cfg.referralReward }, $push: { referrals: entry } }
  );

  await users.updateOne(
    { telegramId: userId },
    { $set: { referralApplied: true } }
  );
}

// ====== User APIs ======
async function registerUser(tgId, username) {
  await connectMongo();
  if (!tgId) throw new Error("Invalid tgId");

  await users.updateOne(
    { telegramId: tgId },
    {
      $setOnInsert: {
        telegramId: tgId,
        points: 0,
        referrals: [],
        createdAt: new Date()
      },
      $set: {
        username: username || ""
      }
    },
    { upsert: true }
  );

  // Apply referral reward once (if this user came from /start ref...)
  await applyReferralIfNeeded(tgId);

  return await getMe(tgId);
}

async function getMe(tgId) {
  await connectMongo();
  const u = await users.findOne({ telegramId: tgId });
  const cfg = await getConfig();
  if (!u) {
    return {
      telegramId: tgId,
      username: "",
      points: 0,
      referralsCount: 0,
      referrals: [],
      balance: 0,
      config: cfg
    };
  }
  const referrals = Array.isArray(u.referrals) ? u.referrals : [];
  const points = Number(u.points || 0);
  return {
    telegramId: u.telegramId,
    username: u.username || "",
    points,
    referralsCount: referrals.length,
    referrals,
    balance: points,
    config: cfg
  };
}

async function addPoints(tgId, amount) {
  await connectMongo();
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return await getMe(tgId);
  await users.updateOne({ telegramId: tgId }, { $inc: { points: n } }, { upsert: true });
  return await getMe(tgId);
}

// ====== Telegram Update Handler ======
async function handleUpdate(update) {
  const msg = update?.message;
  if (!msg?.chat?.id || !msg?.text || !msg?.from?.id) return;

  const chatId = msg.chat.id;
  const fromId = normalizeTgId(msg.from.id);
  const username = msg.from.username ? `@${msg.from.username}` : (msg.from.first_name || "");
  const text = String(msg.text || "").trim();

  // /start or /start ref12345
  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const param = parts[1] || "";

    // Accept formats: ref12345 OR 12345
    let inviterId = null;
    if (param.startsWith("ref")) inviterId = normalizeTgId(param.slice(3));
    else inviterId = normalizeTgId(param);

    if (fromId && inviterId) {
      await markPendingReferral(fromId, inviterId);
    }

    await registerUser(fromId, username);

    sendMessage(
      chatId,
      "🔥 Welcome to GlowMine 🔥\n\n" +
        "💎 Mine for free and earn points\n" +
        "📈 Complete tasks & earn bonuses\n" +
        "🤝 Invite friends and boost your income\n\n" +
        "Start now by tapping the button below 👇",
      {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "⚡ Start Mining",
                web_app: { url: FRONTEND_URL }
              }
            ]
          ]
        }
      }
    );
  }
}

// ====== HTTP Server ======
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
    });
    return res.end();
  }

  // Basic alive endpoints
  if (req.method === "GET" && url.pathname === "/") {
    return text(res, 200, "OK");
  }
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true });
  }

  // Telegram webhook
  if (req.method === "POST" && url.pathname === "/telegram/webhook") {
    const body = await readBody(req);
    try {
      const update = JSON.parse(body || "{}");
      await handleUpdate(update);
    } catch (e) {
      console.error("Bad JSON:", e.message);
    }
    // Telegram needs quick 200 OK
    return json(res, 200, { ok: true });
  }

  // API: register
  if (req.method === "POST" && url.pathname === "/api/register") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const tgId = normalizeTgId(body.tgId);
      const username = body.username || "";
      if (!tgId) return json(res, 400, { ok: false, error: "Invalid tgId" });
      const me = await registerUser(tgId, username);
      return json(res, 200, { ok: true, me });
    } catch (e) {
      console.error(e);
      return json(res, 500, { ok: false, error: "Server error" });
    }
  }

  // API: public config (frontend reads this)
  if (req.method === "GET" && url.pathname === "/api/config") {
    try {
      const cfg = await getConfig();
      return json(res, 200, { ok: true, config: cfg });
    } catch (e) {
      console.error(e);
      return json(res, 500, { ok: false, error: "Server error" });
    }
  }

  // API: me
  if (req.method === "GET" && url.pathname === "/api/me") {
    const tgId = normalizeTgId(url.searchParams.get("tgId"));
    if (!tgId) return json(res, 400, { ok: false, error: "Invalid tgId" });
    try {
      const me = await getMe(tgId);
      return json(res, 200, { ok: true, me });
    } catch (e) {
      console.error(e);
      return json(res, 500, { ok: false, error: "Server error" });
    }
  }

  // API: earn/add points
  if (req.method === "POST" && url.pathname === "/api/earn") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const tgId = normalizeTgId(body.tgId);
      const amount = Number(body.amount);
      if (!tgId) return json(res, 400, { ok: false, error: "Invalid tgId" });
      const me = await addPoints(tgId, amount);
      return json(res, 200, { ok: true, me });
    } catch (e) {
      console.error(e);
      return json(res, 500, { ok: false, error: "Server error" });
    }
  }

  // API: withdraw (manual approval)
  if (req.method === "POST" && url.pathname === "/api/withdraw") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const tgId = normalizeTgId(body.tgId);
      const amount = Number(body.amount);
      const address = String(body.address || "").trim();
      if (!tgId) return json(res, 400, { ok: false, error: "Invalid tgId" });
      if (!Number.isFinite(amount) || amount <= 0) return json(res, 400, { ok: false, error: "Invalid amount" });
      if (!address) return json(res, 400, { ok: false, error: "Missing address" });

      const cfg = await getConfig();
      if (amount < Number(cfg.minWithdraw || 0)) {
        return json(res, 400, { ok: false, error: `Min withdraw is ${cfg.minWithdraw}` });
      }

      await connectMongo();
      const u = await users.findOne({ telegramId: tgId });
      const points = Number(u?.points || 0);
      if (points < amount) return json(res, 400, { ok: false, error: "Insufficient balance" });

      // Deduct immediately (manual review still possible)
      await users.updateOne({ telegramId: tgId }, { $inc: { points: -amount } });

      const reqDoc = {
        telegramId: tgId,
        username: u?.username || "",
        amount,
        address,
        status: "pending",
        createdAt: new Date()
      };
      await withdrawals.insertOne(reqDoc);

      if (ADMIN_CHAT_ID) {
        sendMessage(
          ADMIN_CHAT_ID,
          "📤 Withdraw Request\n" +
            `User: ${u?.username || ""} (${tgId})\n` +
            `Amount: ${amount}\n` +
            `Address: ${address}\n` +
            `Status: pending`
        );
      }

      const me = await getMe(tgId);
      return json(res, 200, { ok: true, me });
    } catch (e) {
      console.error(e);
      return json(res, 500, { ok: false, error: "Server error" });
    }
  }

  // Admin: update config
  if (req.method === "POST" && url.pathname === "/api/admin/config") {
    try {
      const key = String(req.headers["x-admin-key"] || "");
      if (ADMIN_KEY && key !== ADMIN_KEY) return json(res, 401, { ok: false, error: "Unauthorized" });
      const body = JSON.parse((await readBody(req)) || "{}");
      const next = {
        miningRate: Number(body.miningRate ?? 0.05),
        miningDuration: Number(body.miningDuration ?? 3600),
        referralReward: Number(body.referralReward ?? 500),
        minWithdraw: Number(body.minWithdraw ?? 10000),
        exchangeRate: Number(body.exchangeRate ?? 1000)
      };
      await connectMongo();
      await configCol.updateOne({ _id: "app" }, { $set: { value: next } }, { upsert: true });
      return json(res, 200, { ok: true, config: next });
    } catch (e) {
      console.error(e);
      return json(res, 500, { ok: false, error: "Server error" });
    }
  }

  return text(res, 404, "Not Found");
});

server.listen(PORT, () => {
  console.log("Server running on", PORT);
});
