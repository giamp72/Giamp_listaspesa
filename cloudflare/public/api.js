/* Collegamento con il server su Cloudflare.
   Espone un oggetto "sb" con le sole chiamate che l'app usava di supabase-js,
   così le schermate non cambiano. Come prima, le chiamate non lanciano eccezioni:
   restituiscono {data, error}. */
const sb = (() => {
  let listener = null;
  const NET = { message: 'Connessione non disponibile.', code: 'network' };

  async function post(path, body) {
    let res;
    try {
      res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch { return { error: NET }; }
    let out;
    try { out = await res.json(); } catch { return { error: { message: `Errore del server (${res.status}).`, code: 'server' } }; }
    if (!res.ok) {
      const error = out.error || { message: `Errore ${res.status}`, code: 'server' };
      // Sessione scaduta o password temporanea: si torna alla schermata di accesso
      if (error.code === 'unauthorized') setUser(null);
      if (error.code === 'must_change') init();
      return { error };
    }
    return out;
  }

  /* ---- sessione ---- */
  const remember = u => { try { u ? localStorage.setItem('user', JSON.stringify(u)) : localStorage.removeItem('user'); } catch {} };
  function setUser(user, event) {
    remember(user);
    listener?.(event || (user ? 'SIGNED_IN' : 'SIGNED_OUT'), user ? { user } : null);
  }
  async function init() {
    try {
      const res = await fetch('/api/me', { cache: 'no-store' });
      if (!res.ok) throw new Error(res.status);
      setUser((await res.json()).user, 'INITIAL_SESSION');
    } catch {
      // Offline: si apre con l'ultimo utente, i dati li controlla comunque il server
      let user = null;
      try { user = JSON.parse(localStorage.getItem('user')); } catch {}
      listener?.('INITIAL_SESSION', user ? { user } : null);
    }
  }
  const auth = {
    onAuthStateChange(fn) { listener = fn; setTimeout(init); },
    async signInWithPassword({ email, password }) {
      const r = await post('/api/login', { email, password });
      if (r.user) setUser(r.user);
      return r;
    },
    forgotPassword: email => post('/api/forgot', { email }),
    async changePassword(password, current) {
      const r = await post('/api/password', { password, current });
      if (r.user) setUser(r.user);
      return r;
    },
    async signOut() {
      const r = await post('/api/logout', {});
      if (r.error && r.error.code === 'network') return alert(r.error.message);
      setUser(null);
    }
  };

  /* ---- tabelle ---- */
  let reads = null; // le letture chieste nello stesso istante partono in un'unica richiesta
  function send(op) {
    if (op.op !== 'select') return post('/api/db', { ops: [op] }).then(r => r.results ? r.results[0] : r);
    if (!reads) {
      const batch = reads = { ops: [], sent: null };
      batch.sent = Promise.resolve().then(() => { reads = null; return post('/api/db', { ops: batch.ops }); });
    }
    const batch = reads, i = batch.ops.push(op) - 1;
    return batch.sent.then(r => r.results ? r.results[i] : r);
  }
  class Query {
    constructor(table) { this.op = { table, op: 'select', filters: [] }; }
    select() { if (this.op.op !== 'select') this.op.returning = true; return this; }
    insert(rows) { Object.assign(this.op, { op: 'insert', rows }); return this; }
    upsert(rows, o = {}) { Object.assign(this.op, { op: 'upsert', rows, ignoreDuplicates: !!o.ignoreDuplicates }); return this; }
    update(values) { Object.assign(this.op, { op: 'update', values }); return this; }
    delete() { this.op.op = 'delete'; return this; }
    eq(col, val) { this.op.filters.push([col, val]); return this; }
    order(col, o = {}) { this.op.order = { col, asc: o.ascending !== false }; return this; }
    limit(n) { this.op.limit = n; return this; }
    single() { this.one = true; return this; }
    maybeSingle() { this.one = true; return this; }
    then(ok, ko) {
      return send(this.op).then(r => r.error ? { data: null, error: r.error } : { data: this.one ? (r.data?.[0] ?? null) : r.data, error: null }).then(ok, ko);
    }
  }

  /* ---- aggiornamenti in tempo reale ---- */
  function watch(listId, onChange) {
    let ws = null, closed = false, tries = 0, timer = null, ping = null, wasOpen = false;
    const open = () => {
      clearTimeout(timer);
      if (closed || (ws && ws.readyState < 2)) return;
      ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/ws?list=${encodeURIComponent(listId)}`);
      const me = ws;
      me.onopen = () => { tries = 0; if (wasOpen) onChange(); wasOpen = true; clearInterval(ping); ping = setInterval(() => { if (me.readyState === 1) me.send('ping'); }, 45000); };
      me.onmessage = e => { if (e.data === 'changed') onChange(); };
      me.onclose = () => { if (me !== ws) return; clearInterval(ping); if (!closed) timer = setTimeout(open, Math.min(60000, 1000 * 2 ** tries++)); };
    };
    // Al ritorno sull'app il telefono può aver chiuso il collegamento: ricollega e rilegge
    const wake = () => { if (document.visibilityState === 'visible' && navigator.onLine) { tries = 0; onChange(); open(); } };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    open();
    return { close() { closed = true; clearTimeout(timer); clearInterval(ping); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); ws?.close(); } };
  }

  return {
    auth, watch,
    from: table => new Query(table),
    rpc: (name, args) => post('/api/rpc', { name, args }).then(r => ({ data: r.data ?? null, error: r.error || null })),
    images: {
      upload: data => post('/api/images', { data }),
      remove: url => post('/api/images/delete', { url })
    },
    admin: (action, body = {}) => post(`/api/admin/${action}`, body)
  };
})();
