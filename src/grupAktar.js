// Tek bir WhatsApp grubunun duyurularını, sahibinin kendi uygulamasına (ör. TİS Asistanı onay kutusu) aktarır.
// Ayarlı değilse hiçbir şey yapmaz. Süzme BURADA, mesaj sunucudan çıkmadan yapılır: yalnızca seçilen grubun metni
// gönderilir; gönderen adı, numarası, medya ve birebir sohbetler hiçbir zaman gönderilmez.
//
// .env:
//   GRUP_AKTAR_AD       grubun adı (büyük/küçük harf ve Türkçe harf farkı gözetilmez); birden çok grup "|" ile ayrılır
//   GRUP_AKTAR_URL      metnin POST edileceği adres
//   GRUP_AKTAR_ANAHTAR  iki uygulamanın bildiği gizli anahtar (X-Grup-Anahtari başlığında gider)
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { normalizeMessageContent } = require('baileys');

// İlk eşleşen grubun kimliği buraya sabitlenir: sonradan aynı adla açılan başka bir grup kabul edilmez.
const KAYIT = path.join(__dirname, '../data/grup-aktar.json');
const YENIDEN_BAK_MS = 10 * 60 * 1000;
const bakilanlar = new Map(); // eşleşmeyen grup → en son bakılma zamanı

function sadelestir(ad) {
  return (ad || '').toLocaleLowerCase('tr')
    .replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function arananlar() {
  return (process.env.GRUP_AKTAR_AD || '').split('|').map(sadelestir).filter(Boolean);
}

// { "sadeleştirilmiş ad": { jid, customerId } }. Eski tek gruplu biçim ({ ad, jid, customerId }) de okunur.
function sabitler() {
  try {
    const k = JSON.parse(fs.readFileSync(KAYIT, 'utf8'));
    return k.ad ? { [k.ad]: { jid: k.jid, customerId: k.customerId } } : k;
  } catch (e) { return {}; }
}

// Teşhis: grup henüz bulunmamışken gelen grup mesajlarının NEDEN atlandığı kayda yazılır (mesaj içeriği yazılmaz).
// Grup bulununca susar; süreç başına en çok TESHIS_EN_COK satır.
const TESHIS_EN_COK = 200;
let teshisSayisi = 0;

function izle(customerId, messages, type) {
  try {
    const adlar = arananlar();
    const sabit = sabitler();
    if (adlar.every(ad => sabit[ad]) || teshisSayisi >= TESHIS_EN_COK) return; // ayarlı değil ya da hepsi bulundu
    for (const msg of messages) {
      if (!msg.key?.remoteJid?.endsWith('@g.us') || teshisSayisi >= TESHIS_EN_COK) continue;
      teshisSayisi++;
      const eksik = !process.env.GRUP_AKTAR_URL || !process.env.GRUP_AKTAR_ANAHTAR;
      console.log(`[grup-aktar] grup mesajı geldi (müşteri ${customerId}): tür=${type}, bu numaradan=${msg.key.fromMe ? 'evet' : 'hayır'}, `
        + `içerik=${msg.message ? Object.keys(msg.message).join('+') : 'okunamadı'}${eksik ? ', UYARI: adres ya da anahtar ayarlı değil' : ''}`);
    }
  } catch (e) { console.error('⚠️  [grup-aktar]', e.message); }
}

async function grupMu(customerId, sock, jid, adlar) {
  const sabit = sabitler();
  if (adlar.some(ad => sabit[ad]?.jid === jid && String(sabit[ad].customerId) === String(customerId))) return true;
  const eksik = adlar.filter(ad => !sabit[ad]); // bulunmuş bir adla ikinci bir grup kabul edilmez
  if (!eksik.length) return false;
  const anahtar = `${customerId}:${jid}`;
  if (Date.now() - (bakilanlar.get(anahtar) || 0) < YENIDEN_BAK_MS) return false;
  const bilgi = await sock.groupMetadata(jid);
  const gorulen = sadelestir(bilgi?.subject);
  // announce: yalnızca yöneticilerin yazabildiği duyuru grubu olmalı.
  if (!eksik.includes(gorulen) || !bilgi.announce) {
    // Yalnızca aranan adlara benzeyen grupların adı kayda yazılır; kişinin öteki grupları yazılmaz.
    const benzer = eksik.some(ad => ad.split(' ').some(s => s.length > 2 && gorulen.split(' ').includes(s)));
    if (benzer) {
      console.log(`[grup-aktar] görülen grup "${bilgi?.subject}" eşleşmedi: ad ${eksik.includes(gorulen) ? 'tutuyor' : 'tutmuyor'}, `
        + `yalnız yöneticiler yazıyor=${bilgi?.announce ? 'evet' : 'hayır'}`);
    }
    bakilanlar.set(anahtar, Date.now());
    return false;
  }
  fs.writeFileSync(KAYIT, JSON.stringify({ ...sabitler(), [gorulen]: { jid, customerId } }));
  console.log(`[grup-aktar] "${bilgi.subject}" grubu bulundu (müşteri ${customerId}); yeni duyurular aktarılacak.`);
  return true;
}

function gonder(url, anahtar, govde, deneme = 1) {
  const tekrar = neden => {
    if (deneme >= 5) return console.error(`⚠️  [grup-aktar] duyuru aktarılamadı: ${neden}`);
    setTimeout(() => gonder(url, anahtar, govde, deneme + 1), deneme * 60 * 1000);
  };
  try {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(govde), 'X-Grup-Anahtari': anahtar }
    }, res => {
      res.resume();
      if (res.statusCode >= 300) tekrar(`sunucu ${res.statusCode} döndü`);
      else console.log('[grup-aktar] duyuru onay kutusuna gönderildi.');
    });
    req.on('error', e => tekrar(e.message));
    req.setTimeout(15000, () => req.destroy(new Error('zaman aşımı')));
    req.end(govde);
  } catch (e) { console.error('⚠️  [grup-aktar]', e.message); }
}

async function aktar(customerId, sock, msg) {
  const adlar = arananlar();
  const url = process.env.GRUP_AKTAR_URL;
  const anahtar = process.env.GRUP_AKTAR_ANAHTAR;
  if (!adlar.length || !url || !anahtar) return;
  const m = normalizeMessageContent(msg.message); // süreli/belge sarmalayıcılarını açar
  const metin = (m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption
    || m?.videoMessage?.caption || m?.documentMessage?.caption || '').trim();
  if (!metin) return;
  if (!(await grupMu(customerId, sock, msg.key.remoteJid, adlar))) return;
  gonder(url, anahtar, JSON.stringify({ mesaj_id: msg.key.id, metin, zaman: Number(msg.messageTimestamp) || 0 }));
}

module.exports = { aktar, izle, sadelestir };
