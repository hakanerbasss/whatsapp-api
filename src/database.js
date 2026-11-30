// src/database.js — sql.js (saf JavaScript, derleme gerekmez)
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');

// ── MÜŞTERİ TOKEN'INI VERİTABANINDA ŞİFRELEME ────────────────────
// customers.token artık DÜZ METİN DEĞİL: aranabilir (WHERE token=?) olması için SHA-256 özeti
// tutuluyor, gerçek değer ise (panelde yeniden gösterebilmek için) AES-256-GCM ile şifrelenmiş
// halde token_enc sütununda. Anahtar TOKEN_ENC_KEY'den, o da yoksa (mevcut kurulumlar yeniden
// yapılandırma gerektirmesin diye) zaten her kurulumda benzersiz olan JWT_SECRET'ten türetilir.
const ENC_KEY = crypto.createHash('sha256')
  .update(process.env.TOKEN_ENC_KEY || process.env.JWT_SECRET || 'whatsapp-api-secret-2024')
  .digest();

function hashToken(plain) { return crypto.createHash('sha256').update(plain).digest('hex'); }

function encryptValue(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

function decryptValue(b64) {
  const buf = Buffer.from(b64, 'base64');
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// customers satırındaki token_enc'i çözüp token alanına düz metni koyar — çağıranların hepsi
// .token'ı hep düz metin olarak bekliyor, bu yüzden dönüş noktasında tek seferde hallediyoruz.
function withDecryptedToken(row) {
  if (row && row.token_enc) {
    try { row.token = decryptValue(row.token_enc); } catch (e) { /* eski/bozuk veri — token hash olarak kalır */ }
  }
  return row;
}

const DB_PATH = path.join(__dirname, '../data/database.bin');
const DATA_DIR = path.join(__dirname, '../data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let SQL, db;

async function initDb() {
  if (db) return db;
  SQL = await require('sql.js')();
  if (fs.existsSync(DB_PATH)) {
    const data = fs.readFileSync(DB_PATH);
    db = new SQL.Database(data);
  } else {
    db = new SQL.Database();
  }
  createTables();
  migrate();
  // Her yazmada tüm veritabanını diske yeniden yazmak (sql.js'in doğası — artımlı değil,
  // db.export() her seferinde komple bir kopya üretir) veritabanı büyüdükçe pahalılaşıyordu.
  // Artık yazmalar "kirli" işaretlenip en çok ~300ms'de bir TEK seferde diske yazılıyor — art
  // arda gelen onlarca yazma (toplu kişi/mesaj kaydı gibi) tek bir diske yazmada toplanıyor.
  // Bu interval, dirty bayrağı yanlışlıkla set edilmeden kalırsa diye ucuz bir yedek güvence
  // (zaten temizse hiçbir şey yapmıyor) — asıl kaydı artık flushDbIfDirty üstleniyor.
  setInterval(flushDbIfDirty, 5000);
  process.on('SIGINT', () => { flushDbIfDirty(); process.exit(0); });
  process.on('SIGTERM', () => { flushDbIfDirty(); process.exit(0); });
  return db;
}

let dbDirty = false;
let saveTimer = null;
const SAVE_DEBOUNCE_MS = 300;

function saveDb() {
  if (!db) return;
  try { fs.writeFileSync(DB_PATH, Buffer.from(db.export())); } catch(e) {}
}

function flushDbIfDirty() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (dbDirty) { dbDirty = false; saveDb(); }
}

function scheduleSave() {
  dbDirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(flushDbIfDirty, SAVE_DEBOUNCE_MS);
}

// Yedekleme için — db.export() bellekteki ANLIK tutarlı durumu döner (dosyayı kopyalamaktan
// farklı olarak, aynı anda süren bir yazmayla yarışmaz, çünkü Node tek iş parçacıklıdır).
function exportSnapshot() {
  return Buffer.from(getDb().export());
}

function getDb() {
  if (!db) throw new Error('DB henüz başlatılmadı.');
  return db;
}

function run(sql, params = []) { getDb().run(sql, params); scheduleSave(); }

function get(sql, params = []) {
  const stmt = getDb().prepare(sql);
  stmt.bind(params);
  if (stmt.step()) { const row = stmt.getAsObject(); stmt.free(); return row; }
  stmt.free(); return null;
}

function all(sql, params = []) {
  const results = [];
  const stmt = getDb().prepare(sql);
  stmt.bind(params);
  while (stmt.step()) results.push(stmt.getAsObject());
  stmt.free();
  return results;
}

function createTables() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS admins (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT UNIQUE, phone TEXT, token TEXT UNIQUE NOT NULL, plan TEXT DEFAULT 'basic', daily_limit INTEGER DEFAULT 100, status TEXT DEFAULT 'active', expires_at TEXT, created_at TEXT DEFAULT (datetime('now')), notes TEXT, webhook_url TEXT);
    CREATE TABLE IF NOT EXISTS connections (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, wa_number TEXT, status TEXT DEFAULT 'disconnected', connected_at TEXT, last_seen TEXT);
    CREATE TABLE IF NOT EXISTS message_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, to_number TEXT NOT NULL, message_type TEXT DEFAULT 'text', status TEXT DEFAULT 'pending', error TEXT, sent_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS daily_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, date TEXT NOT NULL, count INTEGER DEFAULT 0, UNIQUE(customer_id, date));
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS blacklist (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT UNIQUE NOT NULL, name TEXT, reason TEXT DEFAULT 'demo_used', created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, contact_phone TEXT NOT NULL, direction TEXT NOT NULL, message_type TEXT DEFAULT 'text', body TEXT, media_path TEXT, media_mimetype TEXT, wa_message_id TEXT, status TEXT DEFAULT 'sent', created_at TEXT DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(customer_id, contact_phone, id);
    CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')), UNIQUE(customer_id, phone));
    CREATE TABLE IF NOT EXISTS chat_reads (customer_id INTEGER NOT NULL, contact_phone TEXT NOT NULL, last_read_id INTEGER DEFAULT 0, PRIMARY KEY(customer_id, contact_phone));
    CREATE TABLE IF NOT EXISTS scheduled_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, message_type TEXT NOT NULL, payload TEXT NOT NULL, media_path TEXT, media_mimetype TEXT, contacts TEXT NOT NULL, batch_size INTEGER, batch_delay_ms INTEGER, message_delay_ms INTEGER NOT NULL, run_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', sent_count INTEGER DEFAULT 0, fail_count INTEGER DEFAULT 0, next_index INTEGER DEFAULT 0, error TEXT, created_at TEXT DEFAULT (datetime('now')), started_at TEXT, finished_at TEXT);
    CREATE TABLE IF NOT EXISTS archived_chats (customer_id INTEGER NOT NULL, contact_phone TEXT NOT NULL, archived_at TEXT DEFAULT (datetime('now')), PRIMARY KEY(customer_id, contact_phone));
    CREATE TABLE IF NOT EXISTS push_subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, admin_username TEXT, action TEXT NOT NULL, target TEXT, details TEXT, ip TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS message_templates (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', media_path TEXT, media_mimetype TEXT, media_type TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS auto_reply_log (customer_id INTEGER NOT NULL, contact_phone TEXT NOT NULL, sent_at TEXT NOT NULL, PRIMARY KEY(customer_id, contact_phone));
    CREATE TABLE IF NOT EXISTS changelog (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL DEFAULT 'manual', commit_sha TEXT, commit_url TEXT, title_tr TEXT, title_en TEXT, title_zh TEXT, body_tr TEXT, body_en TEXT, body_zh TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS admin_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'other', message TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')));
  `);
  saveDb();
}

// Zaten kurulu müşterilerin veritabanında scheduled_jobs tablosu önceden var —
// CREATE TABLE IF NOT EXISTS yeni sütunları eklemez, bu yüzden eksik sütunları
// elle (var olanı bozmadan) ekliyoruz. install.sh dışında ekstra bir adım gerekmez,
// sunucu her başladığında otomatik çalışır.
function migrate() {
  const columnAdditions = [
    { table: 'scheduled_jobs', column: 'recurrence', ddl: 'ALTER TABLE scheduled_jobs ADD COLUMN recurrence TEXT' },
    { table: 'scheduled_jobs', column: 'total_sent_count', ddl: 'ALTER TABLE scheduled_jobs ADD COLUMN total_sent_count INTEGER DEFAULT 0' },
    { table: 'scheduled_jobs', column: 'total_fail_count', ddl: 'ALTER TABLE scheduled_jobs ADD COLUMN total_fail_count INTEGER DEFAULT 0' },
    // SQLite ALTER TABLE ADD COLUMN ile sabit bir DEFAULT, var olan satırlara da uygulanır —
    // mevcut müşteriler ayrıca "kapalı" görünmesin diye varsayılan açık (1).
    { table: 'customers', column: 'notify_scheduled', ddl: 'ALTER TABLE customers ADD COLUMN notify_scheduled INTEGER DEFAULT 1' },
    { table: 'customers', column: 'token_enc', ddl: 'ALTER TABLE customers ADD COLUMN token_enc TEXT' },
    // Mevcut müşteriler bugüne kadarki davranışı (gelen mesajda bildirim) kaybetmesin diye
    // varsayılan açık (1) — kapatmak isteyen Bildirimler kartından kendi kapatır.
    { table: 'customers', column: 'notify_incoming_messages', ddl: 'ALTER TABLE customers ADD COLUMN notify_incoming_messages INTEGER DEFAULT 1' },
    // Token'ın en son ne zaman üretildiğini/yenilendiğini tutar — rotasyon hatırlatması için.
    // Sabit bir DEFAULT satır bazlı created_at'i taşıyamaz, bu yüzden NULL bırakılıp aşağıda
    // created_at'ten (hesap ne zaman açıldıysa token da o an üretilmişti) dolduruluyor.
    { table: 'customers', column: 'token_rotated_at', ddl: 'ALTER TABLE customers ADD COLUMN token_rotated_at TEXT' },
    // Kişi etiketleri — JSON dizi olarak saklanır (ör. '["VIP","İstanbul"]'), segmentasyon
    // (etikete göre toplu seçim) için.
    { table: 'contacts', column: 'tags', ddl: 'ALTER TABLE contacts ADD COLUMN tags TEXT' },
    // Basit otomatik yanıt / mesai saati dışı mesajı — bkz. whatsapp.js messages.upsert.
    { table: 'customers', column: 'auto_reply_enabled', ddl: 'ALTER TABLE customers ADD COLUMN auto_reply_enabled INTEGER DEFAULT 0' },
    { table: 'customers', column: 'auto_reply_mode', ddl: "ALTER TABLE customers ADD COLUMN auto_reply_mode TEXT DEFAULT 'off_hours'" },
    { table: 'customers', column: 'auto_reply_text', ddl: 'ALTER TABLE customers ADD COLUMN auto_reply_text TEXT' },
    { table: 'customers', column: 'auto_reply_start', ddl: "ALTER TABLE customers ADD COLUMN auto_reply_start TEXT DEFAULT '09:00'" },
    { table: 'customers', column: 'auto_reply_end', ddl: "ALTER TABLE customers ADD COLUMN auto_reply_end TEXT DEFAULT '18:00'" },
    { table: 'customers', column: 'auto_reply_days', ddl: `ALTER TABLE customers ADD COLUMN auto_reply_days TEXT DEFAULT '["mon","tue","wed","thu","fri"]'` },
    // Uygulama içi "yenilikler" paneli — müşteri hangi yenilik kaydına kadar gördüğünü tutar
    // (rozet sayısı: changelog.id > last_seen_changelog_id olan kayıt sayısı).
    { table: 'customers', column: 'last_seen_changelog_id', ddl: 'ALTER TABLE customers ADD COLUMN last_seen_changelog_id INTEGER DEFAULT 0' },
    // Müşteri panelinin dili (en/tr/zh) — varsayılan İngilizce, Ayarlar'dan değiştirilebilir.
    { table: 'customers', column: 'language', ddl: "ALTER TABLE customers ADD COLUMN language TEXT DEFAULT 'en'" },
    // Yenilikler: tek dilli title/body yerine 3 dilli (tr/en/zh) alanlar + GitHub'dan otomatik
    // çekilen commit günlüğü için source/commit_sha/commit_url. Eski title/body sütunları
    // (önceki sürümden kalan, boş/kullanılmayan) kasıtlı olarak silinmiyor — bkz. bu dosyanın
    // genel kuralı: sütun hiç düşürülmez, yalnızca eklenir.
    { table: 'changelog', column: 'source', ddl: "ALTER TABLE changelog ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'" },
    { table: 'changelog', column: 'commit_sha', ddl: 'ALTER TABLE changelog ADD COLUMN commit_sha TEXT' },
    { table: 'changelog', column: 'commit_url', ddl: 'ALTER TABLE changelog ADD COLUMN commit_url TEXT' },
    { table: 'changelog', column: 'title_tr', ddl: 'ALTER TABLE changelog ADD COLUMN title_tr TEXT' },
    { table: 'changelog', column: 'title_en', ddl: 'ALTER TABLE changelog ADD COLUMN title_en TEXT' },
    { table: 'changelog', column: 'title_zh', ddl: 'ALTER TABLE changelog ADD COLUMN title_zh TEXT' },
    { table: 'changelog', column: 'body_tr', ddl: 'ALTER TABLE changelog ADD COLUMN body_tr TEXT' },
    { table: 'changelog', column: 'body_en', ddl: 'ALTER TABLE changelog ADD COLUMN body_en TEXT' },
    { table: 'changelog', column: 'body_zh', ddl: 'ALTER TABLE changelog ADD COLUMN body_zh TEXT' },
    // Görüntü/video şablonları — şablon artık isteğe bağlı bir medya dosyası (data/media/
    // <customerId>/... altında, mesajlardakiyle aynı konvansiyon) taşıyabilir. body hâlâ NOT
    // NULL olabilir (eski kurulumlarda) ama bu artık sorun değil — medya-only şablonlarda
    // her zaman boş string '' gönderiyoruz (NULL değil), NOT NULL'ı hiç ihlal etmiyor.
    // İstek takibi: admin görünce 'seen', cevap verince 'replied'. Admin kaydı silince kayıt
    // fiziksel silinmez (admin_deleted=1) — müşteri kendi istek geçmişinde görmeye devam eder.
    { table: 'admin_requests', column: 'status', ddl: "ALTER TABLE admin_requests ADD COLUMN status TEXT NOT NULL DEFAULT 'new'" },
    { table: 'admin_requests', column: 'seen_at', ddl: 'ALTER TABLE admin_requests ADD COLUMN seen_at TEXT' },
    { table: 'admin_requests', column: 'admin_reply', ddl: 'ALTER TABLE admin_requests ADD COLUMN admin_reply TEXT' },
    { table: 'admin_requests', column: 'replied_at', ddl: 'ALTER TABLE admin_requests ADD COLUMN replied_at TEXT' },
    { table: 'admin_requests', column: 'reply_read', ddl: 'ALTER TABLE admin_requests ADD COLUMN reply_read INTEGER NOT NULL DEFAULT 1' },
    { table: 'admin_requests', column: 'admin_deleted', ddl: 'ALTER TABLE admin_requests ADD COLUMN admin_deleted INTEGER NOT NULL DEFAULT 0' },
    // Admin cihazlarının push abonelikleri müşteri aboneliklerinden ayrı tutulur.
    { table: 'push_subscriptions', column: 'is_admin', ddl: 'ALTER TABLE push_subscriptions ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0' },
    { table: 'message_templates', column: 'media_path', ddl: 'ALTER TABLE message_templates ADD COLUMN media_path TEXT' },
    { table: 'message_templates', column: 'media_mimetype', ddl: 'ALTER TABLE message_templates ADD COLUMN media_mimetype TEXT' },
    { table: 'message_templates', column: 'media_type', ddl: 'ALTER TABLE message_templates ADD COLUMN media_type TEXT' },
  ];
  for (const m of columnAdditions) {
    const existing = all(`PRAGMA table_info(${m.table})`).map(c => c.name);
    if (!existing.includes(m.column)) getDb().exec(m.ddl);
  }
  migrateTokenEncryption();
  getDb().run('UPDATE customers SET token_rotated_at = created_at WHERE token_rotated_at IS NULL');
  saveDb();
}

// Önceki sürümlerde customers.token düz metindi (32 hex karakter — uuidv4 tire'siz). Burada
// bulunan her satırı, aranabilir SHA-256 özetine çevirip gerçek değeri token_enc'e şifreli
// olarak taşıyoruz. Hash (64 hex) ile düz metin (32 hex) karıştırılmaz; zaten taşınmış satırlar
// (token_enc dolu) tekrar işlenmez — sunucu her başlangıçta migrate() çalıştırsa da idempotent.
function migrateTokenEncryption() {
  const rows = all('SELECT id, token FROM customers WHERE token_enc IS NULL');
  for (const row of rows) {
    if (!row.token || row.token.length !== 32) continue; // zaten hash (64) ya da beklenmedik biçim
    const plain = row.token;
    getDb().run('UPDATE customers SET token=?, token_enc=? WHERE id=?', [hashToken(plain), encryptValue(plain), row.id]);
  }
}

function createAdmin(username, password) {
  const hash = bcrypt.hashSync(password, 10);
  try { run('INSERT INTO admins (username,password) VALUES (?,?)', [username, hash]); return true; }
  catch(e) { return false; }
}
function getAdmin(username) { return get('SELECT * FROM admins WHERE username=?', [username]); }
function adminExists() { return (get('SELECT COUNT(*) as c FROM admins')?.c || 0) > 0; }

function createCustomer(data) {
  const token = uuidv4().replace(/-/g,'');
  run(`INSERT INTO customers (name,email,phone,token,token_enc,plan,daily_limit,expires_at,notes,token_rotated_at)
       VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))`,
    [data.name,data.email||null,data.phone||null,hashToken(token),encryptValue(token),data.plan||'basic',data.daily_limit||100,data.expires_at||null,data.notes||null]);
  return getCustomerByToken(token);
}

function getCustomers() {
  return all(`SELECT c.*,
    (SELECT status FROM connections WHERE customer_id=c.id LIMIT 1) as wa_status,
    (SELECT wa_number FROM connections WHERE customer_id=c.id LIMIT 1) as wa_number,
    (SELECT COUNT(*) FROM message_logs WHERE customer_id=c.id) as total_messages,
    (SELECT count FROM daily_usage WHERE customer_id=c.id AND date=date('now')) as today_messages
    FROM customers c ORDER BY c.created_at DESC`).map(withDecryptedToken);
}

function getCustomerByToken(token) { return withDecryptedToken(get('SELECT * FROM customers WHERE token=?',[hashToken(token)])); }
function getCustomerById(id) { return withDecryptedToken(get('SELECT * FROM customers WHERE id=?',[id])); }
function updateCustomer(id,data) {
  const d = { ...data };
  if (d.token !== undefined) {
    const plain = d.token;
    d.token = hashToken(plain); d.token_enc = encryptValue(plain);
    d.token_rotated_at = new Date().toISOString().replace('T',' ').slice(0,19);
  }
  const f=Object.keys(d).map(k=>`${k}=?`).join(','); run(`UPDATE customers SET ${f} WHERE id=?`,[...Object.values(d),id]);
}
function deleteCustomer(id) { run('DELETE FROM customers WHERE id=?',[id]); }
function toggleCustomer(id,status) { run('UPDATE customers SET status=? WHERE id=?',[status,id]); }

function upsertConnection(customerId,data) {
  const existing = get('SELECT id FROM connections WHERE customer_id=?',[customerId]);
  if (existing) { const f=Object.keys(data).map(k=>`${k}=?`).join(','); run(`UPDATE connections SET ${f} WHERE customer_id=?`,[...Object.values(data),customerId]); }
  else { const cols=['customer_id',...Object.keys(data)].join(','); const vals=Array(Object.keys(data).length+1).fill('?').join(','); run(`INSERT INTO connections (${cols}) VALUES (${vals})`,[customerId,...Object.values(data)]); }
}

function getConnection(customerId) { return get('SELECT * FROM connections WHERE customer_id=?',[customerId]); }

function checkAndIncrementUsage(customerId,limit) {
  const today=new Date().toISOString().split('T')[0];
  try { run('INSERT OR IGNORE INTO daily_usage (customer_id,date,count) VALUES (?,?,0)',[customerId,today]); } catch(e) {}
  const usage=get('SELECT count FROM daily_usage WHERE customer_id=? AND date=?',[customerId,today]);
  if ((usage?.count||0)>=limit) return false;
  run('UPDATE daily_usage SET count=count+1 WHERE customer_id=? AND date=?',[customerId,today]);
  return true;
}

function logMessage(customerId,toNumber,type,status,error=null) {
  run('INSERT INTO message_logs (customer_id,to_number,message_type,status,error) VALUES (?,?,?,?,?)',[customerId,toNumber,type,status,error]);
}

function getSetting(key) { return get('SELECT value FROM settings WHERE key=?',[key])?.value||null; }
function setSetting(key,value) { run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)',[key,value]); }

function getStats() {
  return {
    total_customers: get("SELECT COUNT(*) as c FROM customers")?.c||0,
    active_customers: get("SELECT COUNT(*) as c FROM customers WHERE status='active'")?.c||0,
    connected_wa: get("SELECT COUNT(*) as c FROM connections WHERE status='connected'")?.c||0,
    today_messages: get("SELECT COALESCE(SUM(count),0) as c FROM daily_usage WHERE date=date('now')")?.c||0,
    total_messages: get("SELECT COUNT(*) as c FROM message_logs")?.c||0,
  };
}

function getCustomerByPhone(phone) { return withDecryptedToken(get('SELECT * FROM customers WHERE phone=?',[phone])); }

// ── KARA LİSTE ───────────────────────────────────────────────────
function addBlacklist(phone, name, reason = 'demo_used') {
  try { run('INSERT OR IGNORE INTO blacklist (phone,name,reason) VALUES (?,?,?)',[phone,name,reason]); return true; }
  catch(e) { return false; }
}
function isBlacklisted(phone) { return !!get('SELECT id FROM blacklist WHERE phone=?',[phone]); }
function getBlacklist() { return all('SELECT * FROM blacklist ORDER BY created_at DESC'); }
function removeBlacklist(id) { run('DELETE FROM blacklist WHERE id=?',[id]); }
function searchBlacklist(q) { return all("SELECT * FROM blacklist WHERE phone LIKE ? OR name LIKE ? ORDER BY created_at DESC",[`%${q}%`,`%${q}%`]); }

// Bugün ilk kez limit aşıldıysa true döner (tekrar bildirim gönderme)
function isFirstLimitExceed(customerId) {
  const today = new Date().toISOString().split('T')[0];
  const key = `limit_notif_${customerId}_${today}`;
  if (getSetting(key)) return false;
  setSetting(key, '1');
  return true;
}

// Bugün ilk kez kota %80'e ulaşıldıysa true döner (tekrar bildirim gönderme)
function isFirstQuotaWarning(customerId) {
  const today = new Date().toISOString().split('T')[0];
  const key = `quota80_notif_${customerId}_${today}`;
  if (getSetting(key)) return false;
  setSetting(key, '1');
  return true;
}

function getTodayUsage(customerId) {
  const today = new Date().toISOString().split('T')[0];
  return get('SELECT count FROM daily_usage WHERE customer_id=? AND date=?',[customerId,today])?.count || 0;
}

function getTotalUsage(customerId) {
  return get('SELECT COALESCE(SUM(count),0) as c FROM daily_usage WHERE customer_id=?',[customerId])?.c || 0;
}

// ── REHBER (SUNUCU TARAFLI KİŞİ LİSTESİ — Rehber ve Sohbet ekranları paylaşır) ──
function addContact(customerId, name, phone) {
  run(`INSERT INTO contacts (customer_id,name,phone) VALUES (?,?,?)
       ON CONFLICT(customer_id,phone) DO UPDATE SET name=excluded.name`, [customerId, name, phone]);
  return getContactByPhone(customerId, phone);
}

function bulkAddContacts(customerId, list) {
  const stmt = getDb().prepare(`INSERT INTO contacts (customer_id,name,phone) VALUES (?,?,?)
       ON CONFLICT(customer_id,phone) DO UPDATE SET name=excluded.name`);
  let count = 0;
  for (const row of list) {
    const name = (row.name || '').toString().trim();
    const phone = (row.phone || '').toString().trim();
    if (!name || !phone) continue;
    stmt.run([customerId, name, phone]);
    count++;
  }
  stmt.free();
  saveDb();
  return count;
}

function getContacts(customerId) { return all('SELECT * FROM contacts WHERE customer_id=? ORDER BY name COLLATE NOCASE', [customerId]); }
function getContactByPhone(customerId, phone) { return get('SELECT * FROM contacts WHERE customer_id=? AND phone=?', [customerId, phone]); }
function deleteContact(customerId, id) { run('DELETE FROM contacts WHERE customer_id=? AND id=?', [customerId, id]); }
function clearContacts(customerId) { run('DELETE FROM contacts WHERE customer_id=?', [customerId]); }

function setContactTags(customerId, id, tags) {
  run('UPDATE contacts SET tags=? WHERE customer_id=? AND id=?', [JSON.stringify(tags || []), customerId, id]);
}

// Segmentasyon filtresi için: bu müşterinin kişilerinde kullanılan tüm benzersiz etiketler.
function getAllContactTags(customerId) {
  const rows = all('SELECT tags FROM contacts WHERE customer_id=? AND tags IS NOT NULL', [customerId]);
  const set = new Set();
  for (const row of rows) {
    try { (JSON.parse(row.tags) || []).forEach(t => set.add(t)); } catch (e) {}
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'tr'));
}

// ── SOHBET GEÇMİŞİ ──────────────────────────────────────────────
function addMessage(customerId, contactPhone, direction, type, body, mediaPath, mediaMimetype, waMessageId, status) {
  run(`INSERT INTO messages (customer_id,contact_phone,direction,message_type,body,media_path,media_mimetype,wa_message_id,status)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    [customerId, contactPhone, direction, type || 'text', body || null, mediaPath || null, mediaMimetype || null, waMessageId || null, status || 'sent']);
  const id = get('SELECT last_insert_rowid() as id')?.id;
  return get('SELECT * FROM messages WHERE id=?', [id]);
}

function getMessages(customerId, contactPhone, opts = {}) {
  const limit = Math.min(opts.limit || 50, 200);
  if (opts.afterId) {
    return all('SELECT * FROM messages WHERE customer_id=? AND contact_phone=? AND id>? ORDER BY id ASC LIMIT ?',
      [customerId, contactPhone, opts.afterId, limit]);
  }
  if (opts.beforeId) {
    const rows = all('SELECT * FROM messages WHERE customer_id=? AND contact_phone=? AND id<? ORDER BY id DESC LIMIT ?',
      [customerId, contactPhone, opts.beforeId, limit]);
    return rows.reverse();
  }
  const rows = all('SELECT * FROM messages WHERE customer_id=? AND contact_phone=? ORDER BY id DESC LIMIT ?',
    [customerId, contactPhone, limit]);
  return rows.reverse();
}

function updateMessageStatusByWaId(customerId, waMessageId, status) {
  run('UPDATE messages SET status=? WHERE customer_id=? AND wa_message_id=?', [status, customerId, waMessageId]);
}

function getConversations(customerId) {
  return all(`
    SELECT m.contact_phone, m.message_type, m.body, m.direction, m.status, m.created_at
    FROM messages m
    WHERE m.customer_id=? AND m.id IN (
      SELECT MAX(id) FROM messages WHERE customer_id=? GROUP BY contact_phone
    )
    ORDER BY m.created_at DESC`, [customerId, customerId]);
}

// Sohbet listesi yalnızca gerçekten konuşulmuş (mesajlaşma geçmişi olan) ya da kullanıcının
// bilerek açtığı (chat_reads'e düşmüş — bkz. markRead) kişileri gösterir; rehberdeki her kişi
// otomatik "sohbet" sayılmaz, aksi halde toplu gönderim için eklenmiş yüzlerce kişi burada da
// (hiç yazışılmamış halde) listelenirdi.
function getConversationPhones(customerId) {
  return all(`
    SELECT contact_phone FROM messages WHERE customer_id=?
    UNION
    SELECT contact_phone FROM chat_reads WHERE customer_id=?`, [customerId, customerId]).map(r => r.contact_phone);
}

// LID (Linked ID) onarımı: eski bir sohbet kimliğini (oldPhone — genelde yanlışlıkla
// kaydedilmiş bir LID sayısı) gerçek numaraya (newPhone) taşır. messages'ta çakışma riski
// yok (benzersizlik kısıtı yok); chat_reads/archived_chats'te PRIMARY KEY(customer_id,
// contact_phone) olduğu için iki satır çakışabilir — en ileri okunan/arşiv durumunu koruyup
// eskisini silerek birleştiriyoruz. contacts'ta gerçek numarada zaten bir kişi varsa
// (beklenen durum) eski "hayalet" kişi sessizce silinir.
function mergeContactPhone(customerId, oldPhone, newPhone) {
  if (!oldPhone || !newPhone || oldPhone === newPhone) return { moved: 0 };
  const movedMessages = get('SELECT COUNT(*) as c FROM messages WHERE customer_id=? AND contact_phone=?', [customerId, oldPhone])?.c || 0;
  if (!movedMessages) return { moved: 0 }; // bu müşteri için hiç veri yoksa taşınacak bir şey de yok

  run('UPDATE messages SET contact_phone=? WHERE customer_id=? AND contact_phone=?', [newPhone, customerId, oldPhone]);

  const oldRead = get('SELECT last_read_id FROM chat_reads WHERE customer_id=? AND contact_phone=?', [customerId, oldPhone]);
  if (oldRead) {
    const newRead = get('SELECT last_read_id FROM chat_reads WHERE customer_id=? AND contact_phone=?', [customerId, newPhone]);
    const merged = Math.max(oldRead.last_read_id || 0, newRead?.last_read_id || 0);
    run(`INSERT INTO chat_reads (customer_id,contact_phone,last_read_id) VALUES (?,?,?)
         ON CONFLICT(customer_id,contact_phone) DO UPDATE SET last_read_id=excluded.last_read_id`, [customerId, newPhone, merged]);
    run('DELETE FROM chat_reads WHERE customer_id=? AND contact_phone=?', [customerId, oldPhone]);
  }

  const oldArchived = get('SELECT archived_at FROM archived_chats WHERE customer_id=? AND contact_phone=?', [customerId, oldPhone]);
  if (oldArchived) {
    run('INSERT OR IGNORE INTO archived_chats (customer_id,contact_phone,archived_at) VALUES (?,?,?)', [customerId, newPhone, oldArchived.archived_at]);
    run('DELETE FROM archived_chats WHERE customer_id=? AND contact_phone=?', [customerId, oldPhone]);
  }

  const oldContact = get('SELECT id FROM contacts WHERE customer_id=? AND phone=?', [customerId, oldPhone]);
  if (oldContact) {
    const newContact = get('SELECT id FROM contacts WHERE customer_id=? AND phone=?', [customerId, newPhone]);
    if (!newContact) run('UPDATE contacts SET phone=? WHERE id=?', [newPhone, oldContact.id]);
    else run('DELETE FROM contacts WHERE id=?', [oldContact.id]);
  }

  return { moved: movedMessages };
}

function markRead(customerId, phone) {
  const last = get('SELECT MAX(id) as m FROM messages WHERE customer_id=? AND contact_phone=?', [customerId, phone])?.m || 0;
  run(`INSERT INTO chat_reads (customer_id,contact_phone,last_read_id) VALUES (?,?,?)
       ON CONFLICT(customer_id,contact_phone) DO UPDATE SET last_read_id=excluded.last_read_id`, [customerId, phone, last]);
}

// ── SOHBET: ARŞİVLE / SİL ─────────────────────────────────────────
function archiveChat(customerId, phone) {
  run(`INSERT INTO archived_chats (customer_id,contact_phone) VALUES (?,?)
       ON CONFLICT(customer_id,contact_phone) DO UPDATE SET archived_at=datetime('now')`, [customerId, phone]);
}
function unarchiveChat(customerId, phone) {
  run('DELETE FROM archived_chats WHERE customer_id=? AND contact_phone=?', [customerId, phone]);
}
function getArchivedPhones(customerId) {
  return all('SELECT contact_phone FROM archived_chats WHERE customer_id=?', [customerId]).map(r => r.contact_phone);
}
// Sohbet geçmişini (mesajlar, okundu bilgisi, arşiv durumu) kalıcı olarak siler.
// Medya dosyalarının kendisi veritabanında tutulmadığı için silinen medya yollarını
// döner — diskten silmek çağıranın (index.js) işi.
function deleteChatHistory(customerId, phone) {
  const mediaFiles = all('SELECT media_path FROM messages WHERE customer_id=? AND contact_phone=? AND media_path IS NOT NULL', [customerId, phone]).map(r => r.media_path);
  run('DELETE FROM messages WHERE customer_id=? AND contact_phone=?', [customerId, phone]);
  run('DELETE FROM chat_reads WHERE customer_id=? AND contact_phone=?', [customerId, phone]);
  run('DELETE FROM archived_chats WHERE customer_id=? AND contact_phone=?', [customerId, phone]);
  return mediaFiles;
}

function getUnreadCounts(customerId) {
  return all(`
    SELECT m.contact_phone, COUNT(*) as unread
    FROM messages m
    LEFT JOIN chat_reads r ON r.customer_id=m.customer_id AND r.contact_phone=m.contact_phone
    WHERE m.customer_id=? AND m.direction='in' AND m.id > COALESCE(r.last_read_id,0)
    GROUP BY m.contact_phone`, [customerId]);
}

function getTotalUnreadCount(customerId) {
  return get(`
    SELECT COUNT(*) as c
    FROM messages m
    LEFT JOIN chat_reads r ON r.customer_id=m.customer_id AND r.contact_phone=m.contact_phone
    WHERE m.customer_id=? AND m.direction='in' AND m.id > COALESCE(r.last_read_id,0)`, [customerId])?.c || 0;
}

// ── PUSH BİLDİRİMLERİ ─────────────────────────────────────────────
function addPushSubscription(customerId, sub, isAdmin = false) {
  run(`INSERT INTO push_subscriptions (customer_id,endpoint,p256dh,auth,is_admin) VALUES (?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET customer_id=excluded.customer_id, p256dh=excluded.p256dh, auth=excluded.auth, is_admin=excluded.is_admin`,
    [isAdmin ? 0 : customerId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, isAdmin ? 1 : 0]);
}
function removePushSubscription(endpoint) {
  run('DELETE FROM push_subscriptions WHERE endpoint=?', [endpoint]);
}
function getPushSubscriptions(customerId) {
  return all('SELECT * FROM push_subscriptions WHERE customer_id=? AND is_admin=0', [customerId]);
}
function getAdminPushSubscriptions() {
  return all('SELECT * FROM push_subscriptions WHERE is_admin=1');
}

// ── İŞLEM KAYDI (AUDIT LOG) ───────────────────────────────────────
// Admin'in hassas/durum değiştiren işlemlerini (müşteri ekle/sil/askıya al, token sıfırla,
// ayar değiştir, duyuru gönder, kara liste vb.) kalıcı olarak kaydeder — "kim ne zaman ne
// yaptı" sorusuna sonradan cevap verebilmek için. details serbest biçimli bir JSON metnidir;
// token gibi hassas değerler asla burada tutulmaz, sadece hangi müşteri/alan etkilendiği.
function addAuditLog(adminUsername, action, target, details, ip) {
  run('INSERT INTO audit_log (admin_username, action, target, details, ip) VALUES (?,?,?,?,?)',
    [adminUsername || null, action, target || null, details ? JSON.stringify(details) : null, ip || null]);
}

function getAuditLog({ limit = 100, offset = 0 } = {}) {
  return all('SELECT * FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?', [limit, offset]);
}

// ── MESAJ ŞABLONLARI ─────────────────────────────────────────────
// media: null (düz metin şablonu) ya da {path, mimetype, type} (type: 'image'|'video') —
// path yalnızca dosya adı (mesajlardaki media_path konvansiyonuyla aynı, data/media/
// <customerId>/ altında saklanır, sunucuda zaten var olan /api/chat/media/:filename ile
// sunulur — ayrı bir uç nokta gerekmiyor çünkü aynı müşteri klasörü).
function createTemplate(customerId, name, body, media) {
  run('INSERT INTO message_templates (customer_id,name,body,media_path,media_mimetype,media_type) VALUES (?,?,?,?,?,?)',
    [customerId, name, body || '', media?.path || null, media?.mimetype || null, media?.type || null]);
  return get('SELECT * FROM message_templates WHERE id = last_insert_rowid()');
}
function getTemplates(customerId) {
  return all('SELECT * FROM message_templates WHERE customer_id=? ORDER BY name COLLATE NOCASE', [customerId]);
}
function getTemplate(id, customerId) {
  return get('SELECT * FROM message_templates WHERE id=? AND customer_id=?', [id, customerId]);
}
// data.media_path/media_mimetype/media_type: undefined ise medya DEĞİŞMEZ (çağıran önce
// getTemplate ile mevcut değerleri okuyup aynen geri geçmeli), null ise medya kaldırılır.
function updateTemplate(id, customerId, data) {
  run('UPDATE message_templates SET name=?, body=?, media_path=?, media_mimetype=?, media_type=? WHERE id=? AND customer_id=?',
    [data.name, data.body || '', data.media_path ?? null, data.media_mimetype ?? null, data.media_type ?? null, id, customerId]);
}
function deleteTemplate(id, customerId) {
  run('DELETE FROM message_templates WHERE id=? AND customer_id=?', [id, customerId]);
}

// ── OTOMATİK YANIT (mesai saati dışı mesajı) ─────────────────────
// Aynı kişiye art arda gelen mesajlarda spam gibi otomatik yanıt yağdırmamak için: kişi
// başına günde en fazla 1 kez gönderilir (bkz. whatsapp.js'teki throttle kontrolü).
function getAutoReplyLastSent(customerId, phone) {
  return get('SELECT sent_at FROM auto_reply_log WHERE customer_id=? AND contact_phone=?', [customerId, phone])?.sent_at || null;
}
function recordAutoReplySent(customerId, phone) {
  run(`INSERT INTO auto_reply_log (customer_id,contact_phone,sent_at) VALUES (?,?,datetime('now'))
       ON CONFLICT(customer_id,contact_phone) DO UPDATE SET sent_at=excluded.sent_at`, [customerId, phone]);
}

// ── YENİLİKLER (uygulama içi değişiklik günlüğü / "yenilikler" paneli) ───
// İki kaynaktan beslenir: admin'in elle yazdığı duyurular ("manual") ve GitHub'dan otomatik
// çekilen commit günlüğü ("github", bkz. src/githubSync.js). Liste sıralamasında manuel
// kayıtlar HER ZAMAN üstte (admin'in asıl duyurusu), otomatik commit günlüğü altında ikinci
// bir "geliştirme günlüğü" bloğu gibi görünür. Bu, WhatsApp üzerinden gönderilen "Duyuru"
// (broadcast) özelliğinden farklıdır — tamamen uygulama içinde kalır, WhatsApp mesajı gitmez.
// Her kayıt 3 dilde (tr/en/zh) tutulur; tr admin için zorunlu taban dil, en/zh opsiyoneldir
// (boş bırakılırsa müşteri panelinde tr'ye düşer — bkz. musteri.html'deki çözümleme mantığı).
// Bu tablo önceki sürümde (bu çoklu dil değişikliğinden önce) `title TEXT NOT NULL, body TEXT
// NOT NULL` ile kurulmuş olabilir — zaten kurulu bir müşteride bu sütunlar hâlâ NOT NULL
// kısıtlı duruyor (ALTER TABLE ADD COLUMN eski sütunun kısıtını kaldıramıyor, yalnızca yeni
// sütun ekleyebiliyor). Yeni INSERT bu eski sütunlara hiç değer vermezse NOT NULL ihlali
// oluşur ve kayıt sessizce başarısız olur. Bu yüzden varsa title/body'yi de (title_tr/body_tr
// ile aynı içerikle) dolduruyoruz — taze kurulumlarda bu sütunlar hiç yok, orada dokunulmuyor.
function changelogLegacyColumns() {
  const cols = all(`PRAGMA table_info(changelog)`).map(c => c.name);
  return { hasTitle: cols.includes('title'), hasBody: cols.includes('body') };
}

function createChangelogEntry(data) {
  const { hasTitle, hasBody } = changelogLegacyColumns();
  const cols = ['source', 'commit_sha', 'commit_url', 'title_tr', 'title_en', 'title_zh', 'body_tr', 'body_en', 'body_zh'];
  const vals = [data.source || 'manual', data.commit_sha || null, data.commit_url || null,
    data.title_tr || null, data.title_en || null, data.title_zh || null,
    data.body_tr || null, data.body_en || null, data.body_zh || null];
  if (hasTitle) { cols.push('title'); vals.push(data.title_tr || ''); }
  if (hasBody) { cols.push('body'); vals.push(data.body_tr || ''); }
  run(`INSERT INTO changelog (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
  return get('SELECT * FROM changelog WHERE id = last_insert_rowid()');
}
function getChangelogEntries({ limit = 50, offset = 0 } = {}) {
  return all(`SELECT * FROM changelog ORDER BY (source='manual') DESC, id DESC LIMIT ? OFFSET ?`, [limit, offset]);
}
function getChangelogEntry(id) { return get('SELECT * FROM changelog WHERE id=?', [id]); }
function updateChangelogEntry(id, data) {
  run(`UPDATE changelog SET title_tr=?, title_en=?, title_zh=?, body_tr=?, body_en=?, body_zh=? WHERE id=?`,
    [data.title_tr || null, data.title_en || null, data.title_zh || null,
     data.body_tr || null, data.body_en || null, data.body_zh || null, id]);
}
function deleteChangelogEntry(id) { run('DELETE FROM changelog WHERE id=?', [id]); }
function getLatestChangelogId() { return get('SELECT MAX(id) as m FROM changelog')?.m || 0; }
function setLastSeenChangelog(customerId, id) { run('UPDATE customers SET last_seen_changelog_id=? WHERE id=?', [id, customerId]); }
// src/githubSync.js'in zaten günlüğe eklenmiş commit'leri atlayabilmesi için (aynı commit'i
// tekrar tekrar eklememek adına) — uygulama katmanında dedup, DB'de UNIQUE kısıtı yok çünkü
// SQLite'ta ALTER TABLE ADD COLUMN ile sonradan UNIQUE eklenemiyor.
function getKnownChangelogCommitShas() {
  return all(`SELECT commit_sha FROM changelog WHERE source='github' AND commit_sha IS NOT NULL`).map(r => r.commit_sha);
}

// ── MÜŞTERİDEN ADMİNE İSTEK/GERİ BİLDİRİM ─────────────────────────
// Müşteri panelinden gönderilen kısa özellik isteği/teşekkür/hata bildirimi — admin panelinde
// "İstekler" sayfasında, en yeni üstte listelenir. Basit tutuluyor: okundu/okunmadı takibi yok,
// admin işini bitirdiğinde kaydı siler (audit-log/kara liste sayfalarıyla aynı sadelik).
function createAdminRequest(customerId, type, message) {
  run('INSERT INTO admin_requests (customer_id, type, message) VALUES (?,?,?)', [customerId, type || 'other', message]);
  return get('SELECT * FROM admin_requests WHERE id = last_insert_rowid()');
}
function getAdminRequests({ limit = 200, offset = 0 } = {}) {
  return all(`
    SELECT ar.*, c.name as customer_name
    FROM admin_requests ar LEFT JOIN customers c ON c.id = ar.customer_id
    WHERE ar.admin_deleted = 0
    ORDER BY ar.id DESC LIMIT ? OFFSET ?`, [limit, offset]);
}
function getAdminRequest(id) {
  return get(`SELECT ar.*, c.name as customer_name FROM admin_requests ar
              LEFT JOIN customers c ON c.id = ar.customer_id WHERE ar.id=?`, [id]);
}
// Admin "silince" kayıt gizlenir ama müşterinin kendi geçmişinde (ve cevabıyla) kalır.
function deleteAdminRequest(id) { run('UPDATE admin_requests SET admin_deleted=1 WHERE id=?', [id]); }
function getAdminRequestsCount() { return get('SELECT COUNT(*) as c FROM admin_requests WHERE admin_deleted=0')?.c || 0; }
function getNewAdminRequestsCount() { return get("SELECT COUNT(*) as c FROM admin_requests WHERE admin_deleted=0 AND status='new'")?.c || 0; }
function markAdminRequestsSeen() {
  run("UPDATE admin_requests SET status='seen', seen_at=datetime('now') WHERE status='new'");
}
function replyAdminRequest(id, reply) {
  run(`UPDATE admin_requests SET status='replied', admin_reply=?, replied_at=datetime('now'), reply_read=0,
       seen_at=COALESCE(seen_at, datetime('now')) WHERE id=?`, [reply, id]);
  return getAdminRequest(id);
}
function getCustomerRequests(customerId, limit = 100) {
  return all(`SELECT id, type, message, status, created_at, seen_at, admin_reply, replied_at, reply_read
              FROM admin_requests WHERE customer_id=? ORDER BY id DESC LIMIT ?`, [customerId, limit]);
}
function getUnreadReplyCount(customerId) {
  return get('SELECT COUNT(*) as c FROM admin_requests WHERE customer_id=? AND reply_read=0', [customerId])?.c || 0;
}
function markRepliesRead(customerId) {
  run('UPDATE admin_requests SET reply_read=1 WHERE customer_id=? AND reply_read=0', [customerId]);
}
function countRecentCustomerRequests(customerId, minutes = 60) {
  return get(`SELECT COUNT(*) as c FROM admin_requests WHERE customer_id=? AND created_at >= datetime('now', ?)`,
    [customerId, `-${parseInt(minutes) || 60} minutes`])?.c || 0;
}

// ── ZAMANLANMIŞ TOPLU GÖNDERİM ───────────────────────────────────
// Tarayıcı kapansa/telefon uyusa bile gönderilsin diye tamamen sunucu tarafında,
// veritabanına kaydedilmiş bir kuyruk olarak tutulur (bkz. src/scheduler.js).
function createScheduledJob(data) {
  run(`INSERT INTO scheduled_jobs
    (customer_id, message_type, payload, media_path, media_mimetype, contacts, batch_size, batch_delay_ms, message_delay_ms, run_at, recurrence, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`,
    [data.customerId, data.messageType, JSON.stringify(data.payload || {}), data.mediaPath || null, data.mediaMimetype || null,
     JSON.stringify(data.contacts), data.batchSize || null, data.batchDelayMs || null, data.messageDelayMs, data.runAt,
     data.recurrence ? JSON.stringify(data.recurrence) : null]);
  return get('SELECT * FROM scheduled_jobs WHERE id = last_insert_rowid()');
}

function getScheduledJobs(customerId) {
  return all('SELECT * FROM scheduled_jobs WHERE customer_id=? ORDER BY created_at DESC', [customerId]);
}

function getScheduledJob(id) { return get('SELECT * FROM scheduled_jobs WHERE id=?', [id]); }

function getScheduledJobForCustomer(id, customerId) {
  return get('SELECT * FROM scheduled_jobs WHERE id=? AND customer_id=?', [id, customerId]);
}

// Zamanı gelmiş olanları JS tarafında belirliyoruz (sql.js'in datetime() formatıyla
// ISO string karşılaştırması güvenilir değil) — bekleyen iş sayısı küçük olduğundan sorun değil.
function getPendingScheduledJobs() {
  return all("SELECT * FROM scheduled_jobs WHERE status='pending'");
}

function getRunningScheduledJobs() {
  return all("SELECT * FROM scheduled_jobs WHERE status='running'");
}

function updateScheduledJob(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  run(`UPDATE scheduled_jobs SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`, [...keys.map(k => fields[k]), id]);
}

// Periyodik iş duraklatılabilir ('paused'): zamanlayıcı yalnızca 'pending' işleri aldığı için
// duraklatılmış iş çalışmaz ama silinmez; devam ettirilince bir sonraki uygun zamana kurulur.
function pauseScheduledJob(id, customerId) {
  const job = get('SELECT * FROM scheduled_jobs WHERE id=? AND customer_id=?', [id, customerId]);
  if (!job || job.status !== 'pending' || !job.recurrence) return false;
  run("UPDATE scheduled_jobs SET status='paused' WHERE id=?", [id]);
  return true;
}

function cancelScheduledJob(id, customerId) {
  const job = get('SELECT * FROM scheduled_jobs WHERE id=? AND customer_id=?', [id, customerId]);
  if (!job || (job.status !== 'pending' && job.status !== 'paused')) return false;
  run("UPDATE scheduled_jobs SET status='cancelled', finished_at=datetime('now') WHERE id=?", [id]);
  return true;
}

module.exports = { initDb, saveDb, exportSnapshot, createAdmin, getAdmin, adminExists, createCustomer, getCustomers, getCustomerByToken, getCustomerById, getCustomerByPhone, updateCustomer, deleteCustomer, toggleCustomer, upsertConnection, getConnection, checkAndIncrementUsage, logMessage, getSetting, setSetting, getStats, getTodayUsage, getTotalUsage, addBlacklist, isBlacklisted, getBlacklist, removeBlacklist, searchBlacklist, isFirstLimitExceed, isFirstQuotaWarning, addContact, bulkAddContacts, getContacts, getContactByPhone, deleteContact, clearContacts, setContactTags, getAllContactTags, addMessage, getMessages, updateMessageStatusByWaId, getConversations, getConversationPhones, mergeContactPhone, markRead, getUnreadCounts, createScheduledJob, getScheduledJobs, getScheduledJob, getScheduledJobForCustomer, getPendingScheduledJobs, getRunningScheduledJobs, updateScheduledJob, cancelScheduledJob, pauseScheduledJob, archiveChat, unarchiveChat, getArchivedPhones, deleteChatHistory, getTotalUnreadCount, addPushSubscription, removePushSubscription, getPushSubscriptions, addAuditLog, getAuditLog, createTemplate, getTemplates, getTemplate, updateTemplate, deleteTemplate, getAutoReplyLastSent, recordAutoReplySent, createChangelogEntry, getChangelogEntries, getChangelogEntry, updateChangelogEntry, deleteChangelogEntry, getLatestChangelogId, setLastSeenChangelog, getKnownChangelogCommitShas, createAdminRequest, getAdminRequests, getAdminRequest, deleteAdminRequest, getAdminRequestsCount, getNewAdminRequestsCount, markAdminRequestsSeen, replyAdminRequest, getCustomerRequests, getUnreadReplyCount, markRepliesRead, countRecentCustomerRequests, getAdminPushSubscriptions };
