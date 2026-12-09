# FLOP Agent — Adım adım kullanım

Bu proje BLACKBOX'tan bağımsızdır. Bir kez cüzdanı aktar, sonra PowerShell'den çalıştır.

![Agent akışı](docs/images/workflow.svg)

## 1. Kur ve indir

Windows PowerShell 5.1/7, Node.js 22+, Git ve pnpm 11 gerekir.

~~~powershell
node --version
git --version
npm install --global pnpm@11.25.0
git clone https://github.com/khenzarr/flop-agent.git
cd flop-agent
pnpm install --frozen-lockfile
~~~

Zaten indirdiysen mevcut proje klasörünü kullan.

![Kurulum sırası](docs/images/setup.svg)

## 2. Ödemesiz demoyu çalıştır

~~~powershell
.\Start-Agent.ps1 -Mode demo
~~~

Üç sonuç SIMULATED_NO_NETWORK etiketiyle görünür. Bunlar gerçek ödeme değildir.

![Sentetik demo çıktısının açıklayıcı görseli](docs/images/terminal-demo.svg)

## 3. Cüzdanı bir kez aktar

Hesabının **şifreli Polkadot JSON yedeğini** kullan. Yedeği mümkünse repo dışında tut.

~~~powershell
.\scripts\Import-Wallet.ps1 -KeystorePath "C:\WalletBackups\flop-wallet.json"
~~~

Parolayı yerel gizli soruya gir. Seed, özel anahtar veya parolayı sohbete gönderme. Agent yeni hesap açmaz; aktardığın hesabı kullanır. Watch-only hesap imzalayamaz.

Cüzdan JSON'u ve Windows kullanıcına bağlı DPAPI ile korunan parola, Git dışında tutulan .local/vault altında saklanır. Asıl yedek dosyanı ve parolanı koru.

DID aktarımı isteğe bağlıdır:

~~~powershell
.\scripts\Import-Did.ps1 -KeyFile "C:\IdentityBackups\did-key.json"
~~~

DID şifreli saklanır. Doğrudan compute akışı DID kullanmaz ve airdrop ile bağlandığı iddia edilmez.

## 4. Kontrol et ve harcamasız dene

~~~powershell
.\Start-Agent.ps1 -Mode doctor
.\Start-Agent.ps1 -Mode dry-run -Once
~~~

Doctor kurulum, cüzdan ve Testnet bağlantısını kontrol eder. Dry-run miner seçer, kanıtları doğrular ve tutarı gösterir; imza veya escrow açılışı yapmaz.

## 5. Önce bir ücretli iş çalıştır

~~~powershell
.\Start-Agent.ps1 -Once
~~~

Bu komut cüzdanı açar ve otomatik imzalar; tarayıcı penceresi beklenmez.

Toplam harcama üst limiti yoktur. Tutar, seçilen miner'ın doğrulanmış teklif minimumu ile zincir kanal minimumunun büyük olanının **%10 fazlasıdır**. Escrow'un tamamı ödemedir; zincir ücreti ayrıca alınır. Örneğin minimum 7,5 test FLOP ise escrow 8,25 olur; bu sabit bir fiyat değildir.

## 6. Sürekli çalıştır

~~~powershell
.\Start-Agent.ps1
~~~

PowerShell'i açık bırak. Miner seçimi ve rastgele test görevleri otomatik ilerler. Görevler aritmetik, sıralama, birim dönüşümü ve yapılandırılmış veri çıkarımı içerir.

Model tercihleri, bekleme süreleri ve hariç tutulacak miner'lar config.json içindedir. Kendi kontrolündeki diğer miner hesaplarını excludedMiners alanına ekle.

## 7. Durumu izle veya durdur

Aynı klasörde başka bir PowerShell penceresi aç:

~~~powershell
.\Start-Agent.ps1 -Mode status
.\Stop-Agent.ps1
~~~

Normal durdurma mevcut işi bitirip yeni iş başlamadan durur. Yerel beklemeyi kesmek için:

~~~powershell
.\Stop-Agent.ps1 -Now
~~~

-Now yayınlanmış ödemeyi geri almaz veya escrow'u iade etmez.

## 8. Bilinmeyen sonucu kontrol et

~~~powershell
.\Start-Agent.ps1 -Mode reconcile
~~~

Bu komut salt okunur; cüzdanı açmaz veya eski isteği yeniden göndermez.

| Durum | Anlamı |
| --- | --- |
| COMPLETE / FINALIZED_EXACT | Ödeme zincirde tam kanıtla kesinleşti. |
| FAILED_NO_SEND | Zincir gönderimi veya ücretli miner isteği kaydedilmedi. |
| UNKNOWN | İşlem yapılmış olabilir; kaydı koru ve reconcile kullan. |
| REFUNDED | Zincirde tam iade kanıtı bulundu. |

Model yanıtının doğruluğu ile ödemenin kesinleşmesi ayrı değerlendirilir. Kaydedilmiş cevap tek başına ödeme kanıtı değildir.

## Kısa notlar

- .local klasörünü ve cüzdan/kimlik yedeklerini GitHub'a veya sohbete yükleme.
- Betik engelleniyorsa yalnızca ilgili PowerShell süreci için execution-policy geçersiz kılma kullan; makine genelinde ayarı değiştirme.
- LOCK_NEEDS_INSPECTION görülürse işlem/guard durumunu incelemeden kilit dosyalarını silme.
- Rastgele görevler test amaçlıdır. Resmî airdrop ölçütü ham istek sayısı değil, kesinleşmiş compute alımıdır; canlı faucet yönlendirmesi voucher kampanyasının 448897. blokta başladığını belirtiyor. Gelecekteki Mainnet ödülleri ayrı koşullara bağlıdır.
- Yeni repo için 120 test ve canlı harcamasız keşif geçti. Bu bağımsız projeyle ücretli uçtan uca kabul henüz doğrulanmadı.

Daha fazla açıklama: [English README](README.md).

## En düşük maliyet ve otomatik faucet

Bot artık rastgele ilk uygun miner'ı seçmez. Varsayılan olarak dizinden en fazla 100 adayı fiyatlandırır, imzalı teklif ve gerçek zincir minimumuna göre hesaplanan escrow'u karşılaştırır; hazır endpoint'leri en ucuzdan başlayarak dener. %10 pay korunur. Model tercihi eşit fiyatlarda belirleyicidir. Bu, taranan havuzdaki en düşük doğrulanmış ödemedir; bütün ağın mutlak minimumu garantisi değildir. Geniş tarama ilk seçimde daha uzun sürebilir.

Boş hesap, miner taramasından önce ilk faucet dolumunu ister. Sonraki görevlerde bakiye, escrow ve tahmini zincir ücretini karşılamıyorsa otomatik dolum devreye girer. Fonlama beklenirken minerler yeniden taranmaz; cüzdana bağlı bekleme kaydı yeniden başlatmada korunur. config.json içindeki faucet.enabled varsayılan olarak true'dur. Dolum isteğinin kimliği kalıcı saklanır; yanıt kaybolursa yeni talep kimliğiyle kör tekrar yapılmaz.

2 Aralık 2026 canlı kuralları: ilk agent grant 1 test FLOP; sonraki dolum 10 FLOP; kayan 24 saatte hesap başına en fazla 10 FLOP; 24 saat bekleme ve önceki grant'ın inference için harcanmış olması şartı. Canlı servis kuralları değişebilir. Bot bekleme süresinde yeni harcama veya tekrar tekrar faucet talebi başlatmaz. Bakiye geldiğinde güncel miner fiyatını yeniden seçer. Bir faucet yanıtının kabul edilmesi, tek başına ödeme kesinleşmesi sayılmaz.

İlk insan doğrulaması veya operatör işlemi istenirse bu adım atlanmaz; sebep gösterilip servis süresince beklenir. Faucet, limitinden hızlı harcayan botu sınırsız besleyemez. Otomatik dolumu kapatmak için faucet.enabled değerini false yap.

WAITING_FUNDS, hiç yayın yapılmadan fon beklendiğini belirtir; kuyruktaki görev kaybolmaz. UNKNOWN ise yayın yapılmış olabileceği anlamına gelir ve aynı iş yeniden gönderilmez.

Çalışan eski süreç yeni kodu otomatik yüklemez. Önce Stop-Agent.ps1 ile mevcut işi bitirip durdur; ardından Start-Agent.ps1 ile güncel sürümü başlat.
