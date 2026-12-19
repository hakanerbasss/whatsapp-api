// mcp/server.js — WhatsApp API'yi Claude'a araç olarak açan MCP bağlayıcısı.
// Ana uygulamadan ayrı bir süreçtir; WhatsApp API'ye yerel HTTP ile bağlanır.
//
// Ortam değişkenleri (mcp/.env veya pm2 env):
//   WA_API_URL        WhatsApp API adresi (varsayılan http://127.0.0.1:3000)
//   WA_API_TOKEN      Kendi müşteri token'ın (x-api-token). Sunucuda kalır, Claude'a verilmez.
//   MCP_SECRET        Bağlayıcı adresindeki gizli yol parçası: https://alanadi/mcp/<MCP_SECRET>
//   MCP_PORT          Dinlenecek port (varsayılan 3100, yalnızca 127.0.0.1)
//   ALLOWED_RECIPIENTS (isteğe bağlı) virgülle ayrılmış izinli numaralar. Doluysa yalnızca bunlara gönderilir.
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { registerAdmobTools } = require('./admob');

const API = (process.env.WA_API_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const TOKEN = process.env.WA_API_TOKEN;
const SECRET = process.env.MCP_SECRET;
const PORT = parseInt(process.env.MCP_PORT || '3100', 10);
const ALLOWED = (process.env.ALLOWED_RECIPIENTS || '').split(',').map(s => normalize(s)).filter(Boolean);

if (!TOKEN || !SECRET || SECRET.length < 24) {
  console.error('WA_API_TOKEN ve en az 24 karakterlik MCP_SECRET gerekli.');
  process.exit(1);
}

function normalize(n) {
  let d = String(n || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '90' + d.slice(1);
  return d;
}

async function wa(method, path, body) {
  const r = await fetch(API + path, {
    method,
    headers: { 'x-api-token': TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(data.error || `WhatsApp API ${r.status}`);
  return data;
}

const out = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: 'Hata: ' + e.message }] });

function buildServer() {
  const s = new McpServer({ name: 'whatsapp-api', version: '1.0.0' });

  s.registerTool('wa_status', {
    description: 'WhatsApp bağlantı durumunu, bağlı numarayı ve günlük mesaj limitini gösterir.',
    annotations: { readOnlyHint: true },
  }, async () => { try { return out(await wa('GET', '/api/status')); } catch (e) { return fail(e); } });

  s.registerTool('wa_contacts', {
    description: 'Kayıtlı kişileri listeler (isim, numara, etiket). Mesaj göndermeden önce numarayı bulmak için kullan.',
    inputSchema: { search: z.string().optional().describe('İsim veya numarada aranacak metin') },
    annotations: { readOnlyHint: true },
  }, async ({ search }) => {
    try {
      const r = await wa('GET', '/api/contacts');
      let list = r.contacts || [];
      if (search) {
        const q = search.toLowerCase(), qd = search.replace(/\D/g, '');
        list = list.filter(c => JSON.stringify(c).toLowerCase().includes(q) || (qd && String(c.phone || c.number || '').includes(qd)));
      }
      return out({ count: list.length, contacts: list.slice(0, 50) });
    } catch (e) { return fail(e); }
  });

  s.registerTool('wa_send', {
    description: 'WhatsApp metin mesajı gönderir. ÖNEMLİ: Göndermeden önce alıcıyı ve mesajın tam metnini kullanıcıya göster ve açık onayını al. Onay yoksa çağırma.',
    inputSchema: {
      to: z.string().describe('Alıcı telefon numarası (örn. 905xxxxxxxxx veya 05xxxxxxxxx)'),
      message: z.string().min(1).max(4000).describe('Gönderilecek mesajın tam metni'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ to, message }) => {
    try {
      const num = normalize(to);
      if (num.length < 10) throw new Error('Geçersiz numara');
      if (ALLOWED.length && !ALLOWED.includes(num)) throw new Error('Bu numara izinli alıcılar listesinde değil');
      return out(await wa('POST', '/api/send', { to: num, message }));
    } catch (e) { return fail(e); }
  });

  registerAdmobTools(s);

  return s;
}

const app = express();
app.use(express.json({ limit: '1mb' }));

function secretOk(given) {
  const a = Buffer.from(String(given)), b = Buffer.from(SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/mcp/:secret', async (req, res) => {
  if (!secretOk(req.params.secret)) return res.status(404).end();
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Sunucu hatası' }, id: null });
  }
});
app.all('/mcp/:secret', (req, res) => res.status(405).set('Allow', 'POST').end());

app.listen(PORT, '127.0.0.1', () => console.log(`WhatsApp MCP bağlayıcısı 127.0.0.1:${PORT} üzerinde`));
