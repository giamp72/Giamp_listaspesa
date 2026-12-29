import { connect } from 'cloudflare:sockets';

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const wrap = s => s.replace(/(.{76})(?=.)/g, '$1\r\n');

/* Invia un messaggio di testo con l'account Gmail dell'app (SMTP su TLS, porta 465).
   Lancia un errore se Gmail non lo accetta. SMTP_TEST serve solo alle prove locali. */
export async function sendMail(env, { to, subject, text }) {
  const from = env.GMAIL_USER, pass = String(env.GMAIL_APP_PASSWORD).replace(/\s/g, '');
  if (/[\s<>]/.test(to)) throw new Error('indirizzo non valido');
  const socket = env.SMTP_TEST
    ? connect(env.SMTP_TEST)
    : connect({ hostname: 'smtp.gmail.com', port: 465 }, { secureTransport: 'on', allowHalfOpen: false });
  const reader = socket.readable.getReader(), writer = socket.writable.getWriter();
  const dec = new TextDecoder(), enc = new TextEncoder();
  let buf = '';
  // Una risposta può occupare più righe: l'ultima ha uno spazio dopo il codice
  async function expect(code, step) {
    for (;;) {
      const m = /^(?:\d{3}-.*\r\n)*(\d{3})(?: .*)?\r\n/.exec(buf);
      if (m) {
        buf = buf.slice(m[0].length);
        if (m[1] !== String(code)) throw new Error(`SMTP ${step}: ${m[0].trim().slice(0, 300)}`);
        return;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`SMTP ${step}: collegamento chiuso`);
      buf += dec.decode(value, { stream: true });
    }
  }
  const say = async (line, code, step) => { await writer.write(enc.encode(line + '\r\n')); await expect(code, step); };
  async function run() {
    await expect(220, 'saluto');
    await say('EHLO lista-spesa', 250, 'EHLO');
    await say('AUTH PLAIN ' + b64(`\0${from}\0${pass}`), 235, 'accesso');
    await say(`MAIL FROM:<${from}>`, 250, 'mittente');
    await say(`RCPT TO:<${to}>`, 250, 'destinatario');
    await say('DATA', 354, 'DATA');
    await say([
      `From: =?utf-8?B?${b64('Lista della Spesa')}?= <${from}>`,
      `To: <${to}>`,
      `Subject: =?utf-8?B?${b64(subject)}?=`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`,
      'Auto-Submitted: auto-generated',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrap(b64(text)),
      '.'
    ].join('\r\n'), 250, 'invio');
    await writer.write(enc.encode('QUIT\r\n')).catch(() => {});
  }
  let timer;
  try {
    await Promise.race([run(), new Promise((_, ko) => { timer = setTimeout(() => ko(new Error('SMTP: tempo scaduto')), 20000); })]);
  } finally {
    clearTimeout(timer);
    await socket.close().catch(() => {});
  }
}
