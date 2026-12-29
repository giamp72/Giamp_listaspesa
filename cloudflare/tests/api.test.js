// Prove dell'API contro un server locale con un database vuoto e usa e getta.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { randomBytes, scryptSync, randomUUID } from 'node:crypto';

const PORT = 8799, BASE = `http://localhost:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'spesa-'));
const WR = join('node_modules', '.bin', 'wrangler');
const hash = p => { const s = randomBytes(16); return ['scrypt', 16384, 8, 5, s.toString('base64'), scryptSync(p, s, 32, { N: 16384, r: 8, p: 5 }).toString('base64')].join('$'); };
const A = randomUUID(), B = randomUUID(), C = randomUUID();
let server;

// Finto server di posta: conserva i messaggi ricevuti
const mails = [], SMTP_PORT = 8798;
const smtp = createServer(sock => {
  let buf = '', data = false, auth;
  sock.write('220 prova\r\n'); sock.on('error', () => {});
  sock.on('data', d => {
    buf += d;
    for (;;) {
      const end = buf.indexOf(data ? '\r\n.\r\n' : '\r\n'); if (end < 0) return;
      const line = buf.slice(0, end); buf = buf.slice(end + (data ? 5 : 2));
      if (data) { mails.push({ auth, raw: line, text: Buffer.from(line.split('\r\n\r\n')[1], 'base64').toString() }); data = false; sock.write('250 ok\r\n'); }
      else if (line.startsWith('EHLO')) sock.write('250-prova\r\n250-SIZE 1\r\n250 AUTH PLAIN\r\n');
      else if (line.startsWith('AUTH')) { auth = Buffer.from(line.slice(11), 'base64').toString().split('\0'); sock.write('235 ok\r\n'); }
      else if (line === 'DATA') { data = true; sock.write('354 vai\r\n'); }
      else if (line === 'QUIT') sock.end('221 ciao\r\n');
      else sock.write('250 ok\r\n');
    }
  });
});
const until = async f => { for (let i = 0; i < 100; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)); } throw new Error('attesa scaduta'); };
const tempIn = m => m.text.split('\n')[4];

class Client {
  async req(path, body, headers = {}) {
    const res = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json', origin: BASE }), cookie: this.cookie || '', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie'); if (set) this.cookie = set.split(';')[0];
    return { status: res.status, headers: res.headers, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer() };
  }
  login(email, password) { return this.req('/api/login', { email, password }); }
  async op(op) { return (await this.req('/api/db', { ops: [op] })).body.results?.[0]; }
  sel(table, filters = []) { return this.op({ table, op: 'select', filters }).then(r => r.data); }
  async rpc(name, args) { return (await this.req('/api/rpc', { name, args })).body; }
}
const a = new Client(), b = new Client(), c = new Client();
let list, cat, prod;

before(async () => {
  smtp.listen(SMTP_PORT);
  const sql = join(dir, 'seed.sql');
  const row = (id, email, p, must, admin) => `INSERT INTO users (id,email,password_hash,must_change,is_admin) VALUES ('${id}','${email}','${hash(p)}',${must},${admin});`;
  writeFileSync(sql, [row(A, 'a@x.it', 'passwordA', 0, 1), row(B, 'b@x.it', 'temporanea', 1, 0), row(C, 'c@x.it', 'passwordC', 0, 0)].join('\n'));
  const env = { ...process.env, CI: '1' };
  execFileSync(WR, ['d1', 'migrations', 'apply', 'lista-spesa', '--local', '--persist-to', dir], { env });
  execFileSync(WR, ['d1', 'execute', 'lista-spesa', '--local', '--persist-to', dir, '--file', sql], { env });
  server = spawn(WR, ['dev', '--port', PORT, '--persist-to', dir, '--var', 'GMAIL_APP_PASSWORD:abcd efgh ijkl mnop', '--var', `SMTP_TEST:localhost:${SMTP_PORT}`], { env, stdio: 'pipe', detached: true });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/api/me')).ok) return; } catch {} await new Promise(r => setTimeout(r, 300)); }
  throw new Error('server non partito');
}, { timeout: 90000 });
after(() => { smtp.close(); try { process.kill(-server.pid); } catch {} rmSync(dir, { recursive: true, force: true }); });

test('senza accesso non si legge nulla', async () => {
  const r = await new Client().req('/api/db', { ops: [{ table: 'products', op: 'select' }] });
  assert.equal(r.status, 401);
  assert.equal((await new Client().req('/img/' + randomUUID())).status, 401);
});
test('richieste da altri siti rifiutate', async () => {
  assert.equal((await a.req('/api/login', { email: 'a@x.it', password: 'passwordA' }, { origin: 'https://altro.it' })).status, 403);
});
test('login giusto e sbagliato', async () => {
  assert.equal((await a.login('a@x.it', 'sbagliata')).status, 401);
  const r = await a.login(' A@X.it ', 'passwordA');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Lax/);
  assert.equal(JSON.stringify(r.body).includes('scrypt'), false);
  assert.equal((await c.login('c@x.it', 'passwordC')).status, 200);
});
test('password temporanea: nessun dato finché non cambia', async () => {
  const r = await b.login('b@x.it', 'temporanea');
  assert.equal(r.body.user.must_change, true);
  assert.equal((await b.req('/api/db', { ops: [{ table: 'shopping_lists', op: 'select' }] })).body.error.code, 'must_change');
  assert.equal((await b.req('/api/rpc', { name: 'list_shopping_list_members', args: {} })).body.error.code, 'must_change');
  assert.equal((await b.req('/api/password', { password: 'temporanea' })).body.error.code, 'password_same');
  assert.equal((await b.req('/api/password', { password: 'corta' })).body.error.code, 'password_short');
  const old = b.cookie;
  assert.equal((await b.req('/api/password', { password: 'nuovaPassB' })).body.user.must_change, false);
  const stale = new Client(); stale.cookie = old;
  assert.equal((await stale.req('/api/me')).body.user, null);
  assert.equal((await new Client().login('b@x.it', 'temporanea')).status, 401);
  assert.equal((await new Client().login('b@x.it', 'nuovaPassB')).status, 200);
});
test('liste, reparti, prodotti e articoli', async () => {
  list = (await a.op({ table: 'shopping_lists', op: 'insert', rows: { name: 'Casa', owner_id: C }, returning: true })).data[0];
  assert.equal(list.owner_id, A);
  cat = (await a.op({ table: 'categories', op: 'insert', rows: { name: 'Frutta', position: 0, list_id: list.id }, returning: true })).data[0];
  prod = (await a.op({ table: 'products', op: 'insert', rows: { description: "Mele d'oro", category_id: cat.id, image_url: null, list_id: list.id }, returning: true })).data[0];
  const row = { list_id: list.id, product_id: prod.id, quantity: 2, status: 'to_buy' };
  assert.ok(!(await a.op({ table: 'list_items', op: 'upsert', rows: row })).error);
  assert.ok(!(await a.op({ table: 'list_items', op: 'upsert', rows: { ...row, quantity: 9 }, ignoreDuplicates: true })).error);
  assert.equal((await a.sel('list_items'))[0].quantity, 2);
  await a.op({ table: 'list_items', op: 'upsert', rows: { ...row, quantity: 5 } });
  assert.equal((await a.sel('list_items'))[0].quantity, 5);
  assert.equal((await a.op({ table: 'categories', op: 'delete', filters: [['id', cat.id]] })).error.code, '23503');
  assert.equal((await a.op({ table: 'categories', op: 'insert', rows: { name: 'Frutta', list_id: list.id } })).error.code, '23505');
});
test('un estraneo non vede e non tocca la lista', async () => {
  for (const t of ['shopping_lists', 'categories', 'products', 'list_items', 'list_category_order']) assert.deepEqual(await c.sel(t), [], t);
  await c.op({ table: 'products', op: 'update', values: { description: 'x' }, filters: [['id', prod.id]] });
  await c.op({ table: 'products', op: 'delete', filters: [['id', prod.id]] });
  await c.op({ table: 'shopping_lists', op: 'delete', filters: [['id', list.id]] });
  assert.equal((await a.sel('products'))[0].description, "Mele d'oro");
  assert.equal((await c.op({ table: 'categories', op: 'insert', rows: { name: 'x', list_id: list.id } })).error.code, 'forbidden');
  for (const [n, args] of [['close_shopping_cart', { p_list_id: list.id }], ['list_shopping_list_members', { p_list_id: list.id }], ['share_shopping_list', { p_list_id: list.id, p_email: 'c@x.it' }], ['import_shopping_list', { p_list_id: list.id, p_data: { categorie: [], prodotti: {} } }]])
    assert.equal((await c.rpc(n, args)).error?.code, 'forbidden', n);
  assert.equal((await c.req('/api/ws?list=' + list.id, undefined, { origin: BASE })).status, 400);
});
test('tabelle, colonne e operazioni fuori elenco rifiutate', async () => {
  for (const op of [
    { table: 'users', op: 'select' }, { table: 'sessions', op: 'select' }, { table: 'constructor', op: 'select' },
    { table: 'products', op: 'select', filters: [['1=1 OR id', prod.id]] },
    { table: 'products', op: 'select', order: { col: 'id; DROP TABLE users' } },
    { table: 'products', op: 'update', values: { list_id: list.id }, filters: [['id', prod.id]] },
    { table: 'products', op: 'update', values: { image_url: 'https://evil.it/x.jpg' }, filters: [['id', prod.id]] },
    { table: 'products', op: 'delete', filters: [] }
  ]) assert.ok((await a.op(op)).error, JSON.stringify(op));
});
test('un prodotto non può finire in una lista diversa dal suo reparto', async () => {
  const mine = (await c.op({ table: 'shopping_lists', op: 'insert', rows: { name: 'C' }, returning: true })).data[0];
  assert.equal((await c.op({ table: 'products', op: 'insert', rows: { description: 'x', category_id: cat.id, list_id: mine.id } })).error.code, '23503');
  assert.equal((await c.op({ table: 'list_items', op: 'insert', rows: { product_id: prod.id, list_id: mine.id } })).error.code, '23503');
});
test('condivisione: il membro lavora sulla lista ma non la elimina', async () => {
  assert.equal((await a.rpc('share_shopping_list', { p_list_id: list.id, p_email: 'B@x.it' })).error, undefined);
  assert.equal((await b.sel('products')).length, 1);
  assert.equal((await a.rpc('list_shopping_list_members', { p_list_id: list.id })).data.length, 2);
  await b.op({ table: 'shopping_lists', op: 'delete', filters: [['id', list.id]] });
  assert.equal((await a.sel('shopping_lists')).length, 1);
  assert.equal((await b.rpc('share_shopping_list', { p_list_id: list.id, p_email: 'c@x.it' })).error.code, 'forbidden');
});
test('tempo reale: chi è collegato riceve l’avviso', async () => {
  const ws = new WebSocket(`ws://localhost:${PORT}/api/ws?list=${list.id}`, { headers: { cookie: b.cookie, origin: BASE } });
  await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; });
  const got = new Promise((ok, ko) => { ws.onmessage = e => ok(e.data); setTimeout(() => ko(new Error('nessun avviso')), 5000); });
  await a.op({ table: 'list_items', op: 'update', values: { status: 'purchased' }, filters: [['list_id', list.id], ['product_id', prod.id]] });
  assert.equal(await got, 'changed');
  ws.close();
});
test('chiusura carrello: storico personale e articoli rimossi, una volta sola', async () => {
  assert.equal((await b.rpc('close_shopping_cart', { p_list_id: list.id })).data, 1);
  assert.equal((await b.rpc('close_shopping_cart', { p_list_id: list.id })).data, 0);
  const h = await b.sel('purchase_history');
  assert.equal(h.length, 1);
  assert.deepEqual([h[0].product_description, h[0].category_name, h[0].quantity], ["Mele d'oro", 'Frutta', 5]);
  assert.match(h[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal((await a.sel('purchase_history')).length, 0);
  assert.equal((await a.sel('list_items')).length, 0);
});
test('foto: caricamento, lettura, eliminazione solo se inutilizzata', async () => {
  const data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(200000)]).toString('base64');
  const { url } = (await a.req('/api/images', { data })).body;
  const img = await b.req(url);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(img.body).toString('base64'), data);
  await a.op({ table: 'products', op: 'update', values: { image_url: url }, filters: [['id', prod.id]] });
  await a.req('/api/images/delete', { url });
  assert.equal((await a.req(url)).status, 200);
  await a.op({ table: 'products', op: 'update', values: { image_url: null }, filters: [['id', prod.id]] });
  await a.req('/api/images/delete', { url });
  assert.equal((await a.req(url)).status, 404);
  assert.equal((await a.req('/api/images', { data: Buffer.from('<svg>').toString('base64') })).status, 400);
});
test('import: tutto o niente', async () => {
  const bad = await a.rpc('import_shopping_list', { p_list_id: list.id, p_data: { categorie: ['X', 'X'], prodotti: {} } });
  assert.equal(bad.error.code, '23505');
  assert.equal((await a.sel('products')).length, 1);
  const prodotti = Object.fromEntries(['X', 'Y'].map(k => [k, Array.from({ length: 150 }, (_, i) => ({ descrizione: `${k}${i}`, immagine: 'https://evil.it/a.jpg' }))]));
  assert.equal((await a.rpc('import_shopping_list', { p_list_id: list.id, p_data: { categorie: ['X', 'Y'], prodotti } })).error, undefined);
  const p = await a.sel('products');
  assert.equal(p.length, 300);
  assert.ok(p.every(x => x.image_url === null));
});
test('scheda fedeltà personale', async () => {
  const image_data = 'data:image/jpeg;base64,' + 'A'.repeat(170000);
  assert.ok(!(await a.op({ table: 'loyalty_cards', op: 'upsert', rows: { user_id: B, image_data } })).error);
  assert.equal((await a.sel('loyalty_cards'))[0].user_id, A);
  assert.equal((await b.sel('loyalty_cards')).length, 0);
});
test('amministrazione solo per l’amministratore', async () => {
  assert.equal((await b.req('/api/admin/list', {})).status, 403);
  const n = (await a.req('/api/admin/create', { email: 'nuovo@x.it' })).body;
  const d = new Client();
  assert.equal((await d.login('nuovo@x.it', n.password)).body.user.must_change, true);
  const id = (await a.req('/api/admin/list', {})).body.users.find(u => u.email === 'nuovo@x.it').id;
  await a.req('/api/admin/disable', { user_id: id });
  assert.equal((await d.req('/api/me')).body.user, null);
  assert.equal((await d.login('nuovo@x.it', n.password)).status, 401);
  const again = (await a.req('/api/admin/reset', { user_id: id })).body;
  assert.equal((await d.login('nuovo@x.it', again.password)).status, 200);
});
test('cambio password volontario', async () => {
  assert.equal((await c.req('/api/password', { password: 'altraPassC', current: 'no' })).body.error.code, 'bad_current');
  assert.equal((await c.req('/api/password', { password: 'altraPassC', current: 'passwordC' })).status, 200);
  assert.ok((await c.req('/api/me')).body.user);
});
test('password dimenticata: temporanea via email, la vecchia vale finché non si usa la nuova', async () => {
  const ask = email => new Client().req('/api/forgot', { email });
  const known = await ask(' C@x.it ');
  await until(() => mails.length === 1);
  const unknown = await ask('nessuno@x.it');
  assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
  assert.equal((await ask('nuovo@x.it\r\nRCPT TO:<z@z.it>')).status, 200);
  assert.deepEqual(mails[0].auth, ['', 'giamp72@gmail.com', 'abcdefghijklmnop']);
  assert.match(mails[0].raw, /^To: <c@x\.it>\r$/m);
  assert.ok(mails[0].text.includes(`Apri l'app: ${BASE}\n`));
  const temp = tempIn(mails[0]);
  assert.match(temp, /^[a-z2-9]{12}$/);
  // la vecchia password funziona ancora e annulla la temporanea
  assert.equal((await new Client().login('c@x.it', 'altraPassC')).body.user.must_change, false);
  assert.equal((await new Client().login('c@x.it', temp)).status, 401);
  // una nuova richiesta: la temporanea entra, chiude le altre sessioni e va cambiata
  await ask('c@x.it'); await until(() => mails.length === 2);
  const d = new Client(), r = await d.login('c@x.it', tempIn(mails[1]));
  assert.equal(r.body.user.must_change, true);
  assert.equal((await d.req('/api/db', { ops: [{ table: 'shopping_lists', op: 'select' }] })).body.error.code, 'must_change');
  assert.equal((await c.req('/api/me')).body.user, null);
  assert.equal((await new Client().login('c@x.it', 'altraPassC')).status, 401);
  assert.equal((await d.req('/api/password', { password: 'altraPassC' })).body.user.must_change, false);
  assert.equal((await new Client().login('c@x.it', tempIn(mails[1]))).status, 401);
  assert.equal((await new Client().login('c@x.it', 'altraPassC')).status, 200); // azzera i tentativi falliti
  // al massimo 3 email l'ora
  await ask('c@x.it'); await until(() => mails.length === 3);
  await ask('c@x.it'); await new Promise(r => setTimeout(r, 1000));
  assert.equal(mails.length, 3);
});
test('password temporanea via email scaduta', async () => {
  await new Client().req('/api/forgot', { email: 'b@x.it' }); await until(() => mails.length === 4);
  execFileSync(WR, ['d1', 'execute', 'lista-spesa', '--local', '--persist-to', dir, '--command', "UPDATE users SET reset_expires_at = '2020-01-01T00:00:00.000Z' WHERE email = 'b@x.it'"], { env: { ...process.env, CI: '1' } });
  assert.equal((await new Client().login('b@x.it', tempIn(mails[3]))).status, 401);
  assert.equal((await new Client().login('b@x.it', 'nuovaPassB')).status, 200);
});
test('eliminare la lista elimina tutto ciò che contiene', async () => {
  assert.ok(!(await a.op({ table: 'shopping_lists', op: 'delete', filters: [['id', list.id]] })).error);
  assert.equal((await a.sel('products')).length, 0);
});
test('blocco dopo 10 tentativi falliti', async () => {
  const x = new Client();
  for (let i = 0; i < 10; i++) assert.equal((await x.login('c@x.it', 'no' + i)).status, 401);
  assert.equal((await x.login('c@x.it', 'altraPassC')).status, 429);
  assert.equal((await x.login('c@x.it', tempIn(mails[2]))).status, 200); // la temporanea via email sblocca
});
