// Nutriclic : rappels Web Push (Cloudflare Worker)
// Variables (wrangler.toml) : ALLOWED_ORIGIN, VAPID_PUBLIC, VAPID_SUB
// Secret : VAPID_JWK (clé privée VAPID au format JWK, générée par generate-vapid.mjs)
// Liaison KV : SUBS
// Le serveur ne stocke que l'identifiant aléatoire de l'appareil, l'abonnement push
// et les réglages de rappel (fuseau, heures). Aucun nom, aucun poids, aucun repas.

const enc = new TextEncoder();
const wrap = m => ((m % 1440) + 1440) % 1440;
const hm = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const fmtHM = m => { m = wrap(m); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
const fmtHours = h => `${Math.floor(h)} h${h % 1 ? ' ' + String(Math.round((h % 1) * 60)).padStart(2, '0') : ''}`;
const liters = ml => (ml / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 2 }) + ' L';

// ---------- base64url ----------
export function b64uToBytes(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
export function bytesToB64u(u8) {
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// ---------- Chiffrement du message (RFC 8291, aes128gcm) ----------
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

export async function encryptPayload(sub, text) {
  const uaPublic = b64uToBytes(sub.keys.p256dh);
  const authSecret = b64uToBytes(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2]))));
  // En-tête : sel (16) | taille d'enregistrement 4096 (4) | longueur de clé (1) | clé publique éphémère | texte chiffré
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublic.length]), asPublic, ct);
}

// ---------- Authentification VAPID (RFC 8292, ES256) ----------
export async function vapidAuth(endpoint, env) {
  const head = bytesToB64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = bytesToB64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUB
  })));
  const data = `${head}.${body}`;
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(data)));
  return `${data}.${bytesToB64u(sig)}`;
}

export async function sendPush(sub, msg, env) {
  const body = await encryptPayload(sub, JSON.stringify(msg));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      TTL: '86400',
      Urgency: 'normal',
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      Authorization: `vapid t=${await vapidAuth(sub.endpoint, env)}, k=${env.VAPID_PUBLIC}`
    },
    body
  });
  return res.status;
}

// ---------- Heure locale de l'utilisateur ----------
export function localParts(tz, date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date).map(x => [x.type, x.value])
  );
  const h = +p.hour % 24, m = +p.minute;
  return { date: `${p.year}-${p.month}-${p.day}`, h, m, min: h * 60 + m };
}

// ---------- Messages dus à l'instant donné (cron toutes les 5 minutes) ----------
// Une fenêtre de 5 minutes après chaque créneau : le cron tourne toutes les 5 minutes.
export function dueMessages(settings, state, now) {
  const out = [];
  const { date, h, m, min } = localParts(settings.tz || 'Europe/Paris', now);

  const w = settings.water || {};
  if (w.on && w.every && h >= w.from && h < w.to) {
    const mins = (h - w.from) * 60 + m;
    if (mins % w.every < 5) {
      const water = state && state.date === date ? state.water || 0 : 0;
      if (!(w.goal && water >= w.goal)) {
        const left = Math.max(0, (w.goal || 0) - water);
        out.push({
          key: `w:${date}:${Math.floor(mins / w.every)}`,
          t: 'Pense à boire',
          b: left ? `Il te reste ${liters(left)} à boire aujourd’hui.` : 'Pense à boire un verre d’eau.'
        });
      }
    }
  }

  const s = settings.sleep || {};
  if (s.on) {
    const hours = s.hours || 8;
    const wake = hm(s.wake || '07:00');
    const bed = wrap(wake - Math.round(hours * 60) - 15);
    const lead = wrap(bed - (s.lead || 30));
    if (wrap(min - lead) < 5) {
      out.push({ key: `sl:${date}`, t: 'Prépare-toi à dormir', b: `Coucher conseillé à ${fmtHM(bed)} pour dormir ${fmtHours(hours)}.` });
    }
    if (wrap(min - wake) < 5) {
      out.push({ key: `sw:${date}`, t: 'Bonjour : c’est l’heure de te lever', b: 'Pense à noter ta durée de sommeil dans l’app.' });
    }
  }
  return out;
}

async function runDue(env, now) {
  let cursor;
  do {
    const page = await env.SUBS.list({ prefix: 'sub:', cursor });
    for (const k of page.keys) {
      const rec = JSON.parse((await env.SUBS.get(k.name)) || 'null');
      if (!rec || !rec.subscription) continue;
      const id = k.name.slice(4);
      for (const msg of dueMessages(rec.settings || {}, rec.state, now)) {
        const seen = `sent:${id}:${msg.key}`;
        if (await env.SUBS.get(seen)) continue;          // déjà envoyé pour ce créneau
        try {
          const status = await sendPush(rec.subscription, { t: msg.t, b: msg.b }, env);
          await env.SUBS.put(seen, '1', { expirationTtl: 172800 });
          if (status === 404 || status === 410) { await env.SUBS.delete(k.name); break; } // abonnement expiré
        } catch (e) { /* on réessaiera au prochain passage */ }
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

// ---------- Adresse de récupération et codes de réinitialisation ----------
// Le Worker ne garde que l’adresse (en clair, pour pouvoir écrire) et un condensé du jeton du téléphone.
// Le mot de passe, lui, n’est jamais envoyé : il reste sur le téléphone.
const HttpErr = (status, message) => Object.assign(new Error(message), { status });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normUser = u => String(u || '').trim().toLowerCase();
async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function codeHash(env, user, code) { return sha256hex((env.RESET_SALT || '') + '|' + user + '|' + code); }
async function sendMail(env, to, subject, text) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text })
  });
  if (!r.ok) throw HttpErr(502, 'envoi du courriel impossible');
}
async function accountRoute(path, body, env) {
  const user = normUser(body.username);
  if (!user || user.length > 40) throw HttpErr(400, 'identifiant');
  const hash = await sha256hex(user);
  const key = 'acct:' + hash, rkey = 'reset:' + hash;
  const read = async k => JSON.parse((await env.SUBS.get(k)) || 'null');

  if (path === '/account/email') {
    const email = String(body.email || '').trim().toLowerCase();
    const token = String(body.token || '');
    if (!EMAIL_RE.test(email) || email.length > 120) throw HttpErr(400, 'adresse email invalide');
    if (token.length < 20 || token.length > 100) throw HttpErr(400, 'jeton invalide');
    const tokenHash = await sha256hex(token);
    const rec = await read(key);
    if (rec && rec.tokenHash !== tokenHash) throw HttpErr(403, 'ce compte est rattaché à un autre téléphone');
    await env.SUBS.put(key, JSON.stringify({ email, tokenHash, updated: Date.now() }));
    return { ok: true };
  }
  if (path === '/account/delete') {
    const rec = await read(key);
    if (rec && rec.tokenHash !== await sha256hex(String(body.token || ''))) throw HttpErr(403, 'jeton incorrect');
    await env.SUBS.delete(key);
    await env.SUBS.delete(rkey);
    return { ok: true };
  }
  if (path === '/reset/start') {
    const rec = await read(key);
    if (!rec) return { ok: true }; // même réponse : on ne révèle pas quels comptes existent
    const prev = await read(rkey);
    if (prev && Date.now() - prev.sent < 60000) return { ok: true }; // une demande par minute
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    await env.SUBS.put(rkey, JSON.stringify({ hash: await codeHash(env, hash, code), tries: 0, exp: Date.now() + 15 * 60000, sent: Date.now() }), { expirationTtl: 1200 });
    await sendMail(env, rec.email, 'Nutriclic : code de réinitialisation',
      `Ton code de réinitialisation est : ${code}\n\nIl est valable 15 minutes. Si tu n’as rien demandé, ignore ce message.`);
    return { ok: true };
  }
  if (path === '/reset/verify') {
    const rec = await read(rkey);
    const code = String(body.code || '').replace(/\D/g, '');
    if (!rec || rec.exp < Date.now()) throw HttpErr(400, 'code expiré : demande un nouveau code');
    if (rec.tries >= 5) throw HttpErr(429, 'trop d’essais : demande un nouveau code');
    if ((await codeHash(env, hash, code)) !== rec.hash) {
      rec.tries += 1;
      await env.SUBS.put(rkey, JSON.stringify(rec), { expirationTtl: 1200 });
      throw HttpErr(400, 'code incorrect');
    }
    await env.SUBS.delete(rkey); // code à usage unique
    return { ok: true };
  }
  throw HttpErr(404, 'introuvable');
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = origin === env.ALLOWED_ORIGIN;
    const cors = {
      'Access-Control-Allow-Origin': allowed ? origin : env.ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type',
      Vary: 'Origin'
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, 'content-type': 'application/json' }
    });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'méthode' }, 405);
    if (!allowed) return json({ error: 'origine non autorisée' }, 403);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'json' }, 400); }
    const route = new URL(request.url).pathname;
    if (route.startsWith('/account/') || route.startsWith('/reset/')) {
      try { return json(await accountRoute(route, body, env)); }
      catch (e) { return json({ error: e.status ? e.message : 'erreur interne' }, e.status || 500); }
    }
    const id = String(body.id || '');
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return json({ error: 'identifiant' }, 400);

    const path = new URL(request.url).pathname;
    if (path === '/sync') {
      const sub = body.subscription;
      if (!sub || !String(sub.endpoint || '').startsWith('https://') || !sub.keys) return json({ error: 'abonnement' }, 400);
      await env.SUBS.put('sub:' + id, JSON.stringify({
        subscription: sub, settings: body.settings || {}, state: body.state || null, updated: Date.now()
      }));
      return json({ ok: true });
    }
    if (path === '/unsubscribe') {
      await env.SUBS.delete('sub:' + id);
      return json({ ok: true });
    }
    return json({ error: 'introuvable' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDue(env, new Date(event.scheduledTime || Date.now())));
  }
};
