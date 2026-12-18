// À exécuter une seule fois sur ton ordinateur : node worker/generate-vapid.mjs
// Il affiche :
//  - la clé PUBLIQUE : à mettre dans index.html (VAPID_PUBLIC) et dans wrangler.toml
//  - la clé PRIVÉE au format JWK : à enregistrer comme secret du Worker
//    npx wrangler secret put VAPID_JWK   (puis coller la ligne JSON affichée)
// Ne partage jamais la clé privée et ne la mets jamais dans le dépôt GitHub.

const { subtle } = globalThis.crypto;

function b64u(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return Buffer.from(s, 'binary').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const priv = await subtle.exportKey('jwk', pair.privateKey);
const pub = await subtle.exportKey('raw', pair.publicKey);

console.log('VAPID_PUBLIC (index.html et wrangler.toml) :');
console.log(b64u(pub));
console.log('');
console.log('VAPID_JWK (secret du Worker, une seule ligne) :');
console.log(JSON.stringify(priv));
