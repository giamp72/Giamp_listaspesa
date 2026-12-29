# Lista della Spesa su Cloudflare

Un unico Worker serve la pagina (`public/`) e l'API (`src/worker.js`).

| Parte | Dove |
|---|---|
| Dati | D1 `lista-spesa`, schema in `migrations/` |
| Permessi (prima RLS) | `TABLES`, `runOp` e `RPC` in `src/worker.js` |
| Password, blocco dopo 10 tentativi | Durable Object `LoginGuard` (scrypt; qui la CPU ha un limite di 30 s, nel Worker gratuito 10 ms) |
| Tempo reale | Durable Object `ListRoom` (WebSocket con ibernazione) |
| Foto prodotti | tabella `images`, ridimensionate dal browser a 1200 px |

Non c'è registrazione libera: l'amministratore crea gli utenti da **Altro → Utenti**.
Le password temporanee valgono 30 giorni e vanno cambiate prima di vedere qualsiasi dato.

## Password dimenticata

Il pulsante nella schermata di accesso invia una password temporanea dal Gmail indicato in `GMAIL_USER` (`src/mail.js`, SMTP su TLS).
Vale 60 minuti, al massimo 3 richieste l'ora per utente; la password di prima resta valida finché la temporanea non viene usata.
Serve il segreto `GMAIL_APP_PASSWORD`, una [password per le app](https://myaccount.google.com/apppasswords) di Google, da impostare nel Worker `listaspesa` su Cloudflare (**Settings → Variables and Secrets**, tipo Secret). Google la revoca quando si cambia la password dell'account: in quel caso va creata di nuovo.

## Comandi

```
npm install
npm test          # prove dell'API su un database locale usa e getta
npm run dev       # app in locale
npx wrangler d1 migrations apply lista-spesa --remote   # nuove migrazioni
npx wrangler deploy
```

## Indirizzi

L’app si apre da <https://listaspesa.giamp-dev.workers.dev>, l’indirizzo del Worker. Resta valido anche <https://listaspesa-giamp.pages.dev>: è un progetto Cloudflare Pages con il solo file `pages/_worker.js`, che passa ogni richiesta al Worker `listaspesa` con il service binding `APP`. Codice, dati e password stanno in un posto solo; l'accesso va fatto una volta per ciascun indirizzo.
