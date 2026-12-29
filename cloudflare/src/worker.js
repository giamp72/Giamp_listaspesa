import { DurableObject } from 'cloudflare:workers';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { sendMail } from './mail.js';

/* ---------- costanti e utilità ---------- */
const COOKIE = '__Host-sessione';
const SESSION_DAYS = 180;
const TEMP_DAYS = 30;
const RESET_MINUTES = 60;    // durata della password temporanea inviata per email
const RESETS_PER_HOUR = 3;
const MIN_PASSWORD = 8;
const MAX_BODY = 2_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IMAGE_URL = /^\/img\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SQL_UUID = `lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))`;

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (message, code = 'invalid') => new ApiError(400, code, message);
const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
const now = () => new Date().toISOString();
const inDays = d => new Date(Date.now() + d * 86400e3).toISOString();
const normEmail = v => String(v ?? '').trim().toLowerCase();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

function dbError(e) {
  if (e instanceof ApiError) return { message: e.message, code: e.code };
  const m = String(e?.message || e);
  if (m.includes('FOREIGN KEY constraint failed')) return { message: 'Riferimento non valido o ancora in uso.', code: '23503' };
  if (m.includes('UNIQUE constraint failed')) return { message: 'Esiste già un elemento uguale.', code: '23505' };
  console.error(JSON.stringify({ msg: 'errore database', error: m }));
  return { message: 'Errore del server.', code: 'server' };
}

/* ---------- Durable Object: password e limite ai tentativi ----------
   Uno per email. Il calcolo della password è volutamente pesante: qui il limite
   di CPU è 30 s per richiesta, in un Worker gratuito sarebbe 10 ms. */
const SCRYPT = { N: 16384, r: 8, p: 5 };
const MAX_FAILS = 10;
const FAIL_WINDOW = 15 * 60e3;
const DUMMY = 'scrypt$16384$8$5$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(43) + '=';

export class LoginGuard extends DurableObject {
  hash(password) {
    const salt = randomBytes(16);
    const key = scryptSync(password, salt, 32, SCRYPT);
    return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
  }
  // "extra" è l'eventuale password temporanea inviata per email. Funziona anche durante il blocco,
  // con altri 10 tentativi: chi ha sbagliato troppe volte è proprio chi ne ha bisogno.
  async verify(password, stored, extra = null) {
    const fails = (await this.ctx.storage.get('fails')) || 0;
    const locked = fails >= MAX_FAILS;
    if (locked && (!extra || fails >= 2 * MAX_FAILS)) return { ok: false, locked };
    await this.ctx.storage.put('fails', fails + 1);
    if (!fails) await this.ctx.storage.setAlarm(Date.now() + FAIL_WINDOW);
    const matches = hash => {
      const [, N, r, p, salt, key] = (hash || DUMMY).split('$');
      const expected = Buffer.from(key, 'base64');
      const actual = scryptSync(password, Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p });
      return !!hash && timingSafeEqual(actual, expected);
    };
    const ok = !locked && matches(stored), viaReset = !ok && !!extra && matches(extra);
    if (ok || viaReset) await this.reset();
    return { ok: ok || viaReset, viaReset, locked: locked && !viaReset };
  }
  // Al massimo "max" richieste in un'ora
  async allow(max) {
    const n = (await this.ctx.storage.get('requests')) || 0;
    if (n >= max) return false;
    await this.ctx.storage.put('requests', n + 1);
    if (!n) await this.ctx.storage.setAlarm(Date.now() + 3600e3);
    return true;
  }
  async reset() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
  async alarm() { await this.ctx.storage.deleteAll(); }
}

/* ---------- Durable Object: avvisi in tempo reale ----------
   Uno per lista. Invia solo "changed": i dati si rileggono dall'API, che controlla i permessi. */
export class ListRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  async fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  notify() {
    for (const ws of this.ctx.getWebSockets()) { try { ws.send('changed'); } catch {} }
  }
  webSocketMessage() {}
  webSocketClose(ws) { try { ws.close(); } catch {} }
}

/* ---------- sessioni ---------- */
function readCookie(request) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}
const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
const publicUser = u => ({ id: u.id, email: u.email, must_change: !!u.must_change, is_admin: !!u.is_admin, user_metadata: { name: u.name || '' } });

async function createSession(env, user) {
  const token = randomBytes(32).toString('base64url');
  const days = user.must_change ? 1 / 24 : SESSION_DAYS;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)').bind(await sha256(token), user.id, inDays(days))
  ]);
  return cookie(token, Math.round(days * 86400));
}

async function currentUser(request, env) {
  const token = readCookie(request);
  if (!token) return null;
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.must_change, u.is_admin, u.password_hash, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`).bind(hash, now()).first();
  return row ? { ...row, token, tokenHash: hash } : null;
}

/* ---------- accesso alle liste (equivale a can_access_shopping_list) ---------- */
const ACCESSIBLE = '(SELECT id FROM shopping_lists WHERE owner_id = ? UNION SELECT list_id FROM shopping_list_members WHERE user_id = ?)';
async function requireAccess(env, user, listIds) {
  for (const id of new Set(listIds)) {
    const ok = UUID.test(id) && await env.DB.prepare(`SELECT 1 AS ok WHERE ? IN ${ACCESSIBLE}`).bind(id, user.id, user.id).first();
    if (!ok) throw new ApiError(403, 'forbidden', 'Lista non trovata o non accessibile.');
  }
}
async function requireOwner(env, user, listId, message) {
  const ok = UUID.test(String(listId)) && await env.DB.prepare('SELECT 1 AS ok FROM shopping_lists WHERE id = ? AND owner_id = ?').bind(listId, user.id).first();
  if (!ok) throw new ApiError(403, 'forbidden', message);
}

/* ---------- tabelle esposte ----------
   Solo tabelle, colonne e operazioni elencate qui; ogni istruzione è sempre
   limitata alle liste accessibili (scope: list) o alle righe dell'utente (scope: user). */
const text = max => v => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw bad('Testo mancante o troppo lungo.');
  return v.trim();
};
const uuid = v => { if (typeof v !== 'string' || !UUID.test(v)) throw bad('Identificativo non valido.'); return v; };
const int = (min, max) => v => { if (!Number.isInteger(v) || v < min || v > max) throw bad('Numero non valido.'); return v; };
const time = v => { const d = new Date(v); if (isNaN(d)) throw bad('Data non valida.'); return d.toISOString(); };
const imageUrl = v => { if (v == null) return null; if (typeof v !== 'string' || !IMAGE_URL.test(v)) throw bad('Immagine non valida.'); return v; };
const status = v => { if (v !== 'to_buy' && v !== 'purchased') throw bad('Stato non valido.'); return v; };
const cardData = v => {
  if (typeof v !== 'string' || v.length > 1_800_000 || !/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v)) throw bad('Immagine non valida o troppo grande.');
  return v;
};

const TABLES = {
  shopping_lists: { scope: 'lists', cols: { id: uuid, name: text(100) }, ops: ['select', 'insert', 'delete'] },
  categories: { scope: 'list', cols: { id: uuid, list_id: uuid, name: text(100), position: int(0, 1e6) }, update: ['name', 'position'], ops: ['select', 'insert', 'update', 'delete'] },
  products: { scope: 'list', cols: { id: uuid, list_id: uuid, category_id: uuid, description: text(300), image_url: imageUrl }, update: ['category_id', 'description', 'image_url'], ops: ['select', 'insert', 'update', 'delete'] },
  list_items: { scope: 'list', cols: { id: uuid, list_id: uuid, product_id: uuid, quantity: int(1, 9999), status, updated_at: time }, update: ['quantity', 'status', 'updated_at'], conflict: ['list_id', 'product_id'], ops: ['select', 'insert', 'upsert', 'update', 'delete'] },
  list_category_order: { scope: 'list', cols: { list_id: uuid, category_id: uuid, position: int(0, 1e6), updated_at: time }, update: ['position', 'updated_at'], conflict: ['list_id', 'category_id'], noId: true, ops: ['select', 'upsert'] },
  purchase_history: { scope: 'user', cols: { user_id: uuid, list_id: uuid }, extra: ['id', 'product_id', 'product_description', 'category_name', 'quantity', 'purchased_at'], ops: ['select'] },
  loyalty_cards: { scope: 'user', cols: { user_id: uuid, image_data: cardData, updated_at: time }, update: ['image_data', 'updated_at'], conflict: ['user_id'], noId: true, ops: ['select', 'upsert', 'delete'] }
};
const ORDERABLE = ['created_at', 'position', 'description', 'purchased_at'];

function scopeClause(t, user) {
  if (t.scope === 'user') return { sql: 'user_id = ?', args: [user.id] };
  return { sql: `${t.scope === 'lists' ? 'id' : 'list_id'} IN ${ACCESSIBLE}`, args: [user.id, user.id] };
}

async function runOp(env, user, op, touched) {
  const t = Object.hasOwn(TABLES, op?.table) ? TABLES[op.table] : null;
  if (!t || !t.ops.includes(op.op)) throw bad('Operazione non consentita.');
  const allowed = c => Object.hasOwn(t.cols, c);
  const value = (c, v) => { if (!allowed(c)) throw bad(`Colonna non consentita: ${c}`); return t.cols[c](v); };

  const scope = scopeClause(t, user);
  let where = scope.sql;
  const args = [...scope.args];
  for (const [c, v] of op.filters || []) { where += ` AND ${allowed(c) ? c : value(c, v)} = ?`; args.push(value(c, v)); }

  if (op.op === 'select') {
    let sql = `SELECT * FROM ${op.table} WHERE ${where}`;
    if (op.order) {
      if (!ORDERABLE.includes(op.order.col)) throw bad('Ordinamento non consentito.');
      sql += ` ORDER BY ${op.order.col} ${op.order.asc === false ? 'DESC' : 'ASC'}`;
    }
    if (op.limit != null) sql += ` LIMIT ${int(1, 5000)(op.limit)}`;
    return (await env.DB.prepare(sql).bind(...args).all()).results;
  }

  if (op.op === 'update') {
    if (!op.filters?.length) throw bad('Filtro mancante.');
    const cols = Object.keys(op.values || {});
    if (!cols.length || cols.some(c => !t.update.includes(c))) throw bad('Colonne non modificabili.');
    const vals = cols.map(c => value(c, op.values[c]));
    const { results } = await env.DB.prepare(`UPDATE ${op.table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE ${where} RETURNING list_id`).bind(...vals, ...args).all();
    results.forEach(r => touched.add(r.list_id));
    return null;
  }

  if (op.op === 'delete') {
    if (!op.filters?.length) throw bad('Filtro mancante.');
    if (t.scope === 'lists') { where += ' AND owner_id = ?'; args.push(user.id); } // solo il proprietario elimina
    const back = t.scope === 'lists' ? 'id AS list_id' : t.scope === 'user' ? 'user_id' : 'list_id';
    const { results } = await env.DB.prepare(`DELETE FROM ${op.table} WHERE ${where} RETURNING ${back}`).bind(...args).all();
    results.forEach(r => r.list_id && touched.add(r.list_id));
    return null;
  }

  // insert / upsert
  const rows = (Array.isArray(op.rows) ? op.rows : [op.rows]).map(r => {
    const out = {};
    for (const c of Object.keys(r || {})) if (c !== 'owner_id') out[c] = value(c, r[c]);
    if (!t.noId && !out.id) out.id = crypto.randomUUID();
    if (t.scope === 'user') out.user_id = user.id;
    if (t.scope === 'lists') out.owner_id = user.id;
    return out;
  });
  if (!rows.length || rows.length > 1000) throw bad('Numero di righe non valido.');
  if (t.scope === 'list') await requireAccess(env, user, rows.map(r => r.list_id));
  const stmts = rows.map(r => {
    const cols = Object.keys(r);
    let sql = `INSERT INTO ${op.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
    if (op.op === 'upsert') {
      const set = cols.filter(c => t.update.includes(c)).map(c => `${c} = excluded.${c}`);
      sql += ` ON CONFLICT (${t.conflict.join(', ')}) DO ${op.ignoreDuplicates || !set.length ? 'NOTHING' : `UPDATE SET ${set.join(', ')}`}`;
    }
    return env.DB.prepare(sql + ' RETURNING *').bind(...cols.map(c => r[c]));
  });
  const res = await env.DB.batch(stmts);
  rows.forEach(r => r.list_id && touched.add(r.list_id));
  return op.returning ? res.flatMap(r => r.results) : null;
}

/* ---------- funzioni (prima erano funzioni SQL su Supabase) ---------- */
const RPC = {
  async list_shopping_list_members(env, user, { p_list_id }) {
    await requireAccess(env, user, [p_list_id]);
    return (await env.DB.prepare(
      `SELECT u.id AS user_id, u.email, 1 AS is_owner FROM shopping_lists l JOIN users u ON u.id = l.owner_id WHERE l.id = ?1
       UNION ALL SELECT u.id, u.email, 0 FROM shopping_list_members m JOIN users u ON u.id = m.user_id WHERE m.list_id = ?1`)
      .bind(p_list_id).all()).results.map(r => ({ ...r, is_owner: !!r.is_owner }));
  },
  async share_shopping_list(env, user, { p_list_id, p_email }) {
    await requireOwner(env, user, p_list_id, 'Solo il proprietario può invitare utenti.');
    const target = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(normEmail(p_email)).first();
    if (!target) throw bad('Nessun utente registrato trovato con questa email.');
    if (target.id === user.id) throw bad('Non puoi invitare il tuo stesso account.');
    await env.DB.prepare('INSERT INTO shopping_list_members (list_id, user_id, invited_by) VALUES (?,?,?) ON CONFLICT DO NOTHING').bind(p_list_id, target.id, user.id).run();
    return null;
  },
  async remove_shopping_list_member(env, user, { p_list_id, p_member_id }) {
    await requireOwner(env, user, p_list_id, 'Solo il proprietario può rimuovere utenti.');
    await env.DB.prepare('DELETE FROM shopping_list_members WHERE list_id = ? AND user_id = ?').bind(p_list_id, uuid(p_member_id)).run();
    return null;
  },
  // batch() è una transazione: storico e rimozione avvengono insieme o per niente
  async close_shopping_cart(env, user, { p_list_id }, touched) {
    await requireAccess(env, user, [p_list_id]);
    const [, removed] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO purchase_history (id, user_id, list_id, product_id, product_description, category_name, quantity, purchased_at)
         SELECT ${SQL_UUID}, ?, i.list_id, i.product_id, p.description, c.name, i.quantity, ?
         FROM list_items i JOIN products p ON p.id = i.product_id LEFT JOIN categories c ON c.id = p.category_id
         WHERE i.list_id = ? AND i.status = 'purchased'`).bind(user.id, now(), p_list_id),
      env.DB.prepare(`DELETE FROM list_items WHERE list_id = ? AND status = 'purchased' RETURNING id`).bind(p_list_id)
    ]);
    touched.add(p_list_id);
    return removed.results.length;
  },
  async import_shopping_list(env, user, { p_list_id, p_data }, touched) {
    await requireOwner(env, user, p_list_id, 'Solo il proprietario può importare in questa lista.');
    const { categorie, prodotti } = p_data || {};
    if (!Array.isArray(categorie) || !prodotti || typeof prodotti !== 'object' || Array.isArray(prodotti)) throw bad('Formato JSON non valido.');
    const q = (sql, ...a) => env.DB.prepare(sql).bind(...a);
    const stmts = ['list_items', 'products', 'categories'].map(t => q(`DELETE FROM ${t} WHERE list_id = ?`, p_list_id));
    categorie.forEach((raw, i) => {
      const id = crypto.randomUUID();
      stmts.push(q('INSERT INTO categories (id, list_id, name, position) VALUES (?,?,?,?)', id, p_list_id, text(100)(raw), i));
      stmts.push(q('INSERT INTO list_category_order (list_id, category_id, position) VALUES (?,?,?)', p_list_id, id, i));
      const items = Object.hasOwn(prodotti, raw) && Array.isArray(prodotti[raw]) ? prodotti[raw] : [];
      for (const it of items) {
        const descr = String((typeof it === 'string' ? it : it?.descrizione) ?? '').trim();
        if (!descr) continue;
        const img = typeof it?.immagine === 'string' && IMAGE_URL.test(it.immagine) ? it.immagine : null;
        stmts.push(q('INSERT INTO products (id, list_id, category_id, description, image_url) VALUES (?,?,?,?,?)', crypto.randomUUID(), p_list_id, id, text(300)(descr), img));
      }
    });
    if (stmts.length > 5000) throw bad('File troppo grande.');
    await env.DB.batch(stmts);
    touched.add(p_list_id);
    return null;
  }
};

/* ---------- accesso e password ---------- */
const guard = (env, email) => env.GUARD.getByName(email);
const checkPassword = p => {
  if (typeof p !== 'string' || p.length < MIN_PASSWORD || p.length > 200) throw bad(`La password deve avere almeno ${MIN_PASSWORD} caratteri.`, 'password_short');
  return p;
};

async function login(env, body) {
  const email = normEmail(body.email), password = body.password;
  if (!EMAIL.test(email) || email.length > 254 || typeof password !== 'string' || password.length > 200) throw new ApiError(401, 'bad_login', 'Email o password non corretti.');
  const user = await env.DB.prepare('SELECT * FROM users WHERE email = ? AND disabled = 0').bind(email).first();
  const pending = user?.reset_hash && user.reset_expires_at > now() ? user.reset_hash : null;
  const { ok, viaReset, locked } = await guard(env, email).verify(password, user?.password_hash || null, pending);
  if (locked) throw new ApiError(429, 'locked', 'Troppi tentativi. Riprova tra 15 minuti.');
  if (!ok) throw new ApiError(401, 'bad_login', 'Email o password non corretti.');
  if (viaReset) { // da qui la password temporanea prende il posto di quella dimenticata
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET password_hash = reset_hash, must_change = 1, temp_expires_at = reset_expires_at, reset_hash = NULL, reset_expires_at = NULL WHERE id = ? AND reset_hash = ?').bind(user.id, pending),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id)
    ]);
    const fresh = { ...user, must_change: 1 };
    return json({ user: publicUser(fresh) }, 200, { 'set-cookie': await createSession(env, fresh) });
  }
  if (user.must_change && user.temp_expires_at && user.temp_expires_at < now()) throw new ApiError(403, 'temp_expired', 'La password temporanea è scaduta. Usa “Password dimenticata?” per averne un’altra.');
  // Chi ricorda la password di prima non ha più bisogno di quella temporanea
  if (user.reset_hash) await env.DB.prepare('UPDATE users SET reset_hash = NULL, reset_expires_at = NULL WHERE id = ?').bind(user.id).run();
  return json({ user: publicUser(user) }, 200, { 'set-cookie': await createSession(env, user) });
}

/* "Password dimenticata?": la risposta è sempre uguale e arriva prima di cercare l'utente,
   così non rivela quali email sono registrate. */
function forgotPassword(env, ctx, body) {
  if (!env.GMAIL_APP_PASSWORD) throw new ApiError(503, 'mail_off', 'L’invio delle email non è ancora attivo.');
  const email = normEmail(body.email);
  if (EMAIL.test(email) && email.length <= 254) {
    ctx.waitUntil(sendReset(env, email).catch(e => console.error(JSON.stringify({ msg: 'recupero password non inviato', error: String(e?.message || e) }))));
  }
  return json({ ok: true });
}
async function sendReset(env, email) {
  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ? AND disabled = 0 AND password_hash IS NOT NULL').bind(email).first();
  if (!user || !(await env.GUARD.getByName('recupero:' + email).allow(RESETS_PER_HOUR))) return;
  const password = tempPassword();
  const hash = await guard(env, email).hash(password);
  await env.DB.prepare('UPDATE users SET reset_hash = ?, reset_expires_at = ? WHERE id = ?').bind(hash, inDays(RESET_MINUTES / 1440), user.id).run();
  await sendMail(env, {
    to: email,
    subject: 'Password temporanea per la Lista della Spesa',
    text: `Ciao,

ecco la password temporanea per entrare nella Lista della Spesa:

${password}

Vale ${RESET_MINUTES} minuti e si usa una volta sola: appena entri ti verrà chiesto di sceglierne una nuova.
Se ne hai chieste più di una, vale solo l'ultima.

Apri l'app: ${env.APP_URL}

Se non l'hai chiesta tu, ignora questa email: la tua password di prima continua a funzionare.
`
  });
  console.log(JSON.stringify({ msg: 'recupero password inviato' }));
}

async function changePassword(env, user, body) {
  const next = checkPassword(body.password), g = guard(env, user.email);
  // La nuova password non può essere quella attuale (anche se temporanea)
  if (user.must_change) {
    const same = await g.verify(next, user.password_hash);
    if (same.locked) throw new ApiError(429, 'locked', 'Troppi tentativi. Riprova tra 15 minuti.');
    if (same.ok) throw bad('Scegli una password diversa da quella temporanea.', 'password_same');
    await g.reset();
  } else {
    const cur = await g.verify(String(body.current ?? '').slice(0, 200), user.password_hash);
    if (cur.locked) throw new ApiError(429, 'locked', 'Troppi tentativi. Riprova tra 15 minuti.');
    if (!cur.ok) throw bad('La password attuale non è corretta.', 'bad_current');
  }
  const hash = await g.hash(next);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, must_change = 0, temp_expires_at = NULL, reset_hash = NULL, reset_expires_at = NULL WHERE id = ?').bind(hash, user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id)
  ]);
  const fresh = { ...user, must_change: 0 };
  return json({ user: publicUser(fresh) }, 200, { 'set-cookie': await createSession(env, fresh) });
}

/* ---------- gestione utenti (solo amministratore) ---------- */
function tempPassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  // 12 caratteri senza simboli ambigui; si scartano i byte che falserebbero la distribuzione
  let out = '';
  while (out.length < 12) for (const b of randomBytes(24)) if (b < 248 && out.length < 12) out += abc[b % 31];
  return out;
}
async function admin(env, user, action, body) {
  if (!user.is_admin) throw new ApiError(403, 'forbidden', 'Operazione riservata all’amministratore.');
  if (action === 'list') {
    const { results } = await env.DB.prepare('SELECT id, email, is_admin, disabled, must_change, password_hash IS NOT NULL AS has_password FROM users ORDER BY created_at').all();
    return json({ users: results });
  }
  if (action === 'create') {
    const email = normEmail(body.email);
    if (!EMAIL.test(email) || email.length > 254) throw bad('Email non valida.');
    const password = tempPassword(), g = guard(env, email);
    const hash = await g.hash(password);
    try {
      await env.DB.prepare('INSERT INTO users (id, email, password_hash, must_change, temp_expires_at) VALUES (?,?,?,1,?)').bind(crypto.randomUUID(), email, hash, inDays(TEMP_DAYS)).run();
    } catch (e) { if (String(e.message).includes('UNIQUE')) throw bad('Questa email è già registrata.'); throw e; }
    await g.reset();
    return json({ email, password });
  }
  const target = await env.DB.prepare('SELECT id, email FROM users WHERE id = ?').bind(uuid(body.user_id)).first();
  if (!target) throw bad('Utente non trovato.');
  if (target.id === user.id) throw bad('Per il tuo account usa "Cambia password".');
  const drop = env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id);
  if (action === 'reset') { // nuova password temporanea; riattiva anche un utente disattivato
    const password = tempPassword(), g = guard(env, target.email);
    const hash = await g.hash(password);
    await env.DB.batch([env.DB.prepare('UPDATE users SET password_hash = ?, must_change = 1, disabled = 0, temp_expires_at = ?, reset_hash = NULL, reset_expires_at = NULL WHERE id = ?').bind(hash, inDays(TEMP_DAYS), target.id), drop]);
    await g.reset();
    return json({ email: target.email, password });
  }
  if (action === 'disable') {
    await env.DB.batch([env.DB.prepare('UPDATE users SET disabled = 1 WHERE id = ?').bind(target.id), drop]);
    return json({ ok: true });
  }
  throw new ApiError(404, 'not_found', 'Non trovato.');
}

/* ---------- instradamento ---------- */
async function api(request, env, ctx, url) {
  const path = url.pathname, isWs = path === '/api/ws';
  // Le richieste che modificano dati e i WebSocket devono arrivare da questa stessa app
  if ((request.method !== 'GET' || isWs) && request.headers.get('origin') !== url.origin) throw new ApiError(403, 'origin', 'Origine non consentita.');

  let body = {};
  if (request.method === 'POST') {
    if (!(request.headers.get('content-type') || '').startsWith('application/json')) throw bad('Formato non valido.');
    if (!(Number(request.headers.get('content-length')) <= MAX_BODY)) throw new ApiError(413, 'too_large', 'Dati troppo grandi.');
    const raw = await request.text();
    if (raw.length > MAX_BODY) throw new ApiError(413, 'too_large', 'Dati troppo grandi.');
    try { body = JSON.parse(raw); } catch { throw bad('Formato non valido.'); }
    if (!body || typeof body !== 'object') throw bad('Formato non valido.');
  }
  const is = (method, p) => request.method === method && path === p;

  if (is('POST', '/api/login')) return login(env, body);
  if (is('POST', '/api/forgot')) return forgotPassword(env, ctx, body);
  const user = await currentUser(request, env);
  if (is('GET', '/api/me')) {
    if (!user) return json({ user: null });
    // Rinnova la sessione quando ha superato metà della durata
    const headers = {};
    if (!user.must_change && user.expires_at < inDays(SESSION_DAYS / 2)) {
      await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(inDays(SESSION_DAYS), user.tokenHash).run();
      headers['set-cookie'] = cookie(user.token, SESSION_DAYS * 86400);
    }
    return json({ user: publicUser(user) }, 200, headers);
  }
  if (is('POST', '/api/logout')) {
    if (user) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.tokenHash).run();
    return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  }
  if (!user) throw new ApiError(401, 'unauthorized', 'Sessione scaduta: accedi di nuovo.');
  if (is('POST', '/api/password')) return changePassword(env, user, body);
  // Con la password temporanea non si vede né si modifica nulla
  if (user.must_change) throw new ApiError(403, 'must_change', 'Devi prima scegliere una nuova password.');

  if (request.method === 'GET' && path.startsWith('/img/')) {
    const row = IMAGE_URL.test(path) && await env.DB.prepare('SELECT data FROM images WHERE id = ?').bind(path.slice(5)).first();
    if (!row) throw new ApiError(404, 'not_found', 'Non trovato.');
    return new Response(Buffer.from(row.data, 'base64'), { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
  }
  if (is('GET', '/api/ws')) {
    if (request.headers.get('upgrade') !== 'websocket') throw bad('Serve un WebSocket.');
    const list = url.searchParams.get('list') || '';
    await requireAccess(env, user, [list]);
    return env.ROOMS.getByName(list).fetch(request);
  }

  const touched = new Set();
  const notify = () => { for (const id of touched) ctx.waitUntil(env.ROOMS.getByName(id).notify()); };
  if (is('POST', '/api/db')) {
    if (!Array.isArray(body.ops) || !body.ops.length || body.ops.length > 10) throw bad('Richiesta non valida.');
    const results = [];
    // Le letture partono insieme; una scrittura viaggia sempre da sola
    if (body.ops.length > 1 && body.ops.some(o => o?.op !== 'select')) throw bad('Richiesta non valida.');
    await Promise.all(body.ops.map(async (op, i) => {
      try { results[i] = { data: await runOp(env, user, op, touched) }; } catch (e) { results[i] = { error: dbError(e) }; }
    }));
    notify();
    return json({ results });
  }
  if (is('POST', '/api/rpc')) {
    if (!Object.hasOwn(RPC, body.name)) throw bad('Funzione non valida.');
    let result;
    try { result = { data: await RPC[body.name](env, user, body.args || {}, touched) }; } catch (e) { result = { error: dbError(e) }; }
    notify();
    return json(result);
  }
  if (is('POST', '/api/images')) {
    const data = body.data;
    if (typeof data !== 'string' || data.length > 1_500_000 || !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(data)) throw bad('Immagine non valida o troppo grande.');
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO images (id, owner_id, data) VALUES (?,?,?)').bind(id, user.id, data).run();
    return json({ url: `/img/${id}` });
  }
  if (is('POST', '/api/images/delete')) { // solo chi l'ha caricata, e solo se nessun prodotto la usa
    if (!IMAGE_URL.test(body.url)) throw bad('Immagine non valida.');
    await env.DB.prepare('DELETE FROM images WHERE id = ? AND owner_id = ? AND NOT EXISTS (SELECT 1 FROM products WHERE image_url = ?)').bind(body.url.slice(5), user.id, body.url).run();
    return json({ ok: true });
  }
  if (request.method === 'POST' && path.startsWith('/api/admin/')) return admin(env, user, path.slice(11), body);
  throw new ApiError(404, 'not_found', 'Non trovato.');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/img/')) {
      // Il primo indirizzo (…workers.dev) rimanda a quello scelto per l'app
      if (url.hostname.endsWith('.workers.dev')) return Response.redirect(env.APP_URL + '/', 302);
      return env.ASSETS.fetch(request);
    }
    try {
      return await api(request, env, ctx, url);
    } catch (e) {
      if (e instanceof ApiError) return json({ error: { message: e.message, code: e.code } }, e.status);
      console.error(JSON.stringify({ msg: 'errore', path: url.pathname, error: String(e?.stack || e) }));
      return json({ error: { message: 'Errore del server.', code: 'server' } }, 500);
    }
  }
};
