const A = new URL('./manualAlsa.mjs', import.meta.url).href;
export async function resolve(s, c, n) { if (/vendor\/alsa-capture\/index\.js$/.test(s)) return { url: A, shortCircuit: true }; return n(s, c); }
// analysatorn inline i banken (motorn kor alltid worker)
export async function load(u, c, n) { const r = await n(u, c); return /\/micAnalys\.js$/.test(u) ? { ...r, source: String(r.source).replace('createAnalyser(ANALYSER_CFG)', "createAnalyser(ANALYSER_CFG, 'inline')") } : r; }
