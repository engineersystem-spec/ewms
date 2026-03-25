const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const tls = require("tls");
const { URL } = require("url");

const ROOT = fs.existsSync(path.join(process.cwd(), "ewms", "public")) ? path.join(process.cwd(), "ewms") : __dirname;
const DATA_DIR = path.join(ROOT, "data");
const PUBLIC_DIR = path.join(ROOT, "public");
const DB_FILE = path.join(DATA_DIR, "db.json");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

const sessions = new Map();
const notificationClients = new Set();
let emailPollTimer = null;

function defaultPaymentSettings() {
  return {
    daraja: {
      environment: "sandbox",
      consumerKey: "",
      consumerSecret: "",
      shortcode: "",
      passkey: "",
      publicBaseUrl: "",
      b2cShortcode: "",
      b2cInitiator: "",
      b2cSecurityCredential: "",
      b2cCommandId: "BusinessPayment",
    },
    stripe: {
      publishableKey: "",
      secretKey: "",
      currency: "kes",
    },
  };
}

function defaultEmailSettings() {
  return {
    address: "engineersystem1200@gmail.com",
    displayName: "Engineer System",
    appPassword: "",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    pollSeconds: 60,
  };
}

function getStoredPaymentSettings() {
  return {
    ...defaultPaymentSettings(),
    ...(db?.paymentSettings || {}),
    daraja: {
      ...defaultPaymentSettings().daraja,
      ...(db?.paymentSettings?.daraja || {}),
    },
    stripe: {
      ...defaultPaymentSettings().stripe,
      ...(db?.paymentSettings?.stripe || {}),
    },
  };
}

function getStoredEmailSettings() {
  return {
    ...defaultEmailSettings(),
    ...(db?.emailSettings || {}),
  };
}

function getConfigValue(envKey, storedValue, fallback = "") {
  return process.env[envKey] || storedValue || fallback;
}

function getPaymentConfig() {
  const settings = getStoredPaymentSettings();
  const darajaConsumerKey = getConfigValue("DARAJA_CONSUMER_KEY", settings.daraja.consumerKey);
  const darajaConsumerSecret = getConfigValue("DARAJA_CONSUMER_SECRET", settings.daraja.consumerSecret);
  const darajaShortcode = getConfigValue("DARAJA_SHORTCODE", settings.daraja.shortcode);
  const darajaPasskey = getConfigValue("DARAJA_PASSKEY", settings.daraja.passkey);
  const publicBaseUrl = getConfigValue("PUBLIC_BASE_URL", settings.daraja.publicBaseUrl);
  const b2cShortcode = getConfigValue("DARAJA_B2C_SHORTCODE", settings.daraja.b2cShortcode);
  const b2cInitiator = getConfigValue("DARAJA_B2C_INITIATOR", settings.daraja.b2cInitiator);
  const b2cSecurityCredential = getConfigValue(
    "DARAJA_B2C_SECURITY_CREDENTIAL",
    settings.daraja.b2cSecurityCredential
  );
  const stripeSecretKey = getConfigValue("STRIPE_SECRET_KEY", settings.stripe.secretKey);
  const stripePublishableKey = getConfigValue("STRIPE_PUBLISHABLE_KEY", settings.stripe.publishableKey);

  return {
    daraja: {
      enabled: Boolean(
        darajaConsumerKey &&
          darajaConsumerSecret &&
          darajaShortcode &&
          darajaPasskey &&
          publicBaseUrl
      ),
      environment: getConfigValue("DARAJA_ENV", settings.daraja.environment, "sandbox"),
      shortcode: darajaShortcode,
      publicBaseUrl,
      b2cEnabled: Boolean(
        darajaConsumerKey &&
          darajaConsumerSecret &&
          b2cShortcode &&
          b2cInitiator &&
          b2cSecurityCredential &&
          publicBaseUrl
      ),
    },
    stripe: {
      enabled: Boolean(stripeSecretKey && stripePublishableKey),
      publishableKey: stripePublishableKey,
      currency: getConfigValue("STRIPE_CURRENCY", settings.stripe.currency, "kes"),
    },
  };
}

function getDarajaBaseUrl() {
  const settings = getStoredPaymentSettings();
  return getConfigValue("DARAJA_ENV", settings.daraja.environment, "sandbox") === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";
}

function darajaTimestamp() {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const hh = String(now.getUTCHours()).padStart(2, "0");
  const mi = String(now.getUTCMinutes()).padStart(2, "0");
  const ss = String(now.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}${hh}${mi}${ss}`;
}

function normalizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("254")) return digits;
  if (digits.startsWith("0")) return `254${digits.slice(1)}`;
  return digits;
}

async function getDarajaAccessToken() {
  const settings = getStoredPaymentSettings();
  const consumerKey = getConfigValue("DARAJA_CONSUMER_KEY", settings.daraja.consumerKey);
  const consumerSecret = getConfigValue("DARAJA_CONSUMER_SECRET", settings.daraja.consumerSecret);
  if (!consumerKey || !consumerSecret) {
    throw new Error("Daraja credentials are not configured");
  }

  const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");
  const response = await fetch(`${getDarajaBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`, {
    method: "GET",
    headers: {
      Authorization: `Basic ${auth}`,
    },
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error(payload.errorMessage || "Failed to get Daraja access token");
  }

  return payload.access_token;
}

async function initiateStkPush(phoneNumber, amount, description) {
  const settings = getStoredPaymentSettings();
  const accessToken = await getDarajaAccessToken();
  const timestamp = darajaTimestamp();
  const shortcode = getConfigValue("DARAJA_SHORTCODE", settings.daraja.shortcode);
  const passkey = getConfigValue("DARAJA_PASSKEY", settings.daraja.passkey);
  const publicBaseUrl = getConfigValue("PUBLIC_BASE_URL", settings.daraja.publicBaseUrl);
  const callbackUrl = `${publicBaseUrl.replace(/\/$/, "")}/api/webhooks/daraja/stk`;
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
  const normalizedPhone = normalizePhone(phoneNumber);

  const response = await fetch(`${getDarajaBaseUrl()}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: "CustomerPayBillOnline",
      Amount: Math.round(Number(amount)),
      PartyA: normalizedPhone,
      PartyB: shortcode,
      PhoneNumber: normalizedPhone,
      CallBackURL: callbackUrl,
      AccountReference: "EWMS-WALLET",
      TransactionDesc: description || "EWMS wallet top-up",
    }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ResponseCode !== "0") {
    throw new Error(payload.errorMessage || payload.ResponseDescription || "STK push failed");
  }

  return payload;
}

async function initiateB2CPayment(phoneNumber, amount, remarks) {
  const settings = getStoredPaymentSettings();
  const accessToken = await getDarajaAccessToken();
  const publicBaseUrl = getConfigValue("PUBLIC_BASE_URL", settings.daraja.publicBaseUrl);
  const resultUrl = `${publicBaseUrl.replace(/\/$/, "")}/api/webhooks/daraja/b2c-result`;
  const timeoutUrl = `${publicBaseUrl.replace(/\/$/, "")}/api/webhooks/daraja/b2c-timeout`;
  const normalizedPhone = normalizePhone(phoneNumber);
  const response = await fetch(`${getDarajaBaseUrl()}/mpesa/b2c/v1/paymentrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      InitiatorName: getConfigValue("DARAJA_B2C_INITIATOR", settings.daraja.b2cInitiator),
      SecurityCredential: getConfigValue(
        "DARAJA_B2C_SECURITY_CREDENTIAL",
        settings.daraja.b2cSecurityCredential
      ),
      CommandID: getConfigValue("DARAJA_B2C_COMMAND_ID", settings.daraja.b2cCommandId, "BusinessPayment"),
      Amount: Math.round(Number(amount)),
      PartyA: getConfigValue("DARAJA_B2C_SHORTCODE", settings.daraja.b2cShortcode),
      PartyB: normalizedPhone,
      Remarks: remarks || "EWMS worker payment",
      QueueTimeOutURL: timeoutUrl,
      ResultURL: resultUrl,
      Occasion: "EWMS Payroll",
    }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ResponseCode !== "0") {
    throw new Error(payload.errorMessage || payload.ResponseDescription || "B2C payment request failed");
  }

  return payload;
}

async function stripeRequest(endpoint, method = "GET", body = null) {
  const settings = getStoredPaymentSettings();
  const secretKey = getConfigValue("STRIPE_SECRET_KEY", settings.stripe.secretKey);
  if (!secretKey) {
    throw new Error("Stripe is not configured");
  }

  const response = await fetch(`https://api.stripe.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error?.message || "Stripe request failed");
  }

  return payload;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function hashPassword(password) {
  return crypto.createHash("sha256").update(password).digest("hex");
}

function generateId(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

function defaultDatabase() {
  const now = new Date().toISOString();
  return {
    meta: { lastSeededAt: now },
    users: [
      {
        id: "admin-1",
        username: "admin",
        email: "admin@ewms.local",
        passwordHash: hashPassword("admin123"),
        fullName: "System Administrator",
        role: "Administrator",
        createdAt: now,
      },
    ],
    projects: [
      {
        id: "project-1",
        name: "Nairobi Bypass Upgrade",
        location: "Nairobi",
        startDate: "2026-03-01",
        endDate: "2026-08-30",
        status: "Active",
        dailyRateDefault: 1800,
        description: "Road expansion workforce coordination project.",
        createdAt: now,
      },
      {
        id: "project-2",
        name: "Mombasa Port Drainage",
        location: "Mombasa",
        startDate: "2026-02-15",
        endDate: "2026-06-15",
        status: "Planning",
        dailyRateDefault: 2200,
        description: "Drainage installation and maintenance works.",
        createdAt: now,
      },
    ],
    workers: [
      {
        id: "worker-1",
        projectId: "project-1",
        fullName: "John Otieno",
        nationalId: "31455678",
        phone: "254712345678",
        role: "Excavator Operator",
        dayRate: 2000,
        nightRate: 3000,
        dailyRate: 2000,
        walletBalance: 5500,
        mpesaNumber: "254712345678",
        active: true,
        createdAt: now,
      },
      {
        id: "worker-2",
        projectId: "project-1",
        fullName: "Mary Akinyi",
        nationalId: "27894561",
        phone: "254723456789",
        role: "Site Supervisor",
        dayRate: 2600,
        nightRate: 3900,
        dailyRate: 2600,
        walletBalance: 3200,
        mpesaNumber: "254723456789",
        active: true,
        createdAt: now,
      },
      {
        id: "worker-3",
        projectId: "project-2",
        fullName: "David Mwangi",
        nationalId: "33567120",
        phone: "254734567890",
        role: "Plumber",
        dayRate: 1900,
        nightRate: 2850,
        dailyRate: 1900,
        walletBalance: 0,
        mpesaNumber: "254734567890",
        active: true,
        createdAt: now,
      },
    ],
    attendance: [
      {
        id: "attendance-1",
        workerId: "worker-1",
        projectId: "project-1",
        date: "2026-03-18",
        status: "Present",
        dayUnits: 1,
        nightUnits: 0,
        hoursWorked: 8,
        notes: "",
        createdAt: now,
      },
      {
        id: "attendance-2",
        workerId: "worker-2",
        projectId: "project-1",
        date: "2026-03-18",
        status: "Present",
        dayUnits: 1,
        nightUnits: 0.5,
        hoursWorked: 9,
        notes: "Late site inspection",
        createdAt: now,
      },
      {
        id: "attendance-3",
        workerId: "worker-3",
        projectId: "project-2",
        date: "2026-03-18",
        status: "Absent",
        dayUnits: 0,
        nightUnits: 0,
        hoursWorked: 0,
        notes: "Sick leave",
        createdAt: now,
      },
    ],
    payments: [
      {
        id: "payment-1",
        workerId: "worker-1",
        projectId: "project-1",
        amount: 4000,
        method: "Wallet",
        status: "Completed",
        reference: "WALLET-SEED-1",
        notes: "Weekly payout",
        paidAt: now,
        createdAt: now,
      },
      {
        id: "payment-2",
        workerId: "worker-2",
        projectId: "project-1",
        amount: 2600,
        method: "MPesa",
        status: "Completed",
        reference: "MPESA-SEED-1",
        notes: "Shift settlement",
        paidAt: now,
        createdAt: now,
      },
    ],
    walletTransactions: [
      {
        id: "wallet-1",
        workerId: "worker-1",
        amount: 4000,
        type: "credit",
        description: "Seed wallet top-up",
        createdAt: now,
      },
      {
        id: "wallet-2",
        workerId: "worker-2",
        amount: 3200,
        type: "credit",
        description: "Seed wallet top-up",
        createdAt: now,
      },
    ],
    systemWallet: {
      balance: 250000,
      transactions: [
        {
          id: "system-wallet-1",
          type: "credit",
          method: "MPesa",
          amount: 250000,
          description: "Opening system wallet funding",
          createdAt: now,
        },
      ],
    },
    paymentSettings: defaultPaymentSettings(),
    emailSettings: defaultEmailSettings(),
    emails: [],
    notifications: [
      {
        id: "notification-1",
        title: "System Ready",
        message: "EWMS notifications are active and will appear here in real time.",
        type: "info",
        read: false,
        createdAt: now,
      },
    ],
  };
}

function loadDb() {
  ensureDataDir();
  if (!fs.existsSync(DB_FILE)) {
    const seeded = defaultDatabase();
    fs.writeFileSync(DB_FILE, JSON.stringify(seeded, null, 2));
    return seeded;
  }
  const loaded = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  let changed = false;

  if (!Array.isArray(loaded.users) || loaded.users.length === 0) {
    const legacyAdmins = Array.isArray(loaded.admins) ? loaded.admins : [];
    loaded.users = legacyAdmins.length
      ? legacyAdmins.map((admin) => ({
          id: admin.id || generateId("user"),
          username: String(admin.username || "").trim() || String(admin.fullName || "user").toLowerCase().replace(/\s+/g, ""),
          email: String(admin.email || `${String(admin.username || "admin").trim()}@ewms.local`).trim().toLowerCase(),
          passwordHash: admin.passwordHash,
          fullName: String(admin.fullName || "System User").trim(),
          role: String(admin.role || "Administrator").trim(),
          createdAt: admin.createdAt || new Date().toISOString(),
        }))
      : defaultDatabase().users;
    changed = true;
  }

  loaded.users = loaded.users.map((user, index) => {
    const email = String(
      user.email || `${String(user.username || `user${index + 1}`).trim() || `user${index + 1}`}@ewms.local`
    )
      .trim()
      .toLowerCase();
    return {
      ...user,
      username: String(user.username || email.split("@")[0] || `user${index + 1}`).trim(),
      email,
      fullName: String(user.fullName || "System User").trim(),
      role: String(user.role || "Administrator").trim(),
      createdAt: user.createdAt || new Date().toISOString(),
    };
  });

  loaded.workers = (loaded.workers || []).map((worker) => {
    const dayRate = Number(worker.dayRate ?? worker.dailyRate ?? 0);
    const nightRate = Number(worker.nightRate ?? Math.round(dayRate * 1.5));
    if (worker.dayRate !== dayRate || worker.nightRate !== nightRate || worker.dailyRate !== dayRate) {
      changed = true;
    }
    return {
      ...worker,
      dayRate,
      nightRate,
      dailyRate: dayRate,
    };
  });

  loaded.attendance = (loaded.attendance || []).map((record) => {
    const dayUnits =
      record.dayUnits !== undefined ? Number(record.dayUnits) : record.status === "Present" ? 1 : 0;
    const nightUnits = Number(record.nightUnits ?? 0);
    const hoursWorked =
      record.hoursWorked !== undefined ? Number(record.hoursWorked) : (dayUnits + nightUnits) * 8;
    if (
      record.dayUnits !== dayUnits ||
      record.nightUnits !== nightUnits ||
      record.hoursWorked !== hoursWorked
    ) {
      changed = true;
    }
    return {
      ...record,
      dayUnits,
      nightUnits,
      hoursWorked,
    };
  });

  if (!loaded.systemWallet) {
    loaded.systemWallet = {
      balance: 0,
      transactions: [],
    };
    changed = true;
  }

  const baseSettings = defaultPaymentSettings();
  loaded.paymentSettings = {
    ...baseSettings,
    ...(loaded.paymentSettings || {}),
    daraja: {
      ...baseSettings.daraja,
      ...(loaded.paymentSettings?.daraja || {}),
    },
    stripe: {
      ...baseSettings.stripe,
      ...(loaded.paymentSettings?.stripe || {}),
    },
  };
  loaded.emailSettings = {
    ...defaultEmailSettings(),
    ...(loaded.emailSettings || {}),
  };
  if (loaded.emailSettings.address === "engineersystem@gmail.com") {
    loaded.emailSettings.address = "engineersystem1200@gmail.com";
    changed = true;
  }
  loaded.emails = (loaded.emails || []).map((item) => ({
    ...item,
    received: Boolean(item.received),
  }));

  loaded.systemWallet.balance = Number(loaded.systemWallet.balance || 0);
  loaded.systemWallet.transactions = (loaded.systemWallet.transactions || []).map((item) => ({
    ...item,
    amount: Number(item.amount || 0),
  }));
  if (!Array.isArray(loaded.notifications)) {
    loaded.notifications = [];
    changed = true;
  }

  loaded.notifications = loaded.notifications.map((item) => ({
    ...item,
    read: Boolean(item.read),
  }));

  if (loaded.notifications.length === 0) {
    loaded.notifications.unshift({
      id: generateId("notification"),
      title: "System Ready",
      message: "EWMS notifications are active and will appear here in real time.",
      type: "info",
      read: false,
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(DB_FILE, JSON.stringify(loaded, null, 2));
  }

  return loaded;
}

function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

let db = loadDb();
startEmailPolling();

function parseCookies(request) {
  const header = request.headers.cookie || "";
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
      })
  );
}

function getSessionUser(request) {
  const token = parseCookies(request).ewms_session;
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  return db.users.find((user) => user.id === session.userId) || null;
}

function sendJson(response, statusCode, payload, extraHeaders = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  response.end(JSON.stringify(payload));
}

function sendText(response, statusCode, text, contentType = "text/plain; charset=utf-8") {
  response.writeHead(statusCode, { "Content-Type": contentType });
  response.end(text);
}

function parseBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.length > 1_000_000) reject(new Error("Request body too large"));
    });
    request.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    request.on("error", reject);
  });
}

function requireAuth(request, response) {
  const user = getSessionUser(request);
  if (!user) {
    sendJson(response, 401, { error: "Authentication required" });
    return null;
  }
  return user;
}

function validatePresence(value, field) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`${field} is required`);
  }
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function projectExists(projectId) {
  return db.projects.some((project) => project.id === projectId);
}

function getWorker(workerId) {
  return db.workers.find((worker) => worker.id === workerId);
}

function calculatePayrollPreview() {
  return db.workers.map((worker) => {
    const workerAttendance = db.attendance.filter(
      (record) => record.workerId === worker.id && record.status === "Present"
    );
    const dayUnitsWorked = workerAttendance.reduce((sum, record) => sum + Number(record.dayUnits || 0), 0);
    const nightUnitsWorked = workerAttendance.reduce((sum, record) => sum + Number(record.nightUnits || 0), 0);
    const dayRate = Number(worker.dayRate ?? worker.dailyRate ?? 0);
    const nightRate = Number(worker.nightRate ?? Math.round(dayRate * 1.5));
    const dayEarned = dayUnitsWorked * dayRate;
    const nightEarned = nightUnitsWorked * nightRate;
    const earned = dayEarned + nightEarned;
    const paid = db.payments
      .filter((payment) => payment.workerId === worker.id && payment.status === "Completed")
      .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
    return {
      workerId: worker.id,
      workerName: worker.fullName,
      projectId: worker.projectId,
      daysPresent: workerAttendance.length,
      dayUnitsWorked,
      nightUnitsWorked,
      dayRate,
      nightRate,
      dayEarned,
      nightEarned,
      earned,
      paid,
      outstanding: earned - paid,
    };
  });
}

function createPaymentRecord(worker, amount, method, notes) {
  return {
    id: generateId("payment"),
    workerId: worker.id,
    projectId: worker.projectId,
    amount,
    method,
    status: "Completed",
    reference:
      method === "MPesa"
        ? `MPESA-${crypto.randomBytes(3).toString("hex").toUpperCase()}`
        : `WALLET-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
    recipientPhone: worker.mpesaNumber || worker.phone || "",
    notes: String(notes || "").trim(),
    paidAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  };
}

function ensureSystemWalletFunds(amount) {
  if (Number(db.systemWallet?.balance || 0) < amount) {
    throw new Error("Insufficient system wallet balance");
  }
}

function recordSystemWalletTransaction(type, method, amount, description, metadata = {}) {
  const transaction = {
    id: generateId("system-wallet"),
    type,
    method,
    amount: Number(amount || 0),
    description: String(description || "").trim(),
    createdAt: new Date().toISOString(),
    ...metadata,
  };
  db.systemWallet.transactions.unshift(transaction);
  return transaction;
}

function dashboardSummary() {
  const payroll = calculatePayrollPreview();
  const outstanding = payroll.reduce((sum, item) => sum + item.outstanding, 0);
  const walletBalance = db.workers.reduce((sum, worker) => sum + Number(worker.walletBalance || 0), 0);
  const systemWalletBalance = Number(db.systemWallet?.balance || 0);
  const today = new Date().toISOString().slice(0, 10);
  const presentToday = db.attendance.filter(
    (record) => record.date === today && record.status === "Present"
  ).length;

  return {
    totals: {
      projects: db.projects.length,
      workers: db.workers.length,
      attendance: db.attendance.length,
      payments: db.payments.length,
      walletBalance,
      systemWalletBalance,
      outstandingPayroll: outstanding,
      presentToday,
    },
    payroll,
    recentPayments: [...db.payments].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6),
  };
}

function pushNotificationEvent(notification) {
  const payload = `data: ${JSON.stringify(notification)}\n\n`;
  for (const client of notificationClients) {
    try {
      client.write(payload);
    } catch {}
  }
}

function createNotification(title, message, type = "info", metadata = {}) {
  const notification = {
    id: generateId("notification"),
    title: String(title || "").trim(),
    message: String(message || "").trim(),
    type: String(type || "info").trim(),
    read: false,
    createdAt: new Date().toISOString(),
    ...metadata,
  };
  db.notifications.unshift(notification);
  db.notifications = db.notifications.slice(0, 40);
  pushNotificationEvent(notification);
  return notification;
}

function sanitizeEmailSettings(settings) {
  const effective = settings || getStoredEmailSettings();
  return {
    address: effective.address,
    displayName: effective.displayName,
    smtpHost: effective.smtpHost,
    smtpPort: Number(effective.smtpPort || 465),
    imapHost: effective.imapHost,
    imapPort: Number(effective.imapPort || 993),
    pollSeconds: Number(effective.pollSeconds || 60),
    configured: Boolean(effective.address && effective.appPassword),
  };
}

function ensureSmtpLine(socket, buffer, line) {
  socket.write(`${line}\r\n`);
  return waitForSmtpResponse(buffer);
}

function waitForSmtpResponse(buffer) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const poll = () => {
      const match = buffer.value.match(/(^|\r\n)(\d{3})([\s-])([^\r\n]*)(?:\r\n|$)/);
      if (match) {
        const code = Number(match[2]);
        const separator = match[3];
        if (separator === " ") {
          buffer.value = buffer.value.slice(match.index + match[0].length);
          if (code >= 400) return reject(new Error(match[4] || "SMTP request failed"));
          return resolve({ code, text: match[4] || "" });
        }
      }
      if (Date.now() - startedAt > 15000) return reject(new Error("SMTP server timed out"));
      setTimeout(poll, 25);
    };
    poll();
  });
}

async function sendEmailThroughGmail({ to, subject, message }) {
  const settings = getStoredEmailSettings();
  if (!settings.address || !settings.appPassword) {
    throw new Error("System email is not configured yet. Save the Gmail app password first.");
  }

  await new Promise((resolve, reject) => {
    const socket = tls.connect(
      Number(settings.smtpPort || 465),
      settings.smtpHost || "smtp.gmail.com",
      { servername: settings.smtpHost || "smtp.gmail.com" },
      () => {}
    );
    const buffer = { value: "" };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer.value += chunk;
    });
    socket.on("error", reject);

    (async () => {
      try {
        await waitForSmtpResponse(buffer);
        await ensureSmtpLine(socket, buffer, `EHLO localhost`);
        await ensureSmtpLine(socket, buffer, `AUTH LOGIN`);
        await ensureSmtpLine(socket, buffer, Buffer.from(settings.address).toString("base64"));
        await ensureSmtpLine(socket, buffer, Buffer.from(settings.appPassword).toString("base64"));
        await ensureSmtpLine(socket, buffer, `MAIL FROM:<${settings.address}>`);
        await ensureSmtpLine(socket, buffer, `RCPT TO:<${to}>`);
        await ensureSmtpLine(socket, buffer, `DATA`);
        const data = [
          `From: ${settings.displayName || "Engineer System"} <${settings.address}>`,
          `To: <${to}>`,
          `Subject: ${subject}`,
          `Date: ${new Date().toUTCString()}`,
          `MIME-Version: 1.0`,
          `Content-Type: text/plain; charset=utf-8`,
          ``,
          `${message}`,
          `.`,
        ].join("\r\n");
        socket.write(`${data}\r\n`);
        await waitForSmtpResponse(buffer);
        socket.write("QUIT\r\n");
        socket.end();
        resolve();
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    })();
  });
}

function waitForImapTagged(buffer, tag) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const poll = () => {
      const okRegex = new RegExp(`(^|\\r\\n)${tag} OK([\\s\\S]*?)(\\r\\n|$)`);
      const noRegex = new RegExp(`(^|\\r\\n)${tag} (NO|BAD) ([^\\r\\n]*)`);
      const okMatch = buffer.value.match(okRegex);
      const noMatch = buffer.value.match(noRegex);
      if (noMatch) {
        buffer.value = "";
        return reject(new Error(noMatch[3] || "IMAP request failed"));
      }
      if (okMatch) {
        const payload = buffer.value;
        buffer.value = "";
        return resolve(payload);
      }
      if (Date.now() - startedAt > 15000) return reject(new Error("IMAP server timed out"));
      setTimeout(poll, 25);
    };
    poll();
  });
}

async function pollInboxEmails() {
  const settings = getStoredEmailSettings();
  if (!settings.address || !settings.appPassword) return;

  const result = await new Promise((resolve, reject) => {
    const socket = tls.connect(
      Number(settings.imapPort || 993),
      settings.imapHost || "imap.gmail.com",
      { servername: settings.imapHost || "imap.gmail.com" },
      () => {}
    );
    const buffer = { value: "" };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer.value += chunk;
    });
    socket.on("error", reject);

    (async () => {
      try {
        await new Promise((resolveGreeting, rejectGreeting) => {
          const startedAt = Date.now();
          const poll = () => {
            if (/\* OK/.test(buffer.value)) return resolveGreeting();
            if (Date.now() - startedAt > 10000) return rejectGreeting(new Error("IMAP greeting timed out"));
            setTimeout(poll, 25);
          };
          poll();
        });
        socket.write(`a1 LOGIN "${settings.address}" "${settings.appPassword}"\r\n`);
        await waitForImapTagged(buffer, "a1");
        socket.write(`a2 SELECT INBOX\r\n`);
        await waitForImapTagged(buffer, "a2");
        socket.write(`a3 SEARCH UNSEEN\r\n`);
        const searchPayload = await waitForImapTagged(buffer, "a3");
        const searchMatch = searchPayload.match(/\* SEARCH\s*(.*)\r\n/i);
        const ids = (searchMatch?.[1] || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(-5);
        const emails = [];
        for (const id of ids) {
          socket.write(`a4 FETCH ${id} BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)]\r\n`);
          const fetchPayload = await waitForImapTagged(buffer, "a4");
          const fromMatch = fetchPayload.match(/From:\s*([^\r\n]+)/i);
          const subjectMatch = fetchPayload.match(/Subject:\s*([^\r\n]+)/i);
          const dateMatch = fetchPayload.match(/Date:\s*([^\r\n]+)/i);
          emails.push({
            externalId: `imap-${id}`,
            from: (fromMatch?.[1] || "Unknown sender").trim(),
            subject: (subjectMatch?.[1] || "No subject").trim(),
            date: (dateMatch?.[1] || new Date().toUTCString()).trim(),
          });
        }
        socket.write("a9 LOGOUT\r\n");
        socket.end();
        resolve(emails);
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    })();
  });

  let changed = false;
  for (const item of result) {
    if (db.emails.some((email) => email.externalId === item.externalId)) continue;
    const email = {
      id: generateId("email"),
      externalId: item.externalId,
      direction: "inbound",
      from: item.from,
      to: settings.address,
      subject: item.subject,
      message: "Received in Gmail inbox",
      status: "received",
      received: true,
      createdAt: new Date(item.date).toISOString(),
    };
    db.emails.unshift(email);
    createNotification("New Email Received", `${email.from} sent: ${email.subject}`, "info", { emailId: email.id });
    changed = true;
  }
  if (changed) saveDb(db);
}

function startEmailPolling() {
  if (emailPollTimer) clearInterval(emailPollTimer);
  emailPollTimer = null;
  const settings = getStoredEmailSettings();
  if (!settings.address || !settings.appPassword) return;
  const intervalMs = Math.max(30, Number(settings.pollSeconds || 60)) * 1000;
  emailPollTimer = setInterval(() => {
    pollInboxEmails().catch(() => {});
  }, intervalMs);
  pollInboxEmails().catch(() => {});
}

function isEmailConfigured() {
  const settings = getStoredEmailSettings();
  return Boolean(settings.address && settings.appPassword);
}

function serveStaticFile(requestPath, response) {
  const target = requestPath === "/" ? "/index.html" : requestPath;
  const safePath = path.normalize(target).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    sendText(response, 404, "Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentTypes = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
  };
  sendText(response, 200, fs.readFileSync(filePath), contentTypes[ext] || "application/octet-stream");
}

async function handleApi(request, response, url) {
  if (request.method === "POST" && url.pathname === "/api/auth/login") {
    const body = await parseBody(request);
    validatePresence(body.email, "Email");
    validatePresence(body.password, "Password");
    const user = db.users.find(
      (item) => normalizeEmail(item.email) === normalizeEmail(body.email) && item.passwordHash === hashPassword(body.password)
    );
    if (!user) return sendJson(response, 401, { error: "Invalid email or password" });

    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { userId: user.id, createdAt: new Date().toISOString() });
    return sendJson(
      response,
      200,
      { user: { id: user.id, username: user.username, email: user.email, fullName: user.fullName, role: user.role } },
      { "Set-Cookie": `ewms_session=${token}; HttpOnly; SameSite=Lax; Path=/` }
    );
  }

  if (request.method === "POST" && url.pathname === "/api/auth/register") {
    const body = await parseBody(request);
    validatePresence(body.email, "Email");
    validatePresence(body.password, "Password");
    validatePresence(body.confirmPassword, "Confirm password");
    const email = normalizeEmail(body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address");
    if (String(body.password).length < 6) throw new Error("Password must be at least 6 characters");
    if (String(body.password) !== String(body.confirmPassword)) throw new Error("Passwords do not match");
    if (db.users.some((item) => normalizeEmail(item.email) === email)) {
      throw new Error("An account with that email already exists");
    }

    const fullName = String(body.fullName || email.split("@")[0].replace(/[._-]+/g, " ")).trim();
    const user = {
      id: generateId("user"),
      username: email.split("@")[0],
      email,
      passwordHash: hashPassword(body.password),
      fullName: fullName
        .split(" ")
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" "),
      role: "Administrator",
      createdAt: new Date().toISOString(),
    };
    db.users.unshift(user);
    createNotification("New Account Created", `${user.email} successfully created an EWMS account.`, "success");
    saveDb(db);
    return sendJson(response, 201, {
      message: "Account created successfully. You can now sign in.",
      user: { id: user.id, email: user.email, fullName: user.fullName, role: user.role },
    });
  }

  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
    const token = parseCookies(request).ewms_session;
    if (token) sessions.delete(token);
    return sendJson(response, 200, { ok: true }, { "Set-Cookie": "ewms_session=; HttpOnly; Max-Age=0; Path=/" });
  }

  if (request.method === "GET" && url.pathname === "/api/auth/session") {
    const user = getSessionUser(request);
    return sendJson(response, 200, {
      user: user ? { id: user.id, username: user.username, email: user.email, fullName: user.fullName, role: user.role } : null,
    });
  }

  if (request.method === "GET" && url.pathname === "/api/payment-config") {
    return sendJson(response, 200, getPaymentConfig());
  }

  if (request.method === "GET" && url.pathname === "/api/health") {
    return sendJson(response, 200, {
      ok: true,
      service: "ewms",
      time: new Date().toISOString(),
    });
  }

  if (request.method === "POST" && url.pathname === "/api/webhooks/daraja/stk") {
    const body = await parseBody(request);
    const callback = body?.Body?.stkCallback || {};
    const checkoutRequestId = callback.CheckoutRequestID;
    const resultCode = Number(callback.ResultCode || 0);
    const transaction = (db.systemWallet.transactions || []).find(
      (item) => item.checkoutRequestId === checkoutRequestId
    );

    if (!transaction) {
      return sendJson(response, 200, { ok: true, ignored: true });
    }

    if (resultCode === 0 && transaction.status !== "completed") {
      transaction.status = "completed";
      db.systemWallet.balance += Number(transaction.amount || 0);
      createNotification(
        "MPesa Wallet Top-up Completed",
        `${transaction.sourcePhone || "Customer"} funded the system wallet with KES ${Number(transaction.amount || 0)}`,
        "success"
      );
    } else if (resultCode !== 0) {
      transaction.status = "failed";
      transaction.failureReason = String(callback.ResultDesc || "STK push failed");
      createNotification(
        "MPesa Wallet Top-up Failed",
        String(callback.ResultDesc || "STK push failed"),
        "danger"
      );
    }

    saveDb(db);
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/webhooks/daraja/b2c-result") {
    const body = await parseBody(request);
    const result = body?.Result || {};
    const conversationId = result.ConversationID;
    const payment = (db.payments || []).find((item) => item.conversationId === conversationId);
    if (payment) {
      payment.providerStatus = Number(result.ResultCode || 0) === 0 ? "completed" : "failed";
      payment.providerMessage = String(result.ResultDesc || "");
      if (payment.providerStatus === "failed" && !payment.refundedToWallet) {
        db.systemWallet.balance += Number(payment.amount || 0);
        payment.refundedToWallet = true;
        recordSystemWalletTransaction(
          "credit",
          payment.method,
          payment.amount,
          `Refund for failed B2C payment to ${payment.recipientPhone || "worker"}`,
          { workerId: payment.workerId, projectId: payment.projectId }
        );
      }
      createNotification(
        payment.providerStatus === "completed" ? "Worker Payment Completed" : "Worker Payment Failed",
        payment.providerStatus === "completed"
          ? `Payment of KES ${Number(payment.amount || 0)} sent to ${payment.recipientPhone || "worker"}`
          : String(result.ResultDesc || "B2C payment failed"),
        payment.providerStatus === "completed" ? "success" : "danger"
      );
      saveDb(db);
    }
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/webhooks/daraja/b2c-timeout") {
    return sendJson(response, 200, { ok: true });
  }

  const user = requireAuth(request, response);
  if (!user) return;

  if (request.method === "GET" && url.pathname === "/api/bootstrap") {
    return sendJson(response, 200, {
      user: { id: user.id, username: user.username, fullName: user.fullName, role: user.role },
      users: db.users.map((item) => ({
        id: item.id,
        email: item.email,
        fullName: item.fullName,
        role: item.role,
        createdAt: item.createdAt,
      })),
      projects: db.projects,
      workers: db.workers,
      attendance: db.attendance,
      payments: db.payments,
      walletTransactions: db.walletTransactions,
      systemWallet: db.systemWallet,
      paymentConfig: getPaymentConfig(),
      paymentSettings: db.paymentSettings,
      emailSettings: sanitizeEmailSettings(db.emailSettings),
      emails: db.emails.slice(0, 30),
      notifications: db.notifications.slice(0, 12),
      reports: dashboardSummary(),
    });
  }

  if (request.method === "GET" && url.pathname === "/api/notifications") {
    return sendJson(response, 200, db.notifications.slice(0, 20));
  }

  if (request.method === "GET" && url.pathname === "/api/emails") {
    return sendJson(response, 200, db.emails.slice(0, 50));
  }

  if (request.method === "GET" && url.pathname === "/api/email-settings") {
    return sendJson(response, 200, sanitizeEmailSettings(db.emailSettings));
  }

  if (request.method === "POST" && url.pathname === "/api/email-settings") {
    const body = await parseBody(request);
    const current = getStoredEmailSettings();
    db.emailSettings = {
      ...current,
      address: String(body.address || current.address || "engineersystem@gmail.com").trim(),
      displayName: String(body.displayName || current.displayName || "Engineer System").trim(),
      smtpHost: String(body.smtpHost || current.smtpHost || "smtp.gmail.com").trim(),
      smtpPort: Number(body.smtpPort || current.smtpPort || 465),
      imapHost: String(body.imapHost || current.imapHost || "imap.gmail.com").trim(),
      imapPort: Number(body.imapPort || current.imapPort || 993),
      pollSeconds: Number(body.pollSeconds || current.pollSeconds || 60),
      appPassword: String(body.appPassword || "").trim() || current.appPassword || "",
    };
    startEmailPolling();
    createNotification("Email Settings Saved", "System email settings were updated.", "info");
    saveDb(db);
    return sendJson(response, 200, {
      message: "Email settings saved",
      emailSettings: sanitizeEmailSettings(db.emailSettings),
    });
  }

  if (request.method === "POST" && url.pathname === "/api/emails/send") {
    const body = await parseBody(request);
    validatePresence(body.to, "Recipient email");
    validatePresence(body.subject, "Subject");
    validatePresence(body.message, "Message");
    const to = String(body.to).trim();
    const subject = String(body.subject).trim();
    const message = String(body.message).trim();
    let status = "sent";
    let deliveryMessage = "Email sent successfully";

    if (isEmailConfigured()) {
      try {
        await sendEmailThroughGmail({ to, subject, message });
      } catch (error) {
        status = "failed";
        deliveryMessage = `Email could not be sent through Gmail: ${error.message}`;
      }
    } else {
      status = "saved-local";
      deliveryMessage = "Email saved locally. Add a Gmail app password in Email Settings for live sending.";
    }

    const email = {
      id: generateId("email"),
      direction: "outbound",
      from: getStoredEmailSettings().address,
      to,
      subject,
      message,
      status,
      received: false,
      createdAt: new Date().toISOString(),
    };
    db.emails.unshift(email);
    createNotification(
      status === "failed" ? "Email Sending Failed" : "Email Saved",
      `${status === "failed" ? "Attempted" : "Prepared"} message to ${email.to}: ${email.subject}`,
      status === "failed" ? "danger" : "success",
      { emailId: email.id }
    );
    saveDb(db);
    return sendJson(response, 201, {
      ...email,
      message: deliveryMessage,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/emails/sync") {
    let syncMessage = "Inbox sync completed";
    if (isEmailConfigured()) {
      try {
        await pollInboxEmails();
      } catch (error) {
        syncMessage = `Inbox sync failed: ${error.message}`;
        createNotification("Inbox Sync Failed", syncMessage, "danger");
      }
    } else {
      syncMessage = "Inbox sync needs a Gmail app password in Email Settings. Local email records are still available.";
      createNotification("Inbox Sync Needs Setup", syncMessage, "info");
    }
    saveDb(db);
    return sendJson(response, 200, {
      message: syncMessage,
      emails: db.emails.slice(0, 50),
      notifications: db.notifications.slice(0, 20),
    });
  }

  if (request.method === "POST" && url.pathname === "/api/notifications/read-all") {
    db.notifications = (db.notifications || []).map((item) => ({ ...item, read: true }));
    saveDb(db);
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "GET" && url.pathname === "/api/notifications/stream") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    response.write("retry: 3000\n\n");
    notificationClients.add(response);
    request.on("close", () => {
      notificationClients.delete(response);
      response.end();
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/payment-settings") {
    return sendJson(response, 200, db.paymentSettings || defaultPaymentSettings());
  }

  if (request.method === "POST" && url.pathname === "/api/payment-settings") {
    const body = await parseBody(request);
    const current = getStoredPaymentSettings();
    db.paymentSettings = {
      daraja: {
        ...current.daraja,
        environment: String(body.daraja?.environment || current.daraja.environment || "sandbox").trim(),
        consumerKey: String(body.daraja?.consumerKey || "").trim(),
        consumerSecret: String(body.daraja?.consumerSecret || "").trim(),
        shortcode: String(body.daraja?.shortcode || "").trim(),
        passkey: String(body.daraja?.passkey || "").trim(),
        publicBaseUrl: String(body.daraja?.publicBaseUrl || "").trim(),
        b2cShortcode: String(body.daraja?.b2cShortcode || "").trim(),
        b2cInitiator: String(body.daraja?.b2cInitiator || "").trim(),
        b2cSecurityCredential: String(body.daraja?.b2cSecurityCredential || "").trim(),
        b2cCommandId: String(body.daraja?.b2cCommandId || current.daraja.b2cCommandId || "BusinessPayment").trim(),
      },
      stripe: {
        ...current.stripe,
        publishableKey: String(body.stripe?.publishableKey || "").trim(),
        secretKey: String(body.stripe?.secretKey || "").trim(),
        currency: String(body.stripe?.currency || current.stripe.currency || "kes").trim().toLowerCase(),
      },
    };
    createNotification("Payment Settings Saved", "Daraja and card gateway settings were updated by the administrator.", "info");
    saveDb(db);
    return sendJson(response, 200, {
      message: "Payment settings saved",
      paymentSettings: db.paymentSettings,
      paymentConfig: getPaymentConfig(),
    });
  }

  if (request.method === "GET" && url.pathname === "/api/reports/summary") {
    return sendJson(response, 200, dashboardSummary());
  }

  if (request.method === "GET" && url.pathname === "/api/projects") return sendJson(response, 200, db.projects);
  if (request.method === "GET" && url.pathname === "/api/workers") return sendJson(response, 200, db.workers);
  if (request.method === "GET" && url.pathname === "/api/attendance") return sendJson(response, 200, db.attendance);
  if (request.method === "GET" && url.pathname === "/api/payments") return sendJson(response, 200, db.payments);
  if (request.method === "GET" && url.pathname === "/api/wallet") return sendJson(response, 200, db.walletTransactions);
  if (request.method === "GET" && url.pathname === "/api/system-wallet") return sendJson(response, 200, db.systemWallet);

  if (request.method === "POST" && url.pathname === "/api/projects") {
    const body = await parseBody(request);
    validatePresence(body.name, "Project name");
    const project = {
      id: generateId("project"),
      name: String(body.name).trim(),
      location: String(body.location || "").trim(),
      startDate: String(body.startDate || ""),
      endDate: String(body.endDate || ""),
      status: String(body.status || "Planning"),
      dailyRateDefault: Number(body.dailyRateDefault || 0),
      description: String(body.description || "").trim(),
      createdAt: new Date().toISOString(),
    };
    db.projects.unshift(project);
    createNotification("Project Added", `${project.name} has been saved successfully.`, "success");
    saveDb(db);
    return sendJson(response, 201, project);
  }

  if (request.method === "PUT" && url.pathname.startsWith("/api/projects/")) {
    const id = url.pathname.split("/").pop();
    const body = await parseBody(request);
    const project = db.projects.find((item) => item.id === id);
    if (!project) return sendJson(response, 404, { error: "Project not found" });
    Object.assign(project, {
      name: String(body.name ?? project.name).trim(),
      location: String(body.location ?? project.location).trim(),
      startDate: String(body.startDate ?? project.startDate),
      endDate: String(body.endDate ?? project.endDate),
      status: String(body.status ?? project.status),
      dailyRateDefault: Number(body.dailyRateDefault ?? project.dailyRateDefault),
      description: String(body.description ?? project.description).trim(),
      updatedAt: new Date().toISOString(),
    });
    createNotification("Project Updated", `${project.name} was updated.`, "info");
    saveDb(db);
    return sendJson(response, 200, project);
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/api/projects/")) {
    const id = url.pathname.split("/").pop();
    const workerIds = db.workers.filter((worker) => worker.projectId === id).map((worker) => worker.id);
    db.projects = db.projects.filter((item) => item.id !== id);
    db.workers = db.workers.filter((worker) => worker.projectId !== id);
    db.attendance = db.attendance.filter(
      (item) => item.projectId !== id && !workerIds.includes(item.workerId)
    );
    db.payments = db.payments.filter(
      (item) => item.projectId !== id && !workerIds.includes(item.workerId)
    );
    db.walletTransactions = db.walletTransactions.filter((item) => !workerIds.includes(item.workerId));
    createNotification("Project Deleted", `A project and ${workerIds.length} linked workers were removed.`, "danger");
    saveDb(db);
    return sendJson(response, 200, {
      ok: true,
      deletedProjectId: id,
      deletedWorkers: workerIds.length,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/workers") {
    const body = await parseBody(request);
    validatePresence(body.fullName, "Worker name");
    validatePresence(body.projectId, "Project");
    if (!projectExists(body.projectId)) throw new Error("Selected project does not exist");
    const worker = {
      id: generateId("worker"),
      projectId: String(body.projectId),
      fullName: String(body.fullName).trim(),
      nationalId: String(body.nationalId || "").trim(),
      phone: String(body.phone || "").trim(),
      role: String(body.role || "").trim(),
      dayRate: Number(body.dayRate ?? body.dailyRate ?? 0),
      nightRate: Number(body.nightRate ?? Math.round(Number(body.dayRate ?? body.dailyRate ?? 0) * 1.5)),
      dailyRate: Number(body.dayRate ?? body.dailyRate ?? 0),
      walletBalance: Number(body.walletBalance || 0),
      mpesaNumber: String(body.mpesaNumber || body.phone || "").trim(),
      active: body.active !== false,
      createdAt: new Date().toISOString(),
    };
    db.workers.unshift(worker);
    if (worker.walletBalance > 0) {
      db.walletTransactions.unshift({
        id: generateId("wallet"),
        workerId: worker.id,
        amount: worker.walletBalance,
        type: "credit",
        description: "Opening wallet balance",
        createdAt: new Date().toISOString(),
      });
    }
    createNotification("Worker Added", `${worker.fullName} was added to ${projectExists(worker.projectId) ? db.projects.find((item) => item.id === worker.projectId)?.name || "the selected project" : "a project"}.`, "success");
    saveDb(db);
    return sendJson(response, 201, worker);
  }

  if (request.method === "PUT" && url.pathname.startsWith("/api/workers/")) {
    const id = url.pathname.split("/").pop();
    const body = await parseBody(request);
    const worker = db.workers.find((item) => item.id === id);
    if (!worker) return sendJson(response, 404, { error: "Worker not found" });
    const nextProjectId = String(body.projectId ?? worker.projectId);
    if (!projectExists(nextProjectId)) throw new Error("Selected project does not exist");
    Object.assign(worker, {
      projectId: nextProjectId,
      fullName: String(body.fullName ?? worker.fullName).trim(),
      nationalId: String(body.nationalId ?? worker.nationalId).trim(),
      phone: String(body.phone ?? worker.phone).trim(),
      role: String(body.role ?? worker.role).trim(),
      dayRate: Number(body.dayRate ?? body.dailyRate ?? worker.dayRate ?? worker.dailyRate),
      nightRate: Number(
        body.nightRate ??
          worker.nightRate ??
          Math.round(Number(body.dayRate ?? body.dailyRate ?? worker.dayRate ?? worker.dailyRate) * 1.5)
      ),
      dailyRate: Number(body.dayRate ?? body.dailyRate ?? worker.dayRate ?? worker.dailyRate),
      walletBalance: Number(body.walletBalance ?? worker.walletBalance),
      mpesaNumber: String(body.mpesaNumber ?? worker.mpesaNumber).trim(),
      active: body.active ?? worker.active,
    });
    createNotification("Worker Updated", `${worker.fullName}'s details were updated.`, "info");
    saveDb(db);
    return sendJson(response, 200, worker);
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/api/workers/")) {
    const id = url.pathname.split("/").pop();
    db.workers = db.workers.filter((item) => item.id !== id);
    db.attendance = db.attendance.filter((item) => item.workerId !== id);
    db.payments = db.payments.filter((item) => item.workerId !== id);
    db.walletTransactions = db.walletTransactions.filter((item) => item.workerId !== id);
    createNotification("Worker Deleted", "A worker profile and linked records were deleted.", "danger");
    saveDb(db);
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/attendance") {
    const body = await parseBody(request);
    validatePresence(body.workerId, "Worker");
    validatePresence(body.date, "Date");
    const worker = getWorker(body.workerId);
    if (!worker) throw new Error("Selected worker does not exist");
    const duplicate = db.attendance.some((item) => item.workerId === body.workerId && item.date === body.date);
    if (duplicate) throw new Error("Attendance already exists for this worker on that date");
    const record = {
      id: generateId("attendance"),
      workerId: worker.id,
      projectId: worker.projectId,
      date: String(body.date),
      status: String(body.status || "Present"),
      dayUnits: Number(body.dayUnits ?? (body.status === "Present" ? 1 : 0)),
      nightUnits: Number(body.nightUnits || 0),
      hoursWorked: Number(body.hoursWorked || 0),
      notes: String(body.notes || "").trim(),
      createdAt: new Date().toISOString(),
    };
    record.hoursWorked = Number(body.hoursWorked ?? (record.dayUnits + record.nightUnits) * 8);
    db.attendance.unshift(record);
    createNotification("Attendance Saved", `Attendance for ${worker.fullName} on ${record.date} was saved.`, "success");
    saveDb(db);
    return sendJson(response, 201, record);
  }

  if (request.method === "POST" && url.pathname === "/api/attendance/bulk") {
    const body = await parseBody(request);
    validatePresence(body.date, "Date");
    if (!Array.isArray(body.records) || body.records.length === 0) {
      throw new Error("At least one attendance record is required");
    }

    const created = [];
    const updated = [];
    for (const item of body.records) {
      validatePresence(item.workerId, "Worker");
      const worker = getWorker(item.workerId);
      if (!worker) throw new Error("Selected worker does not exist");

      const existing = db.attendance.find(
        (entry) => entry.workerId === worker.id && entry.date === String(body.date)
      );
      if (existing) {
        existing.projectId = worker.projectId;
        existing.status = String(item.status || "Present");
        existing.dayUnits = Number(item.dayUnits ?? (item.status === "Present" ? 1 : 0));
        existing.nightUnits = Number(item.nightUnits || 0);
        existing.hoursWorked = Number(item.hoursWorked ?? (existing.dayUnits + existing.nightUnits) * 8);
        existing.notes = String(item.notes || "").trim();
        updated.push(existing);
      } else {
        const record = {
          id: generateId("attendance"),
          workerId: worker.id,
          projectId: worker.projectId,
          date: String(body.date),
          status: String(item.status || "Present"),
          dayUnits: Number(item.dayUnits ?? (item.status === "Present" ? 1 : 0)),
          nightUnits: Number(item.nightUnits || 0),
          hoursWorked: Number(item.hoursWorked || 0),
          notes: String(item.notes || "").trim(),
          createdAt: new Date().toISOString(),
        };
        record.hoursWorked = Number(item.hoursWorked ?? (record.dayUnits + record.nightUnits) * 8);
        db.attendance.unshift(record);
        created.push(record);
      }
    }

    createNotification(
      "Attendance Batch Saved",
      `${created.length} new attendance records and ${updated.length} updates were saved for ${body.date}.`,
      "success"
    );
    saveDb(db);
    return sendJson(response, 201, {
      message: "Attendance saved successfully",
      createdCount: created.length,
      updatedCount: updated.length,
      records: { created, updated },
    });
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/api/attendance/")) {
    const id = url.pathname.split("/").pop();
    db.attendance = db.attendance.filter((item) => item.id !== id);
    createNotification("Attendance Deleted", "One attendance record was removed.", "danger");
    saveDb(db);
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/payments") {
    const body = await parseBody(request);
    validatePresence(body.workerId, "Worker");
    validatePresence(body.amount, "Amount");
    const worker = getWorker(body.workerId);
    if (!worker) throw new Error("Selected worker does not exist");
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Amount must be greater than zero");
    const method = String(body.method || "Wallet");
    ensureSystemWalletFunds(amount);
    const payoutMethod = method === "MPesa" && getPaymentConfig().daraja.b2cEnabled ? "MPesa-B2C" : method;
    const payment = createPaymentRecord(
      worker,
      amount,
      payoutMethod,
      [body.notes, method === "MPesa" ? `Sent to ${worker.mpesaNumber || worker.phone || "saved number"}` : ""]
        .filter(Boolean)
        .join(" | ")
    );
    db.systemWallet.balance -= amount;
    recordSystemWalletTransaction(
      "debit",
      payoutMethod,
      amount,
      `Payment to ${worker.fullName}`,
      { workerId: worker.id, projectId: worker.projectId, recipientPhone: payment.recipientPhone }
    );
    if (method === "MPesa" && getPaymentConfig().daraja.b2cEnabled) {
      const b2c = await initiateB2CPayment(
        worker.mpesaNumber || worker.phone,
        amount,
        body.notes || `Payroll payment to ${worker.fullName}`
      );
      payment.providerStatus = "processing";
      payment.originatorConversationId = b2c.OriginatorConversationID || "";
      payment.conversationId = b2c.ConversationID || "";
      payment.providerMessage = b2c.ResponseDescription || "";
    }
    db.payments.unshift(payment);
    createNotification(
      "Worker Payment Created",
      `Payment of KES ${amount} prepared for ${worker.fullName}.`,
      method === "MPesa" ? "info" : "success"
    );
    saveDb(db);
    return sendJson(response, 201, payment);
  }

  if (request.method === "POST" && url.pathname === "/api/payments/bulk") {
    const body = await parseBody(request);
    validatePresence(body.projectId, "Project");
    if (!projectExists(body.projectId)) throw new Error("Selected project does not exist");
    if (!Array.isArray(body.payments) || body.payments.length === 0) {
      throw new Error("At least one worker payment is required");
    }

    const method = String(body.method || "Wallet");
    const notePrefix = String(body.notes || "").trim();
    const created = [];

    for (const item of body.payments) {
      validatePresence(item.workerId, "Worker");
      const worker = getWorker(item.workerId);
      if (!worker || worker.projectId !== body.projectId) {
        throw new Error("Worker does not belong to the selected project");
      }

      const amount = Number(item.amount);
      if (!Number.isFinite(amount) || amount <= 0) continue;
      ensureSystemWalletFunds(amount);

      const payoutMethod = method === "MPesa" && getPaymentConfig().daraja.b2cEnabled ? "MPesa-B2C" : method;
      const payment = createPaymentRecord(
        worker,
        amount,
        payoutMethod,
        [
          notePrefix,
          item.notes,
          method === "MPesa" ? `Sent to ${worker.mpesaNumber || worker.phone || "saved number"}` : "",
        ]
          .filter(Boolean)
          .join(" | ")
      );
      db.systemWallet.balance -= amount;
      recordSystemWalletTransaction(
        "debit",
        payoutMethod,
        amount,
        `Bulk payment to ${worker.fullName}`,
        { workerId: worker.id, projectId: worker.projectId, recipientPhone: payment.recipientPhone }
      );
      if (method === "MPesa" && getPaymentConfig().daraja.b2cEnabled) {
        const b2c = await initiateB2CPayment(
          worker.mpesaNumber || worker.phone,
          amount,
          item.notes || notePrefix || `Payroll payment to ${worker.fullName}`
        );
        payment.providerStatus = "processing";
        payment.originatorConversationId = b2c.OriginatorConversationID || "";
        payment.conversationId = b2c.ConversationID || "";
        payment.providerMessage = b2c.ResponseDescription || "";
      }

      db.payments.unshift(payment);
      created.push(payment);
    }

    if (created.length === 0) {
      throw new Error("No valid worker payments were submitted");
    }

    createNotification(
      "Bulk Payroll Saved",
      `${created.length} worker payments were recorded for the selected project.`,
      "success"
    );
    saveDb(db);
    return sendJson(response, 201, {
      message: "Bulk payments recorded",
      count: created.length,
      payments: created,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/system-wallet/topup") {
    const body = await parseBody(request);
    validatePresence(body.amount, "Amount");
    validatePresence(body.method, "Method");
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Amount must be greater than zero");
    db.systemWallet.balance += amount;
    const transaction = recordSystemWalletTransaction(
      "credit",
      String(body.method),
      amount,
      String(body.description || "System wallet top-up").trim()
    );
    createNotification("System Wallet Funded", `System wallet received KES ${amount} via ${String(body.method)}`, "success");
    saveDb(db);
    return sendJson(response, 201, transaction);
  }

  if (request.method === "POST" && url.pathname === "/api/system-wallet/topup/mpesa") {
    const body = await parseBody(request);
    validatePresence(body.phoneNumber, "MPesa number");
    validatePresence(body.amount, "Amount");
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Amount must be greater than zero");
    if (!getPaymentConfig().daraja.enabled) {
      throw new Error("Daraja STK push is not configured yet. Add Daraja credentials and PUBLIC_BASE_URL.");
    }

    const stk = await initiateStkPush(body.phoneNumber, amount, body.description || "EWMS wallet top-up");
    const pending = recordSystemWalletTransaction(
      "credit",
      "MPesa",
      amount,
      String(body.description || "Pending MPesa wallet top-up"),
      {
        status: "pending",
        sourcePhone: normalizePhone(body.phoneNumber),
        checkoutRequestId: stk.CheckoutRequestID || "",
        merchantRequestId: stk.MerchantRequestID || "",
      }
    );
    createNotification(
      "STK Push Sent",
      `An MPesa prompt was sent to ${normalizePhone(body.phoneNumber)} for KES ${amount}.`,
      "info"
    );
    saveDb(db);
    return sendJson(response, 201, {
      message: stk.CustomerMessage || "STK push sent",
      transaction: pending,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/system-wallet/topup/card") {
    const body = await parseBody(request);
    if (!getPaymentConfig().stripe.enabled) {
      throw new Error(
        "Real card charging is not configured yet. Add STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY to enable it."
      );
    }
    throw new Error("Use the Stripe Elements card flow.");
  }

  if (request.method === "POST" && url.pathname === "/api/system-wallet/topup/card/create-intent") {
    const body = await parseBody(request);
    validatePresence(body.amount, "Amount");
    validatePresence(body.cardholderName, "Cardholder name");
    if (!getPaymentConfig().stripe.enabled) {
      throw new Error(
        "Real card charging is not configured yet. Add STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY to enable it."
      );
    }

    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Amount must be greater than zero");

    const form = new URLSearchParams();
    form.set("amount", String(Math.round(amount * 100)));
    form.set("currency", (getPaymentConfig().stripe.currency || "kes").toLowerCase());
    form.set("automatic_payment_methods[enabled]", "true");
    form.set("description", String(body.description || "System wallet top-up via Card").trim());
    form.set("metadata[purpose]", "system_wallet_topup");
    form.set("metadata[walletAmount]", String(amount));
    form.set("metadata[cardholderName]", String(body.cardholderName).trim());

    const intent = await stripeRequest("/v1/payment_intents", "POST", form.toString());
    return sendJson(response, 201, {
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      publishableKey: getPaymentConfig().stripe.publishableKey,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/system-wallet/topup/card/finalize") {
    const body = await parseBody(request);
    validatePresence(body.paymentIntentId, "Payment intent");
    if (!getPaymentConfig().stripe.enabled) {
      throw new Error("Stripe is not configured");
    }

    const intent = await stripeRequest(`/v1/payment_intents/${encodeURIComponent(body.paymentIntentId)}`);
    if (intent.status !== "succeeded") {
      throw new Error(`Card payment is not complete yet. Current status: ${intent.status}`);
    }

    const existing = (db.systemWallet.transactions || []).find(
      (item) => item.paymentIntentId === intent.id
    );
    if (existing) {
      return sendJson(response, 200, {
        ok: true,
        alreadyProcessed: true,
        balance: db.systemWallet.balance,
        transaction: existing,
      });
    }

    const amount = Number(intent.metadata?.walletAmount || 0);
    db.systemWallet.balance += amount;
    const transaction = recordSystemWalletTransaction(
      "credit",
      "Card",
      amount,
      intent.description || "System wallet top-up via Card",
      {
        status: "completed",
        paymentIntentId: intent.id,
        cardholderName: intent.metadata?.cardholderName || "",
      }
    );
    createNotification("Card Wallet Top-up Completed", `System wallet received KES ${amount} by card.`, "success");
    saveDb(db);
    return sendJson(response, 201, {
      ok: true,
      balance: db.systemWallet.balance,
      transaction,
    });
  }


  if (request.method === "POST" && url.pathname === "/api/payments/mpesa-simulate") {
    const body = await parseBody(request);
    validatePresence(body.workerId, "Worker");
    validatePresence(body.amount, "Amount");
    const worker = getWorker(body.workerId);
    if (!worker) throw new Error("Selected worker does not exist");
    const amount = Number(body.amount);
    ensureSystemWalletFunds(amount);
    const payment = createPaymentRecord(
      worker,
      amount,
      "MPesa",
      `Simulated Daraja payout | Sent to ${worker.mpesaNumber || worker.phone || "saved number"}`
    );
    payment.reference = `SIM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    db.systemWallet.balance -= amount;
    recordSystemWalletTransaction(
      "debit",
      "MPesa",
      amount,
      `Simulated MPesa payment to ${worker.fullName}`,
      { workerId: worker.id, projectId: worker.projectId, recipientPhone: payment.recipientPhone }
    );
    db.payments.unshift(payment);
    createNotification("Simulated MPesa Payment", `Simulated payout of KES ${amount} was sent to ${payment.recipientPhone || "worker"}.`, "info");
    saveDb(db);
    return sendJson(response, 201, {
      message: `Simulated MPesa payment sent to ${worker.mpesaNumber || worker.phone || "worker number"}`,
      payment,
    });
  }

  return sendJson(response, 404, { error: "API route not found" });
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname.startsWith("/api/")) return await handleApi(request, response, url);
    serveStaticFile(url.pathname, response);
  } catch (error) {
    sendJson(response, 400, { error: error.message || "Unexpected server error" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`EWMS server running at http://${HOST}:${PORT}`);
});
