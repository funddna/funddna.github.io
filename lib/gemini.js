// GEMINI layer: (1) grounded retrieval of expectations -> kept only as cited snippets with real URLs;
// (2) reasoning over the verified fact pack -> JSON where every claim cites source IDs. Key stays server-side.
const { get } = require('./http');
const MODEL = () => process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const KEY = () => process.env.GEMINI_API_KEY;
const sleep = ms => new Promise(s => setTimeout(s, ms));

// Sort a failure so the caller knows what to do with it. 'quota' means the key is out of
// allowance for today and the run should stop; 'capacity' means the model was busy or did not
// answer in time and the same fund should be retried first next run; 'other' is the fund's fault.
function classifyError(e) {
  const s = String((e && e.message) || e);
  if (/\b429\b|resource_exhausted|quota|rate.?limit/i.test(s)) return 'quota';
  if (/\b50[0234]\b|overloaded|high demand|aborted|timed? ?out|fetch failed|ECONNRESET|socket hang up/i.test(s)) return 'capacity';
  return 'other';
}

async function call(body, timeout = 120000) {
  if (!KEY()) throw new Error('GEMINI_API_KEY not set');
  let last = '';
  for (let a = 0; a < 3; a++) {
    // One controller per attempt. A single controller shared by all three attempts and their
    // backoff sleeps aborted whichever attempt was still running once the budget ran out, which
    // surfaced as "This operation was aborted" and was then handled as the fund's own fault.
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL()}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY() }, body: JSON.stringify(body), signal: ctl.signal });
      const j = await r.json().catch(() => ({}));
      if (r.status === 429 || r.status === 500 || r.status === 502 || r.status === 503 || r.status === 504) {
        last = `Gemini ${r.status}: ${(j.error && j.error.message || '').slice(0, 300)}`;
        const hint = JSON.stringify(j).match(/"retryDelay":"(\d+)s"/); const wait = Math.min(hint ? +hint[1] * 1000 : 4000 * (a + 1), 20000);
        if (a < 2) await sleep(wait); continue;
      }
      if (!r.ok) throw new Error(`Gemini ${r.status}: ${(j.error && j.error.message || '').slice(0, 300)}`);
      return j;
    } catch (e) {
      if (e.name !== 'AbortError') throw e;
      last = `Gemini timeout: no answer in ${Math.max(1, Math.round(timeout / 1000))}s`;
      if (a < 2) await sleep(4000 * (a + 1));
    } finally { clearTimeout(t); }
  }
  throw new Error(last || 'Gemini rate-limited');
}

async function resolve(u) { // grounding URIs are redirect links; follow them to the publisher URL
  try { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000); const r = await fetch(u, { method: 'GET', redirect: 'manual', signal: ctl.signal }); clearTimeout(t); return r.headers.get('location') || u; } catch { return u; }
}

// Grounded search for market expectations for a batch of companies. Returns snippets tied to real sources.
async function expectations(companies) {
  const list = companies.map(c => `- ${c.name}${c.nse ? ` (NSE: ${c.nse})` : ''}`).join('\n');
  const prompt = `For each Indian listed company below, search for the MOST RECENT quarterly results and what was expected before them: analyst consensus estimates (e.g. "vs estimate of", "Street expected", poll figures), company guidance, and whether results beat, met or missed. Also note any stated upcoming catalyst (next results date, guidance, regulatory event). Only state what the sources say, with numbers and dates. If you cannot find consensus for a company, say "No consensus found" for it.\n${list}`;
  const j = await call({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.1 } });
  const cand = j.candidates && j.candidates[0]; const gm = cand && cand.groundingMetadata; if (!gm) return [];
  const chunks = (gm.groundingChunks || []).map(c => c.web || {});
  const urls = await Promise.all(chunks.map(c => c.uri ? resolve(c.uri) : null));
  return (gm.groundingSupports || []).filter(s => s.segment && s.segment.text && (s.groundingChunkIndices || []).length).map(s => ({
    text: s.segment.text.trim(),
    sources: s.groundingChunkIndices.map(i => ({ url: urls[i], publisher: chunks[i] && chunks[i].title })).filter(x => x.url)
  })).filter(s => s.text.length > 25 && s.sources.length);
}

const SCHEMA_HINT = `Return ONLY JSON with this shape:
{"holdings":[{"name":str,"what_changed":[{"text":str,"src":[ids]}],"expected":[{"text":str,"src":[ids]}],"seeing":[{"text":str,"src":[ids]}],"why_it_matters":str,"watch":[{"text":str,"src":[ids]}]}],
 "portfolio":{"statement":str,"interp":[str,str],"line":str,"drivers":[{"text":str,"src":[ids]}],"themes":[{"title":str,"text":str,"holdings":[names]}],"macro":[{"factor":str,"why":str,"holdings":[names]}],"priced_in":[{"text":str,"src":[ids]}],"could_change":[{"title":str,"text":str}],"risk_note":str}}`;

async function reason(pack) {
  const sys = `You are FundDNA's reasoning layer. You receive a JSON pack of VERIFIED facts about one Indian mutual fund: holdings with weights, computed returns and contributions, and source items (each with an id like S12). Rules:
1. Use ONLY facts in the pack. Never invent news, numbers, dates, sources, consensus or guidance.
2. Every sentence in what_changed / expected / seeing / watch / drivers / priced_in must cite one or more source ids from the pack in "src". If you have no source, leave that list empty.
3. "expected": only consensus or guidance that a source item explicitly states. If none, return an empty list (the UI will say no reliable consensus source was found).
4. "seeing": compare expected vs actual only when both are sourced.
5. "why_it_matters": reason from the holding's fund weight, its return/contribution (computed, may be marked estimated) and overlap with other holdings/sectors. No new facts.
6. Macro factors must come from the actual holdings (name the holdings). No generic market commentary.
7. Plain, precise English. Short sentences. No hype.
${SCHEMA_HINT}`;
  const j = await call({ systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: 'user', parts: [{ text: JSON.stringify(pack) }] }], generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } }, 180000);
  const txt = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || []).map(p => p.text || '').join('');
  return JSON.parse(txt.replace(/^```json\s*|```$/g, ''));
}
module.exports = { expectations, reason, MODEL, call, classifyError };

// Non-equity funds have fund, bond, cash or real-asset positions rather than listed
// companies. Do not manufacture earnings, forecasts, credit ratings or catalysts.
async function reasonAssets(pack) {
  const sys = `You are FundDNA's reasoning layer. Explain the disclosed holdings of a non-equity Indian mutual fund. Use ONLY the supplied dated holdings, weights, instrument types, category and sources. Do not infer a bond's rating, duration, yield, issuer solvency, ETF physical backing or forecast from its name. Do not say you reviewed filings or earnings. Cite source S1 for factual holding claims. Return ONLY JSON:
{"holdings":[{"name":str,"weight":number,"sector":str,"what_changed":[],"expected":[],"seeing":[],"why_it_matters":str,"watch":[]}],"portfolio":{"statement":str,"interp":[str,str],"line":str,"drivers":[{"text":str,"src":["S1"]}],"themes":[],"macro":[],"priced_in":[],"could_change":[],"risk_note":str}}.
Each holding's why_it_matters should explain concentration or type exposure, not pretend to know the issuer's prospects. Portfolio statement and line must be concise and grounded in the data. No recommendation.`;
  const j = await call({ systemInstruction: { parts: [{ text: sys }] }, contents: [{ role:'user', parts:[{ text: JSON.stringify(pack) }] }], generationConfig:{ temperature:0.1, responseMimeType:'application/json' } }, 180000);
  const txt = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  return JSON.parse(txt.replace(/^```json\s*|```$/g,''));
}
module.exports.reasonAssets = reasonAssets;
