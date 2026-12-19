# Claude için WhatsApp bağlayıcısı (MCP)

Claude'un senin WhatsApp API'n üzerinden mesaj göndermesini sağlar. Üç araç sunar:
`wa_status`, `wa_contacts`, `wa_send`. Mesaj göndermeden önce Claude'dan alıcıyı ve metni sana
göstermesi, onayını alması istenir; Claude uygulaması da araç çağrısı için ayrıca onay sorar.

## Kurulum (sunucuda) — tek komut

Normal müşteri kurulumları bu adımdan etkilenmez; bağlayıcı yalnızca açıkça istenirse kurulur.

```bash
INSTALL_MCP=1 bash ~/whatsapp-api/install.sh
```

Betik `mcp/.env` dosyasını oluşturur, gizli yolu (`MCP_SECRET`) kendisi üretir. Token boşsa
bağlayıcıyı başlatmaz ve ne yapacağını söyler. Token'ı yaz (müşteri token'ın; panelden alırsın):

```bash
nano ~/whatsapp-api/mcp/.env      # WA_API_TOKEN=... satırını doldur
```

Sonra betiği tekrar çalıştır; bağlayıcı pm2'de `whatsapp-mcp` adıyla başlar ve sonunda
Claude'a gireceğin adresi yazar:

```bash
bash ~/whatsapp-api/install.sh
```

`mcp/.env` bir kez oluştuktan sonra, sonraki güncellemelerde `INSTALL_MCP=1` yazmana gerek kalmaz.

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

## AdMob araçları (isteğe bağlı)

`mcp/admob-anahtar/` klasörü varsa üç salt okunur araç daha açılır: `admob_hesaplar`,
`admob_uygulamalar`, `admob_rapor`. Klasöre Google Cloud'dan indirilen OAuth istemci dosyasını
`client.json` adıyla, her Google hesabı için alınan yenileme anahtarını `token_<hesap>.json`
adıyla koy. Klasör git'e girmez. Farklı bir yer için `.env`'e `ADMOB_KEY_DIR=` yaz.

```bash
pm2 restart whatsapp-mcp
```
