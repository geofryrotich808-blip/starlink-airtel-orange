const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("node:crypto");
const path = require("node:path");

const app = express();
app.use(express.json({ limit: "20kb" }));

const PORT = Number(process.env.PORT || 10000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, "approvals.sqlite");
const ADMIN_CHAT_ID = () => String(process.env.ADMIN_CHAT_ID || "").trim();

if (!BOT_TOKEN || !WEBHOOK_SECRET) {
  console.error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET.");
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    package_name TEXT NOT NULL,
    validity TEXT NOT NULL,
    price_label TEXT NOT NULL,
    operator TEXT NOT NULL,
    phone TEXT NOT NULL,
    first_name TEXT NOT NULL,
    second_name TEXT,
    status TEXT NOT NULL,
    decision_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

const insertRequest = db.prepare(`
  INSERT INTO requests
  (id, package_name, validity, price_label, operator, phone, first_name, status, created_at, updated_at)
  VALUES (@id, @package_name, @validity, @price_label, @operator, @phone, @first_name, 'pending_first', @now, @now)
`);
const getRequest = db.prepare("SELECT * FROM requests WHERE id = ?");
const updateRequest = db.prepare("UPDATE requests SET status = ?, decision_reason = ?, updated_at = ? WHERE id = ?");
const addSecondName = db.prepare("UPDATE requests SET second_name = ?, status = 'pending_second', updated_at = ? WHERE id = ?");

async function telegram(method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || "Telegram API request failed");
  return data.result;
}

function adminKeyboard(id, stage) {
  if (stage === "first") {
    return { inline_keyboard: [[
      { text: "APPROVE", callback_data: `a1:${id}` },
      { text: "REJECT", callback_data: `r1:${id}` }
    ]] };
  }
  return { inline_keyboard: [
    [
      { text: "APPROVE", callback_data: `a2:${id}` },
      { text: "REJECT", callback_data: `r2:${id}` }
    ],
    [
      { text: "Wrong First Name", callback_data: `why_wrong_first:${id}` },
      { text: "Incorrect Second Name", callback_data: `why_wrong_second:${id}` }
    ],
    [
      { text: "Second Name Expired", callback_data: `why_expired:${id}` },
      { text: "Insufficient Details", callback_data: `why_incomplete:${id}` }
    ]
  ] };
}

function requestText(row, stage) {
  const lines = [
    stage === "first" ? "NEW CUSTOMER ENQUIRY — FIRST REVIEW" : "CUSTOMER ENQUIRY — SECOND REVIEW",
    `Package: ${row.package_name}`,
    `Validity: ${row.validity}`,
    `Price: ${row.price_label}`,
    `Operator: ${row.operator}`,
    `Phone: ${row.phone}`,
    `First name: ${row.first_name}`
  ];
  if (stage === "second") lines.push(`Second name: ${row.second_name || "—"}`);
  lines.push("", `Request ID: ${row.id}`, "", "Do not request OTPs, mobile-money PINs, passwords, or security codes.");
  return lines.join("\n");
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

app.get("/", (_req, res) => res.json({ service: "Telegram approval backend", status: "online" }));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/api/requests", async (req, res) => {
  try {
    const { packageName, validity, priceLabel, operator, phone, firstName } = req.body || {};
    if (![packageName, validity, priceLabel, operator, phone, firstName].every(v => typeof v === "string" && v.trim())) {
      return res.status(400).json({ error: "Please complete all required fields." });
    }
    if (!["Airtel Money", "Orange Money"].includes(operator)) return res.status(400).json({ error: "Unsupported operator." });
    if (!/^\+243[89]\d{8}$/.test(phone)) return res.status(400).json({ error: "Enter a valid DRC mobile number." });
    if (!/^[A-Za-z0-9]{4}$/.test(firstName)) return res.status(400).json({ error: "First name must contain exactly four letters or numbers." });
    if (packageName.length > 40 || validity.length > 30 || priceLabel.length > 30) return res.status(400).json({ error: "Invalid package details." });
    if (!ADMIN_CHAT_ID()) return res.status(503).json({ error: "The administrator account is not configured yet." });

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    insertRequest.run({
      id, package_name: packageName.trim(), validity: validity.trim(),
      price_label: priceLabel.trim(), operator, phone, first_name: firstName.trim(), now
    });
    const row = getRequest.get(id);
    await telegram("sendMessage", {
      chat_id: ADMIN_CHAT_ID(),
      text: requestText(row, "first"),
      reply_markup: adminKeyboard(id, "first")
    });
    res.status(201).json({ requestId: id, status: "pending_first" });
  } catch (error) {
    console.error("Create request failed:", error.message);
    res.status(502).json({ error: "Could not send the enquiry for review. Please try again later." });
  }
});

app.get("/api/requests/:id", (req, res) => {
  const row = getRequest.get(req.params.id);
  if (!row) return res.status(404).json({ error: "Request not found." });
  res.json({ status: row.status, reason: row.decision_reason || null });
});

app.post("/api/requests/:id/second-name", async (req, res) => {
  try {
    const secondName = String(req.body?.secondName || "").trim();
    if (!/^[A-Za-z0-9]{1,40}$/.test(secondName)) {
      return res.status(400).json({ error: "Enter a valid second name using letters or numbers." });
    }
    const row = getRequest.get(req.params.id);
    if (!row || row.status !== "awaiting_second_name") {
      return res.status(409).json({ error: "This enquiry is not ready for a second-name review." });
    }
    addSecondName.run(secondName, new Date().toISOString(), row.id);
    const updated = getRequest.get(row.id);
    await telegram("sendMessage", {
      chat_id: ADMIN_CHAT_ID(),
      text: requestText(updated, "second"),
      reply_markup: adminKeyboard(row.id, "second")
    });
    res.status(201).json({ status: "pending_second" });
  } catch (error) {
    console.error("Second-name submission failed:", error.message);
    res.status(502).json({ error: "Could not send the details for review. Please try again later." });
  }
});

app.post("/telegram/webhook", async (req, res) => {
  if (!safeEqual(req.get("x-telegram-bot-api-secret-token"), WEBHOOK_SECRET)) {
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  const update = req.body || {};
  try {
    if (update.message?.text?.startsWith("/start")) {
      const chatId = String(update.message.chat.id);
      await telegram("sendMessage", {
        chat_id: chatId,
        text: `Your bot is active. Your Telegram chat ID is: ${chatId}\n\nAdd this as ADMIN_CHAT_ID in Render Environment, then restart the service. Keep your bot token private.`
      });
      return;
    }

    const callback = update.callback_query;
    if (!callback) return;
    const adminId = ADMIN_CHAT_ID();
    const senderId = String(callback.from?.id || "");
    const messageChatId = String(callback.message?.chat?.id || "");
    if (!adminId || senderId !== adminId || messageChatId !== adminId) {
      await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Not authorised.", show_alert: true });
      return;
    }

    const [action, id] = String(callback.data || "").split(":");
    const row = getRequest.get(id);
    if (!row) {
      await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Request not found.", show_alert: true });
      return;
    }

    let nextStatus = row.status;
    let reason = null;
    if (action === "a1" && row.status === "pending_first") nextStatus = "awaiting_second_name";
    else if (action === "r1" && row.status === "pending_first") nextStatus = "rejected";
    else if (action === "a2" && row.status === "pending_second") nextStatus = "approved";
    else if (action === "r2" && row.status === "pending_second") nextStatus = "rejected";
    else if (row.status === "pending_second" && action.startsWith("why_")) {
      nextStatus = "rejected";
      reason = ({
        why_wrong_first: "Wrong First Name",
        why_wrong_second: "Incorrect Second Name",
        why_expired: "Second Name Expired",
        why_incomplete: "Insufficient Details"
      })[action] || null;
    } else {
      await telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: "This enquiry has already been handled.",
        show_alert: true
      });
      return;
    }

    updateRequest.run(nextStatus, reason, new Date().toISOString(), id);
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Decision saved." });
    const label = reason ? `REJECTED: ${reason}` : nextStatus.replaceAll("_", " ").toUpperCase();
    await telegram("editMessageReplyMarkup", {
      chat_id: adminId,
      message_id: callback.message.message_id,
      reply_markup: { inline_keyboard: [] }
    });
    await telegram("sendMessage", { chat_id: adminId, text: `Enquiry ${id}: ${label}` });
  } catch (error) {
    console.error("Webhook processing failed:", error.message);
  }
});

app.listen(PORT, async () => {
  console.log(`Approval backend listening on ${PORT}`);
  const base = process.env.RENDER_EXTERNAL_URL;
  if (base) {
    try {
      await telegram("setWebhook", {
        url: `${base}/telegram/webhook`,
        secret_token: WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"]
      });
      console.log("Telegram webhook registered.");
    } catch (error) {
      console.error("Webhook registration failed:", error.message);
    }
  } else {
    console.log("RENDER_EXTERNAL_URL not set; webhook registration skipped.");
  }
});
