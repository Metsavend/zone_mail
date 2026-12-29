# Zone Mail — Modernne HTML/Node.js veebimeil

Kiire, puhas ja nutikate kategooriatega veebipõhine meilirakendus, mis ühendub otse **Zone.ee** IMAP (`imap.zone.eu:993`) ja SMTP (`smtp.zone.eu:465`) serveritega.

## Funktsioonid
- **Modernne tume ja hele teema** (ühe klikiga vahetatav)
- **Kolmepaneeliline vaade** (kaustad + kirjade nimekiri + kirja eelvaade)
- **Nutikad kategooriad / kiirvaated** (*Arved ja maksed*, *GitHub & Arendus*, *Teavitused*, *Uudiskirjad & Pakkumised*) + võimalus lisada oma reegleid (`+` nupust)
- **Kiirfiltrid ja otsing**: Lugemata, Tärniga, Manusega + reaalajas otsing ja serveripoolne IMAP otsing
- **Kiire lehekülgede laadimine** ka 30 000+ kirjaga postkastis
- **Kirjade saatmine, vastamine, edastamine, manuste üles- ja allalaadimine**
- **Demo-režiim** sisselogimise ekraanil, et liidest kohe proovida

## Käivitamine oma arvutis
```powershell
npm install
npm start
```
Seejärel ava brauseris: `http://127.0.0.1:3000`

## Ülespanek Zone.ee veebimajutusse (Node.js)
Zone.ee virtuaalserveris (Pakett II / III) on sisseehitatud Node.js rakenduste tugi:
1. Lae projekti failid (ilma `node_modules` kaustata) FTP/SSH kaudu oma Zone serverisse (nt kausta `~/zone-mail`).
2. Käivita serveris `npm install`.
3. Ava Zone halduspaneelis **Veebiserver → Node.js rakendused** (või PM2) ja määra käivitusfailiks `server.js`.
4. Suuna oma alamdomeen (nt `mail.sinudomeen.ee`) **HTTPS-iga** sellele rakendusele.

## Turvalisuse seaded avalikus serveris (keskkonnamuutujad)
- `HOST=0.0.0.0` ja `PORT=3000` (või Zone määratud port)
- `LOCK_ZONE_HOSTS=true` — lubab ühenduda ainult `imap.zone.eu:993` ja `smtp.zone.eu:465` pihta (välistab serveri kuritarvitamise teiste serverite skännimiseks)
- `DISABLE_DEMO=true` — lülitab demo-režiimi avalikus serveris välja
- `ALLOWED_DOMAIN=sinudomeen.ee` — *(valikuline)* lubab sisse logida ainult sinu domeeni aadressidel
- `ALLOWED_EMAILS=sina@sinudomeen.ee` — *(valikuline)* lubab sisse logida ainult konkreetsel e-posti aadressil

> **Kuidas sisselogimine töötab:** Server ei salvesta paroole kettale. Iga kasutaja logib sisse oma Zone e-posti ja parooliga ning saab eraldi krüpteeritud `HttpOnly` sessiooniküpsise. Lisaks piirab server automaatselt ebaõnnestunud sisselogimiskatseid (max 8 katset 15 minuti jooksul IP kohta).

