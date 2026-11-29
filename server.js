const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

let nodemailer = null;
let webpush = null;
try { nodemailer = require("nodemailer"); } catch (_) {}
try { webpush = require("web-push"); } catch (_) {}

const app = express();
app.use(express.json({ limit: "6mb" }));
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "db.json");

const defaultData = {
  school: null,
  users: [],
  machines: [],
  borrowRequests: [],
  cargos: [],
  snacks: [],
  dutyPhotos: { girl: null, boy: null },
  gymWeekly: [
    { id: "g1", day: "Pazartesi", hours: "08:00 - 22:00", note: "Genel kullanım" },
    { id: "g2", day: "Salı", hours: "08:00 - 22:00", note: "Genel kullanım" },
    { id: "g3", day: "Çarşamba", hours: "08:00 - 22:00", note: "Genel kullanım" },
    { id: "g4", day: "Perşembe", hours: "08:00 - 22:00", note: "Genel kullanım" },
    { id: "g5", day: "Cuma", hours: "08:00 - 22:00", note: "Genel kullanım" },
    { id: "g6", day: "Cumartesi", hours: "09:00 - 21:00", note: "Genel kullanım" },
    { id: "g7", day: "Pazar", hours: "09:00 - 21:00", note: "Genel kullanım" }
  ],
  diningReviews: [],
  complaints: [],
  messages: [],
  pushSubscriptions: [],
  lastResetMailPreview: null
};

function readDB() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(defaultData, null, 2), "utf8");
    return JSON.parse(JSON.stringify(defaultData));
  }
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    return { ...JSON.parse(JSON.stringify(defaultData)), ...raw };
  } catch {
    return JSON.parse(JSON.stringify(defaultData));
  }
}

function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), "utf8");
}

function generateTempPassword() {
  return crypto.randomBytes(4).toString("hex");
}

async function sendResetEmail(toEmail, username, newPassword, schoolName) {
  const subject = `${schoolName || "Yurt Sistemi"} - Yeni Yönetici Şifresi`;
  const text = `Merhaba,\n\nYönetici hesabınız için yeni giriş bilgileri oluşturuldu:\nKullanıcı Adı: ${username}\nYeni Şifre: ${newPassword}\n\nGiriş yaptıktan sonra şifrenizi güncelleyebilirsiniz.`;

  if (nodemailer && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true",
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: toEmail,
      subject,
      text
    });
    return { sentViaSmtp: true, to: toEmail, username, newPassword };
  }

  return { sentViaSmtp: false, to: toEmail, username, newPassword, subject, text };
}

async function triggerPushToAll(db, title, body, filterFn = null) {
  if (!webpush || !process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;
  webpush.setVapidDetails(
    process.env.VAPID_EMAIL || "mailto:admin@example.com",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  const subs = Array.isArray(db.pushSubscriptions) ? db.pushSubscriptions : [];
  const targets = filterFn ? subs.filter(filterFn) : subs;
  const payload = JSON.stringify({ title, body });
  const validSubs = [];

  for (const sub of subs) {
    if (!targets.includes(sub)) {
      validSubs.push(sub);
      continue;
    }
    try {
      await webpush.sendNotification(sub.subscription, payload);
      validSubs.push(sub);
    } catch (err) {
      if (err.statusCode !== 404 && err.statusCode !== 410) {
        validSubs.push(sub);
      }
    }
  }
  db.pushSubscriptions = validSubs;
}

app.get("/api/state", (req, res) => {
  const db = readDB();
  const safeUsers = db.users.map(({ pass, ...rest }) => rest);
  res.json({
    ...db,
    users: safeUsers,
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY || ""
  });
});

app.post("/api/push/subscribe", (req, res) => {
  const { userId, role, gender, subscription } = req.body || {};
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: "Geçersiz bildirim aboneliği." });
  }
  const db = readDB();
  db.pushSubscriptions = (db.pushSubscriptions || []).filter(
    s => s.subscription && s.subscription.endpoint !== subscription.endpoint
  );
  db.pushSubscriptions.push({
    userId: userId || null,
    role: role || null,
    gender: gender || null,
    subscription
  });
  writeDB(db);
  res.json({ ok: true });
});

app.post("/api/auth/register", (req, res) => {
  const body = req.body || {};
  const type = body.type;
  const name = String(body.name || "").trim();
  const username = String(body.username || "").trim();
  const pass = String(body.pass || "");

  if (!name || username.length < 3 || /\s/.test(username) || pass.length < 4) {
    return res.status(400).json({ error: "Ad soyad, boşluksuz en az 3 karakter kullanıcı adı ve en az 4 karakter şifre girin." });
  }

  const db = readDB();
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(400).json({ error: "Bu kullanıcı adı zaten kullanımda." });
  }

  if (type === "school_admin") {
    const schoolName = String(body.schoolName || "").trim();
    const adminEmail = String(body.adminEmail || "").trim().toLowerCase();
    if (!schoolName || !adminEmail || !adminEmail.includes("@")) {
      return res.status(400).json({ error: "Yurt adı ve geçerli yönetici e-posta adresi zorunludur." });
    }
    if (db.school) {
      return res.status(400).json({ error: "Bu sunucuda zaten kayıtlı bir yurt var." });
    }
    const code = "YURT" + Math.floor(100 + Math.random() * 900);
    db.school = {
      name: schoolName,
      code,
      adminEmail,
      rules: "1. Sessizlik saatlerine uyulmalıdır.\n2. Ortak alanlar temiz bırakılmalıdır.\n3. Çamaşırhane sırasına uyulmalıdır."
    };
    const adminUser = {
      id: "u_" + Date.now(),
      name,
      username,
      pass,
      email: adminEmail,
      role: "school_admin",
      gender: "all",
      status: "approved",
      schoolCode: code,
      room: "Ortak Yönetim"
    };
    db.users.push(adminUser);
    writeDB(db);
    const { pass: _, ...safeUser } = adminUser;
    return res.json({ user: safeUser, schoolCode: code });
  }

  if (!db.school) {
    return res.status(400).json({ error: "Önce yönetici tarafından bir yurt oluşturulmalıdır." });
  }
  const inviteCode = String(body.inviteCode || "").trim();
  if (inviteCode !== db.school.code) {
    return res.status(400).json({ error: "Yurt kodu hatalı." });
  }

  const gender = (type === "student" || type === "belletmen") ? (body.gender === "boy" ? "boy" : "girl") : "all";
  const subject = type === "belletmen" ? (String(body.subject || "").trim() || "Belletmen Hoca") : "";
  const room = type === "student"
    ? (String(body.room || "").trim() || "Oda Belirtilmedi")
    : (type === "belletmen" ? subject : "Kargo Görevlisi");

  const newUser = {
    id: "u_" + Date.now(),
    name,
    username,
    pass,
    role: type,
    gender,
    subject,
    status: "pending",
    schoolCode: inviteCode,
    studentNo: type === "student" ? String(body.studentNo || "").trim() : "",
    className: type === "student" ? String(body.className || "").trim() : "",
    room
  };
  db.users.push(newUser);
  writeDB(db);
  triggerPushToAll(db, "Yeni Kayıt İsteği", `${name} (${room}) onay bekliyor.`, s => s.role === "school_admin");
  const { pass: _, ...safeUser } = newUser;
  res.json({ user: safeUser });
});

app.post("/api/auth/login", (req, res) => {
  const { username, pass } = req.body || {};
  const db = readDB();
  const user = db.users.find(
    u => u.username.toLowerCase() === String(username || "").trim().toLowerCase() && u.pass === String(pass || "")
  );
  if (!user) return res.status(401).json({ error: "Kullanıcı adı veya şifre hatalı." });
  if (user.status !== "approved") return res.status(403).json({ error: "Hesabınız henüz onaylanmadı." });
  const { pass: _, ...safeUser } = user;
  res.json({ user: safeUser });
});

// YÖNETİCİ ŞİFREMİ UNUTTUM: SADECE E-POSTA İLE YENİ ŞİFRE GÖNDERİMİ
app.post("/api/auth/admin-forgot-password", async (req, res) => {
  const emailInput = String((req.body && req.body.email) || "").trim().toLowerCase();
  if (!emailInput || !emailInput.includes("@")) {
    return res.status(400).json({ error: "Lütfen geçerli bir e-posta adresi girin." });
  }

  const db = readDB();
  const adminUser = db.users.find(u => u.role === "school_admin");
  const savedEmail = String((adminUser && adminUser.email) || (db.school && db.school.adminEmail) || "").trim().toLowerCase();

  if (!adminUser || !savedEmail || emailInput !== savedEmail) {
    return res.status(404).json({ error: "Bu e-posta adresiyle kayıtlı yönetici bulunamadı." });
  }

  const newPassword = generateTempPassword();
  adminUser.pass = newPassword;
  adminUser.email = savedEmail;
  if (db.school) db.school.adminEmail = savedEmail;

  const mailResult = await sendResetEmail(
    savedEmail,
    adminUser.username,
    newPassword,
    db.school ? db.school.name : "Akıllı Yurt Sistemi"
  );

  db.lastResetMailPreview = {
    to: savedEmail,
    username: adminUser.username,
    newPassword,
    sentViaSmtp: mailResult.sentViaSmtp,
    sentAt: new Date().toLocaleString("tr-TR")
  };
  writeDB(db);

  res.json({
    ok: true,
    message: mailResult.sentViaSmtp
      ? `Yeni şifreniz ${savedEmail} adresine e-posta olarak gönderildi.`
      : `Yeni şifre üretildi ve ${savedEmail} adresine gönderim kaydı oluşturuldu.`,
    preview: mailResult.sentViaSmtp ? null : db.lastResetMailPreview
  });
});

// YÖNETİCİ TARAFINDAN BELLETMEN / ÖĞRENCİ YENİ KULLANICI ADI & ŞİFRE ATAMA
app.post("/api/admin/reset-user-credentials", (req, res) => {
  const { adminId, targetUserId, newUsername, newPassword } = req.body || {};
  const db = readDB();
  const admin = db.users.find(u => u.id === adminId && u.role === "school_admin");
  if (!admin) return res.status(403).json({ error: "Bu işlem sadece yönetici tarafından yapılabilir." });

  const cleanUser = String(newUsername || "").trim();
  const cleanPass = String(newPassword || "");
  if (cleanUser.length < 3 || /\s/.test(cleanUser) || cleanPass.length < 4) {
    return res.status(400).json({ error: "Yeni kullanıcı adı (en az 3 karakter, boşluksuz) ve şifre (en az 4 karakter) girin." });
  }

  const target = db.users.find(u => u.id === targetUserId && (u.role === "belletmen" || u.role === "student"));
  if (!target) return res.status(404).json({ error: "Hedef kullanıcı bulunamadı." });

  if (db.users.some(u => u.id !== target.id && u.username.toLowerCase() === cleanUser.toLowerCase())) {
    return res.status(400).json({ error: "Bu kullanıcı adı zaten başka bir kullanıcıya ait." });
  }

  target.username = cleanUser;
  target.pass = cleanPass;
  writeDB(db);
  triggerPushToAll(
    db,
    "Yeni Giriş Bilgileri",
    `Yönetici yeni giriş bilgilerinizi tanımladı — Kullanıcı Adı: ${cleanUser} | Şifre: ${cleanPass}`,
    s => s.userId === target.id
  );
  res.json({ ok: true });
});

app.post("/api/admin/approve-user", (req, res) => {
  const { adminId, userId } = req.body || {};
  const db = readDB();
  const admin = db.users.find(u => u.id === adminId && u.role === "school_admin");
  if (!admin) return res.status(403).json({ error: "Yetkiniz yok." });
  const target = db.users.find(u => u.id === userId);
  if (!target) return res.status(404).json({ error: "Kullanıcı bulunamadı." });
  target.status = "approved";
  writeDB(db);
  triggerPushToAll(db, "Kaydınız Onaylandı", "Yurt sistemine giriş yapabilirsiniz.", s => s.userId === target.id);
  res.json({ ok: true });
});

app.post("/api/gym", (req, res) => {
  const { actorId, editId, day, hours, note } = req.body || {};
  const db = readDB();
  const actor = db.users.find(u => u.id === actorId);
  if (!actor || (actor.role !== "school_admin" && actor.role !== "belletmen")) {
    return res.status(403).json({ error: "Yetkiniz yok." });
  }
  if (!day || !String(hours || "").trim()) {
    return res.status(400).json({ error: "Gün ve saat aralığı zorunludur." });
  }

  if (editId) {
    db.gymWeekly = db.gymWeekly.map(item =>
      item.id === editId ? { ...item, day, hours: String(hours).trim(), note: String(note || "").trim() } : item
    );
  } else {
    db.gymWeekly.push({
      id: "gym_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      day,
      hours: String(hours).trim(),
      note: String(note || "").trim()
    });
  }
  writeDB(db);
  triggerPushToAll(db, "Spor Salonu Saati", `${day}: ${String(hours).trim()} ${String(note || "").trim()}`);
  res.json({ ok: true });
});

app.delete("/api/gym/:id", (req, res) => {
  const db = readDB();
  db.gymWeekly = db.gymWeekly.filter(item => item.id !== req.params.id);
  writeDB(db);
  res.json({ ok: true });
});

app.post("/api/snacks", (req, res) => {
  const { actorId, text, gender, photo } = req.body || {};
  const db = readDB();
  const actor = db.users.find(u => u.id === actorId);
  if (!actor || (actor.role !== "school_admin" && actor.role !== "belletmen")) {
    return res.status(403).json({ error: "Yetkiniz yok." });
  }
  if (!String(text || "").trim()) return res.status(400).json({ error: "Duyuru metni girin." });

  const targetGender = actor.role === "belletmen" ? actor.gender : (gender === "boy" ? "boy" : "girl");
  const now = Date.now();
  db.snacks.unshift({
    id: "sn_" + now,
    teacherName: actor.name,
    subject: actor.subject || (actor.role === "belletmen" ? "Belletmen" : "Yönetici"),
    gender: targetGender,
    text: String(text).trim(),
    photo: photo || null,
    createdAt: now,
    expiresAt: now + 4 * 60 * 60 * 1000,
    timeText: new Date(now).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })
  });
  writeDB(db);
  triggerPushToAll(db, "Ara Öğün Duyurusu", String(text).trim(), s => !s.gender || s.gender === targetGender || s.role === "school_admin");
  res.json({ ok: true });
});

app.post("/api/cargo", (req, res) => {
  const { actorId, studentId, note } = req.body || {};
  const db = readDB();
  const actor = db.users.find(u => u.id === actorId);
  if (!actor || !["staff", "school_admin", "belletmen"].includes(actor.role)) {
    return res.status(403).json({ error: "Yetkiniz yok." });
  }
  const student = db.users.find(u => u.id === studentId);
  if (!student) return res.status(404).json({ error: "Öğrenci bulunamadı." });

  db.cargos.unshift({
    id: "c_" + Date.now(),
    studentId: student.id,
    studentName: student.name,
    room: student.room,
    gender: student.gender,
    note: String(note || "").trim(),
    status: "arrived"
  });
  writeDB(db);
  triggerPushToAll(db, "Kargonuz Geldi", `${student.name}: ${String(note || "Danışmadan alabilirsiniz.").trim()}`, s => s.userId === student.id);
  res.json({ ok: true });
});

app.post("/api/messages", (req, res) => {
  const { senderId, text } = req.body || {};
  const db = readDB();
  const sender = db.users.find(u => u.id === senderId);
  if (!sender || !String(text || "").trim()) return res.status(400).json({ error: "Geçersiz mesaj." });
  db.messages.push({
    id: "m_" + Date.now(),
    senderId: sender.id,
    senderName: sender.name,
    senderRole: sender.role,
    text: String(text).trim(),
    timeText: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })
  });
  writeDB(db);
  triggerPushToAll(db, `Yeni Mesaj • ${sender.name}`, String(text).trim(), s => s.userId !== sender.id);
  res.json({ ok: true });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Yurt sunucusu çalışıyor: http://localhost:${PORT}`);
});