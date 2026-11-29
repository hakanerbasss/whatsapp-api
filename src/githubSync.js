// src/githubSync.js — "Yenilikler" panelindeki otomatik GitHub commit günlüğü.
// Depo public olduğu için kimlik doğrulama gerekmez; GitHub'ın kimliksiz istek kotası
// (IP başına saatte ~60) saatlik senkronizasyon için fazlasıyla yeterli.
//
// Commit mesajları (bu projenin kendi kuralı) uzun, çok paragraflı Türkçe açıklamalar
// içerebilir (ör. "neden" kısmı, kod örnekleri) — bunların tamamını müşteriye göstermek
// hem çok teknik hem de gereksiz uzun olur. Bu yüzden yalnızca commit başlığı (ilk satır)
// ve varsa hemen ardından gelen ilk paragraf alınır, geri kalanı atılır.
const https = require('https');
const db = require('./database');

const REPO = 'hakanerbasss/whatsapp-api';
const API_HOST = 'api.github.com';

function fetchCommits(perPage = 30) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: API_HOST,
      path: `/repos/${REPO}/commits?sha=main&per_page=${perPage}`,
      method: 'GET',
      headers: { 'User-Agent': 'whatsapp-api-changelog-sync', 'Accept': 'application/vnd.github+json' }
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`GitHub API ${res.statusCode}: ${data.slice(0, 200)}`));
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('GitHub API zaman aşımı')));
    req.end();
  });
}

function parseCommitMessage(message) {
  const lines = (message || '').split('\n');
  const title = (lines[0] || '').trim();
  let body = '';
  let i = 1;
  while (i < lines.length && lines[i].trim() === '') i++;
  while (i < lines.length && lines[i].trim() !== '') { body += (body ? ' ' : '') + lines[i].trim(); i++; }
  if (body.length > 400) body = body.slice(0, 397) + '…';
  return { title, body };
}

async function syncCommits() {
  try {
    const commits = await fetchCommits(30);
    const known = new Set(db.getKnownChangelogCommitShas());
    // En eskiden en yeniye ekleniyor ki yeni kayıtların id sırası da kronolojiyle uyuşsun.
    const newOnes = commits.filter(c => c.sha && !known.has(c.sha)).reverse();
    let added = 0;
    for (const c of newOnes) {
      const { title, body } = parseCommitMessage(c.commit?.message);
      if (!title) continue;
      db.createChangelogEntry({
        source: 'github',
        commit_sha: c.sha,
        commit_url: c.html_url,
        title_tr: title,
        body_tr: body
      });
      added++;
    }
    return added;
  } catch (e) {
    console.error('⚠️  GitHub değişiklik günlüğü senkronizasyonu başarısız:', e.message);
    return 0;
  }
}

function start() {
  // Sunucu her başladığında kısa bir gecikmeyle bir kez, sonra saatte bir.
  setTimeout(syncCommits, 20 * 1000);
  setInterval(syncCommits, 60 * 60 * 1000);
}

module.exports = { syncCommits, start };
