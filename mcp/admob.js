// mcp/admob.js — AdMob API'yi Claude'a salt okunur araç olarak açar.
// Anahtar klasörü (varsayılan mcp/admob-anahtar, ADMOB_KEY_DIR ile değişir):
//   client.json            Google Cloud'dan indirilen OAuth istemci dosyası
//   token_<hesap>.json     {"refresh_token": "..."} — her Google hesabı için bir dosya
// Klasör ya da dosyalar yoksa AdMob araçları hiç kaydedilmez.
const fs = require('fs');
const path = require('path');
const { z } = require('zod');

const DIR = process.env.ADMOB_KEY_DIR || path.join(__dirname, 'admob-anahtar');
const API = 'https://admob.googleapis.com/v1';

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DIR, 'client.json'), 'utf8'));
    const client = raw.installed || raw.web;
    const accounts = {};
    for (const f of fs.readdirSync(DIR)) {
      const m = f.match(/^token_(.+)\.json$/);
      if (!m) continue;
      const t = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (t.refresh_token) accounts[m[1]] = t.refresh_token;
    }
    if (!client || !Object.keys(accounts).length) return null;
    return { client, accounts };
  } catch { return null; }
}

const tokenCache = {}; // hesap -> { token, exp }

async function accessToken(cfg, hesap) {
  const c = tokenCache[hesap];
  if (c && c.exp > Date.now() + 60000) return c.token;
  const body = new URLSearchParams({
    client_id: cfg.client.client_id,
    client_secret: cfg.client.client_secret,
    refresh_token: cfg.accounts[hesap],
    grant_type: 'refresh_token',
  });
  const r = await fetch(cfg.client.token_uri || 'https://oauth2.googleapis.com/token', { method: 'POST', body });
  const d = await r.json();
  if (!r.ok) throw new Error(`${hesap} anahtarı yenilenemedi: ${d.error_description || d.error || r.status}`);
  tokenCache[hesap] = { token: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return d.access_token;
}

async function api(cfg, hesap, method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: { Authorization: 'Bearer ' + await accessToken(cfg, hesap), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error((data.error && data.error.message) || `AdMob API ${r.status}`);
  return data;
}

async function listAll(cfg, hesap, p, key) {
  let items = [], token = '';
  do {
    const d = await api(cfg, hesap, 'GET', p + '?pageSize=200' + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
    items = items.concat(d[key] || []);
    token = d.nextPageToken;
  } while (token);
  return items;
}

async function publishers(cfg, hesap) {
  const d = await api(cfg, hesap, 'GET', '/accounts');
  return d.account || [];
}

function toDate(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error('Tarih YYYY-AA-GG biçiminde olmalı: ' + s);
  return { year: +m[1], month: +m[2], day: +m[3] };
}

function metricValue(v) {
  if (!v) return null;
  if (v.microsValue !== undefined) return Number(v.microsValue) / 1e6;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  return null;
}

const out = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: 'Hata: ' + e.message }] });

function registerAdmobTools(s) {
  const cfg = loadConfig();
  if (!cfg) return false;
  const names = Object.keys(cfg.accounts);
  const hesapSchema = z.string().optional().describe('Google hesabı adı (' + names.join(', ') + '). Boşsa hepsi.');
  const pick = (hesap) => {
    if (!hesap) return names;
    if (!cfg.accounts[hesap]) throw new Error('Bilinmeyen hesap: ' + hesap + '. Olanlar: ' + names.join(', '));
    return [hesap];
  };

  s.registerTool('admob_hesaplar', {
    description: 'Bağlı Google hesaplarını ve her birindeki AdMob yayıncı hesabını (pub-..., para birimi, saat dilimi) listeler.',
    inputSchema: { hesap: hesapSchema },
    annotations: { readOnlyHint: true },
  }, async ({ hesap }) => {
    try {
      const res = {};
      for (const h of pick(hesap)) {
        try { res[h] = await publishers(cfg, h); } catch (e) { res[h] = { hata: e.message }; }
      }
      return out(res);
    } catch (e) { return fail(e); }
  });

  s.registerTool('admob_uygulamalar', {
    description: 'AdMob hesaplarındaki uygulamaları ve reklam birimlerini listeler.',
    inputSchema: {
      hesap: hesapSchema,
      reklam_birimleri: z.boolean().optional().describe('true ise reklam birimlerini de getirir'),
    },
    annotations: { readOnlyHint: true },
  }, async ({ hesap, reklam_birimleri }) => {
    try {
      const res = {};
      for (const h of pick(hesap)) {
        try {
          res[h] = [];
          for (const pub of await publishers(cfg, h)) {
            const apps = (await listAll(cfg, h, `/${pub.name}/apps`, 'apps')).map(a => ({
              appId: a.appId,
              ad: (a.manualAppInfo && a.manualAppInfo.displayName) || (a.linkedAppInfo && a.linkedAppInfo.displayName),
              magazaId: a.linkedAppInfo && a.linkedAppInfo.appStoreId,
              platform: a.platform,
              durum: a.appApprovalState,
            }));
            const entry = { yayinci: pub.publisherId, uygulamalar: apps };
            if (reklam_birimleri) {
              entry.reklam_birimleri = (await listAll(cfg, h, `/${pub.name}/adUnits`, 'adUnits')).map(u => ({
                adUnitId: u.adUnitId, appId: u.appId, ad: u.displayName, bicim: u.adFormat,
              }));
            }
            res[h].push(entry);
          }
        } catch (e) { res[h] = { hata: e.message }; }
      }
      return out(res);
    } catch (e) { return fail(e); }
  });

  s.registerTool('admob_rapor', {
    description: 'AdMob ağ raporu: tarih aralığında tahmini kazanç (hesabın para biriminde), gösterim, tıklama, istek, eşleşen istek. Kırılım: tarih, uygulama, ülke, reklam birimi, biçim.',
    inputSchema: {
      baslangic: z.string().describe('Başlangıç tarihi, YYYY-AA-GG'),
      bitis: z.string().describe('Bitiş tarihi, YYYY-AA-GG (dahil)'),
      kirilim: z.array(z.enum(['DATE', 'MONTH', 'APP', 'COUNTRY', 'AD_UNIT', 'FORMAT', 'PLATFORM'])).optional()
        .describe('Gruplama boyutları. Boşsa toplam tek satır.'),
      hesap: hesapSchema,
    },
    annotations: { readOnlyHint: true },
  }, async ({ baslangic, bitis, kirilim, hesap }) => {
    try {
      const spec = {
        dateRange: { startDate: toDate(baslangic), endDate: toDate(bitis) },
        dimensions: kirilim || [],
        metrics: ['ESTIMATED_EARNINGS', 'IMPRESSIONS', 'CLICKS', 'AD_REQUESTS', 'MATCHED_REQUESTS'],
      };
      const res = {};
      for (const h of pick(hesap)) {
        try {
          res[h] = [];
          for (const pub of await publishers(cfg, h)) {
            const stream = await api(cfg, h, 'POST', `/${pub.name}/networkReport:generate`, { reportSpec: spec });
            const rows = [];
            for (const part of (Array.isArray(stream) ? stream : [stream])) {
              if (!part.row) continue;
              const row = {};
              for (const [k, v] of Object.entries(part.row.dimensionValues || {})) row[k] = v.displayLabel || v.value;
              for (const [k, v] of Object.entries(part.row.metricValues || {})) row[k] = metricValue(v);
              rows.push(row);
            }
            res[h].push({ yayinci: pub.publisherId, para_birimi: pub.currencyCode, satirlar: rows.slice(0, 500), satir_sayisi: rows.length });
          }
        } catch (e) { res[h] = { hata: e.message }; }
      }
      return out(res);
    } catch (e) { return fail(e); }
  });

  console.log('AdMob araçları açık, hesaplar: ' + names.join(', '));
  return true;
}

module.exports = { registerAdmobTools };
