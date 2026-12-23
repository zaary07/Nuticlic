// Reconnaissance des plats, dans un fil séparé pour ne pas bloquer l'écran. La photo ne quitte pas l'appareil.
// Chaque zone de la photo est comparée à la description de chaque plat du catalogue (plats.json).
import * as ort from './ort.wasm.bundle.min.mjs';

const TAILLE_MODELE = 45340100; // octets de modele.onnx, pour l'avancement
const NETTETE = 60;             // échelle des similarités
const SEUIL = 0.06;             // part minimale de la photo pour retenir un plat de plus
const PROCHES = 0.74;           // au-delà, deux plats se ressemblent trop pour être comptés ensemble
const MAX_PLATS = 4;
const RESSEMBLANCE_MIN = 0.28;  // en dessous, rien sur la photo ne ressemble à un plat
const POIDS_ENTIERE = 1.5;      // la photo entière compte un peu plus qu'une zone

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = { wasm: new URL('./ort-wasm-simd-threaded.wasm', import.meta.url).href };

let pret = null;

async function lire(nom) {
  const res = await fetch(new URL(nom, import.meta.url));
  if (!res.ok) throw new Error(nom + ' : ' + res.status);
  return res;
}
async function lireModele() {
  const res = await lire('./modele.onnx');
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const lecteur = res.body.getReader(), morceaux = [];
  let recu = 0, dernier = -1;
  for (;;) {
    const { done, value } = await lecteur.read();
    if (done) break;
    morceaux.push(value); recu += value.length;
    const pct = Math.min(99, Math.floor(100 * recu / TAILLE_MODELE));
    if (pct !== dernier) { dernier = pct; postMessage({ avancement: pct }); }
  }
  const tout = new Uint8Array(recu);
  let pos = 0;
  for (const m of morceaux) { tout.set(m, pos); pos += m.length; }
  return tout;
}
async function preparer() {
  const [plats, modele] = await Promise.all([lire('./plats.json').then(r => r.json()), lireModele()]);
  const dim = plats.dim, brut = Int8Array.from(atob(plats.vecteurs), c => c.charCodeAt(0));
  const vecs = [];
  for (let i = 0; i < brut.length; i += dim) vecs.push(normer(Float32Array.from(brut.subarray(i, i + dim))));
  const session = await ort.InferenceSession.create(modele, { executionProviders: ['wasm'] });
  return { session, vecs, noms: plats.noms, dim };
}
function normer(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map(x => x / n);
}
const produit = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

function choisir(P, vecs, noms, ressemblance) {
  const nb = noms.length, poids = P.map((_, i) => i ? 1 : POIDS_ENTIERE);
  const total = poids.reduce((a, b) => a + b, 0);
  const part = d => P.reduce((s, p, t) => s + poids[t] * p[d], 0) / total;
  // Les derniers vecteurs décrivent ce qui n'est pas un plat (table, personne, document…)
  let fond = 0;
  for (let d = nb; d < vecs.length; d++) fond += part(d);
  if (fond > 0.4 || ressemblance < RESSEMBLANCE_MIN) return [];
  const exclus = new Set(), plats = [];
  while (plats.length < MAX_PLATS) {
    let d = -1, score = 0;
    for (let k = 0; k < nb; k++) { if (exclus.has(k)) continue; const s = part(k); if (s > score) { score = s; d = k; } }
    if (d < 0 || (plats.length && score < SEUIL)) break;
    const famille = [];
    for (let k = 0; k < nb; k++) if (k === d || produit(vecs[d], vecs[k]) > PROCHES) { famille.push(k); exclus.add(k); }
    const ici = P.map((p, t) => poids[t] * p[d]); // zones où ce plat se trouve
    plats.push({ d, ici });
    P.forEach((p, t) => {
      const vu = famille.reduce((s, k) => s + p[k], 0);
      poids[t] *= Math.max(0, 1 - vu / 0.3);
    });
  }
  const pris = new Set(plats.map(p => p.d));
  return plats.map(({ d, ici }) => ({
    nom: noms[d],
    autres: noms.map((nom, k) => [nom, k, P.reduce((s, p, t) => s + ici[t] * p[k], 0)])
      .filter(x => !pris.has(x[1])).sort((a, b) => b[2] - a[2]).slice(0, 4).map(x => x[0])
  }));
}

onmessage = async e => {
  const { id, zones, bonus } = e.data;
  try {
    pret = pret || preparer();
    const { session, vecs, noms, dim } = await pret;
    const P = [];
    let ressemblance = 0;
    for (const z of zones) {
      const sortie = await session.run({ pixel_values: new ort.Tensor('float32', z, [1, 3, 224, 224]) });
      const v = normer(Float32Array.from(sortie.image_embeds.data.subarray(0, dim)));
      const sim = vecs.map(t => produit(v, t));
      ressemblance = Math.max(ressemblance, ...sim.slice(0, noms.length));
      const L = sim.map((x, k) => NETTETE * x + (bonus[noms[k]] || 0));
      const max = Math.max(...L), ex = L.map(x => Math.exp(x - max)), somme = ex.reduce((a, b) => a + b, 0);
      P.push(ex.map(x => x / somme));
    }
    postMessage({ id, plats: choisir(P, vecs, noms, ressemblance) });
  } catch (err) {
    pret = null; // nouvel essai possible à la photo suivante
    postMessage({ id, erreur: String(err && err.message || err) });
  }
};
