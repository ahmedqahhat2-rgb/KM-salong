# KM Salong – hemsida och bokningssystem

Filer:

| Fil | Vad den gör |
|---|---|
| `index.html` | Hemsidan med SEO, priser, omdömen och bokning |
| `admin.html` | Ägarens bokningslista. Här markerar ägaren uteblivna besök (som då debiteras), avbokar och blockerar tider |
| `server.js` | Backend: bokningar, dubbelbokningsskydd, SMS och kortdebitering |
| `config.json` | Frisörer, tjänster, priser, öppettider och stängda dagar. **Ändra här.** |
| `.env.example` | Mall för nycklar. Kopiera till `.env` |

## Så fungerar det

1. Kunden väljer en tjänst och en ledig tid. Salongen har en frisör, så steget där kunden väljer frisör visas inte. Lägg till fler i `config.json` om salongen anställer, så dyker steget upp av sig själv.
2. Kunden fyller i namn och mobilnummer och godkänner avbokningsreglerna.
3. Kunden registrerar ett kort via Stripe. **Inget dras då.** Kunden betalar i salongen.
4. Servern låser tiden. Två bokningar kan aldrig överlappa, inte ens om två personer klickar samtidigt. Det sköts av en databastransaktion och ett unikt index.
5. **Ägaren får ett SMS** på 076-585 29 88 med tjänst, tid och kund.
6. Kunden får en SMS-bekräftelse med avbokningslänk. Ungefär 26 timmar före besöket kommer en påminnelse.
7. Avbokning tidigare än 24 timmar innan är gratis. Avbokning senare än så debiterar automatiskt **hela priset** från det sparade kortet. Ägaren får ett SMS om det.
8. Om kunden inte kommer trycker ägaren på "Uteblev – debitera" i `/admin`.

## Kom igång

1. **Node 22.5 eller senare** krävs. Inga npm-paket behövs.
2. **46elks** (SMS): skapa ett konto på 46elks.se och fyll på saldo, ungefär 0,35 kr per SMS. Kopiera API-användarnamn och lösenord.
3. **Stripe** (kort):
   - Skapa ett konto på stripe.com med företagets organisationsnummer.
   - Kopiera `Publishable key` (pk_live_…) och `Secret key` (sk_live_…).
   - Testa först med `pk_test_` och `sk_test_` och testkortet 4242 4242 4242 4242.
4. `cp .env.example .env` och fyll i nycklarna.
5. `node server.js` och öppna sedan http://localhost:3000.

## Publicera

Kör `server.js` på en server som alltid är igång, till exempel Railway, Render, Fly.io eller en VPS. Peka sedan domänen dit, till exempel kmsalong.se.

- Sätt `BASE_URL=https://kmsalong.se`. Den används i SMS-länkarna och i sitemap.
- Databasen `bokningar.db` måste ligga på en disk som sparas mellan omstarter, till exempel en volume. Ta backup.
- HTTPS krävs för Stripe. Det ingår hos hostarna ovan.
- Uppdatera `canonical`, `og:url` och `@id` i `index.html` om domänen inte blir kmsalong.se.

## SEO efter publicering

- Lägg in webbadressen i **Google Företagsprofil** under "Lägg till webbplats" och "Bokningslänk".
- Skicka in `https://kmsalong.se/sitemap.xml` i Google Search Console.
- Byt ut den grafiska hero-bilden mot egna foton på salongen och klippningarna. Använd beskrivande alt-texter, till exempel "Skin fade hos KM Salong i Oskarshamn".

## Juridik (kontrollera själv)

- Villkoren visas och godkänns med en kryssruta före bokning. Kunden kan inte boka utan att godkänna.
- Lägg gärna till en kort integritetspolicy (GDPR) om hur namn och telefonnummer sparas.
- Stripe kräver att villkoren för debitering i efterhand ("off-session") framgår tydligt. Det gör de i bokningen och i SMS:et.
