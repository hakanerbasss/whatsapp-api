# Claude için WhatsApp bağlayıcısı (MCP)

Claude'un senin WhatsApp API'n üzerinden mesaj göndermesini sağlar. Üç araç sunar:
`wa_status`, `wa_contacts`, `wa_send`. Mesaj göndermeden önce Claude'dan alıcıyı ve metni sana
göstermesi, onayını alması istenir; Claude uygulaması da araç çağrısı için ayrıca onay sorar.

## Kurulum (sunucuda)

```bash
cd ~/whatsapp-api/mcp
npm install
cp .env.example .env
nano .env        # WA_API_TOKEN ve MCP_SECRET'i doldur
```

Gizli yol için uzun rastgele bir değer üret:

```bash
openssl rand -hex 24
```

Başlat:

```bash
pm2 start ~/whatsapp-api/mcp/server.js --name whatsapp-mcp
pm2 save
```

## nginx — HTTPS ile dışarı aç

`wa.wizaicorp.com` sunucu bloğuna ekle (yalnızca `/mcp/` yolu):

```nginx
location /mcp/ {
    proxy_pass http://127.0.0.1:3100;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

```bash
nginx -t && systemctl reload nginx
```

## Claude'a ekle

Claude → Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle. Adres:

```
https://wa.wizaicorp.com/mcp/<MCP_SECRET değerin>
```

Bu adres bir parola gibidir; kimseyle paylaşma. Sızarsa `.env`'de `MCP_SECRET`'i değiştirip
`pm2 restart whatsapp-mcp` yap, Claude'da adresi güncelle.

## Güvenlik notları

- Token (`WA_API_TOKEN`) yalnızca sunucuda kalır, Claude'a hiç gösterilmez.
- Bağlayıcı yalnızca 127.0.0.1'i dinler; dışarıya sadece nginx'in `/mcp/` yolu açılır.
- `ALLOWED_RECIPIENTS` doldurulursa Claude yalnızca o numaralara gönderebilir (ör. sadece eşin).
- Günlük mesaj limitin ve WhatsApp API'nin kendi kuralları aynen geçerlidir.
