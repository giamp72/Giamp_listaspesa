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

```
npm install
npm test          # prove dell'API su un database locale usa e getta
npm run dev       # app in locale
npx wrangler d1 migrations apply lista-spesa --remote   # nuove migrazioni
npx wrangler deploy
```

## Indirizzo pubblico

L'app si apre da <https://listaspesa-giamp.pages.dev>. È un progetto Cloudflare Pages con il solo file `pages/_worker.js`, che passa ogni richiesta al Worker `lista-spesa` con il service binding `APP`. Codice, dati e password restano in un posto solo, e per aggiornare l'app basta pubblicare il Worker.
