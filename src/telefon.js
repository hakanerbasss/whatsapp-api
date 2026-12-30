// Bağlanma ekranına yazılan numarayı WhatsApp'ın istediği biçime (ülke koduyla, yalnız rakam) çevirir.
// Ülke kodu TAHMİN EDİLMEZ (her kullanıcı Türkiye'den bağlanmıyor): yazılmamışsa kullanıcıya söylenir.
// Dönüş: { numara } ya da { hata: 'country_code_missing' | 'invalid_phone' }.
function baglantiNumarasi(girdi) {
  const ham = String(girdi || '').trim();
  let arti = ham.startsWith('+');
  let n = ham.replace(/\D/g, '');
  if (!arti && n.startsWith('00')) { n = n.slice(2); arti = true; } // 0090…
  // Baştaki 0 ya da 5 ile başlayan 10 hane (yerel cep numarası) veya 11 haneden kısa numara: ülke kodu yok.
  if (!arti && (n.startsWith('0') || /^5\d{9}$/.test(n) || (n.length >= 7 && n.length < 11))) return { hata: 'country_code_missing' };
  if (n.startsWith('900')) n = '90' + n.slice(3); // +90 0553…
  const gecerli = n.startsWith('90') ? /^90[2-5]\d{9}$/.test(n)
    : !n.startsWith('0') && n.length >= (arti ? 8 : 11) && n.length <= 15;
  return gecerli ? { numara: n } : { hata: 'invalid_phone' };
}

module.exports = { baglantiNumarasi };
