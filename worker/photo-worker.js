// Nutriclic : analyse photo de l'assiette (Cloudflare Worker)
// Variables (photo-wrangler.toml) : ALLOWED_ORIGIN, DAILY_LIMIT
// Secret : ANTHROPIC_API_KEY (la clé de ton compte, ici seulement : elle n'est jamais envoyée à l'app)
// Liaison KV : QUOTA, utilisée seulement si la limite quotidienne est activée (DAILY_LIMIT > 0)
// Le serveur ne garde ni la photo ni le repas. Le compteur, s'il existe, est indexé par un hash.
// C'est ce point d'entrée unique qui contrôle l'usage (quota aujourd'hui, abonnement plus tard).

const MODEL = 'claude-haiku-5-5';
const MAX_BODY = 1_500_000; // caractères : une photo réduite à 1024 px tient largement
const PROMPT = `Tu es nutritionniste. Analyse cette photo d'assiette : identifie chaque aliment, estime son poids en grammes et ses calories. Réponds UNIQUEMENT avec un objet JSON, sans texte autour, de la forme {"aliments":[{"nom":"","grammes":0,"kcal":0,"proteines":0,"glucides":0,"lipides":0}],"kcal_total":0,"confiance":"faible|moyenne|elevee"}. Les valeurs sont des estimations.`;

const int = v => Math.max(0, Math.round(+v) || 0);
const dec = v => Math.max(0, Math.round((+v || 0) * 10) / 10);

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Extrait l'objet JSON de la réponse du modèle et ne garde que les champs utiles
function cleanEstimate(txt) {
  const d = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  const aliments = (Array.isArray(d.aliments) ? d.aliments : []).slice(0, 12).map(a => ({
    nom: String(a.nom || 'Aliment').slice(0, 60),
    grammes: int(a.grammes), kcal: int(a.kcal),
    proteines: dec(a.proteines), glucides: dec(a.glucides), lipides: dec(a.lipides)
  }));
  const somme = aliments.reduce((t, a) => t + a.kcal, 0);
  return {
    aliments,
    kcal_total: int(d.kcal_total) || somme,
    confiance: ['faible', 'moyenne', 'elevee'].includes(d.confiance) ? d.confiance : 'moyenne'
  };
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

    const text = await request.text();
    if (text.length > MAX_BODY) return json({ error: 'photo trop lourde' }, 413);
    let body;
    try { body = JSON.parse(text); } catch (e) { return json({ error: 'requête invalide' }, 400); }
    const device = String(body.device || '');
    const image = String(body.image || '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(device)) return json({ error: 'appareil inconnu' }, 400);
    if (!/^[A-Za-z0-9+/=]{100,}$/.test(image)) return json({ error: 'photo invalide' }, 400);

    // Quota quotidien par appareil. DAILY_LIMIT = 0 : pas de limite, aucun compteur gardé.
    // Le compteur n'avance que si l'analyse réussit.
    const raw = env.DAILY_LIMIT === undefined || env.DAILY_LIMIT === '' ? 10 : parseInt(env.DAILY_LIMIT, 10);
    const limit = Number.isFinite(raw) && raw >= 0 ? raw : 10;
    const quota = limit > 0;
    const day = new Date().toISOString().slice(0, 10);
    const key = quota ? 'q:' + await sha256Hex(device) + ':' + day : null;
    const used = quota ? parseInt(await env.QUOTA.get(key), 10) || 0 : 0;
    if (quota && used >= limit) return json({ error: 'limite', limit, remaining: 0 }, 429);

    // Le modèle, la consigne et la taille sont fixés ici : l'app ne peut rien en changer
    let r;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 1000,
          messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
            { type: 'text', text: PROMPT }
          ] }]
        })
      });
    } catch (e) { return json({ error: 'analyse indisponible' }, 502); }
    if (!r.ok) return json({ error: 'analyse indisponible' }, 502);

    let estimate;
    try {
      const j = await r.json();
      estimate = cleanEstimate((j.content || []).filter(b => b.type === 'text').map(b => b.text).join(''));
    } catch (e) { return json({ error: 'réponse illisible' }, 502); }

    if (quota) await env.QUOTA.put(key, String(used + 1), { expirationTtl: 172800 });
    return json({ ...estimate, remaining: quota ? limit - used - 1 : null });
  }
};
