const express = require('express');
const axios = require('axios');
const NodeCache = require('node-cache');
const path = require('path');

const app = express();
const cache = new NodeCache({ stdTTL: 600 });
const TOKEN = process.env.SPORTMONKS_TOKEN || 'e7QWHAxnrPoTtzIWb5FPWRjCCoSGQ86DPLgmzxkqz8fF6o1JdU0yQD9AkLRg';
const BASE = 'https://api.sportmonks.com/v3/football';

const api = axios.create({ timeout: 25000 });

async function sm(p, params = {}) {
  const key = p + '|' + JSON.stringify(params);
  const hit = cache.get(key);
  if (hit) return hit;
  const { data } = await api.get(`${BASE}${p}`, { params: { api_token: TOKEN, ...params } });
  cache.set(key, data.data);
  return data.data;
}

/* ============================================================
   MESIN ANALISIS (sama seperti sebelumnya — tidak diubah)
   ============================================================ */
function eloExpected(rH, rA, ha = 65) {
  return 1 / (1 + Math.pow(10, (rA - (rH + ha)) / 400));
}

const factCache = { 0: 1, 1: 1 };
function fact(n) { if (factCache[n]) return factCache[n]; let r = 1; for (let i = 2; i <= n; i++) r *= i; return factCache[n] = r; }
function poisson(k, l) { return Math.pow(l, k) * Math.exp(-l) / fact(k); }

function dcMatrix(lamH, lamA, rho = -0.05) {
  const MAX = 8;
  const M = Array.from({ length: MAX + 1 }, () => Array(MAX + 1).fill(0));
  for (let h = 0; h <= MAX; h++) for (let a = 0; a <= MAX; a++) {
    let p = poisson(h, lamH) * poisson(a, lamA);
    let tau = 1;
    if (h === 0 && a === 0) tau = 1 - lamH * lamA * rho;
    else if (h === 0 && a === 1) tau = 1 + lamH * rho;
    else if (h === 1 && a === 0) tau = 1 + lamA * rho;
    else if (h === 1 && a === 1) tau = 1 - rho;
    M[h][a] = Math.max(0, p * tau);
  }
  const total = M.flat().reduce((s, x) => s + x, 0);
  return M.map(r => r.map(x => x / total));
}

function markets(M) {
  let pH = 0, pD = 0, pA = 0, pOver = 0, pBTTS = 0;
  for (let h = 0; h < M.length; h++) for (let a = 0; a < M[h].length; a++) {
    const p = M[h][a];
    if (h > a) pH += p; else if (h === a) pD += p; else pA += p;
    if (h + a > 2.5) pOver += p;
    if (h > 0 && a > 0) pBTTS += p;
  }
  return { pH, pD, pA, pOver, pBTTS };
}

async function buildTeamData(daysBack = 60) {
  const key = 'teamdata-' + daysBack;
  const cached = cache.get(key);
  if (cached) return cached;

  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - daysBack * 86400000).toISOString().slice(0, 10);

  let all = [], page = 1;
  while (page <= 6) {
    const batch = await sm(`/fixtures/between/${from}/${to}`, {
      include: 'participants;scores;statistics',
      per_page: 50, page
    });
    if (!batch || !batch.length) break;
    all.push(...batch);
    if (batch.length < 50) break;
    page++;
  }

  const finished = all.filter(fx => fx.state_id === 5);
  const elo = {};
  const formHist = {};
  const xgHist = {};
  const getElo = id => elo[id] ?? (elo[id] = 1500);

  const sorted = finished.sort((a, b) => new Date(a.starting_at) - new Date(b.starting_at));

  for (const fx of sorted) {
    const home = fx.participants?.find(p => p.meta?.location === 'home');
    const away = fx.participants?.find(p => p.meta?.location === 'away');
    if (!home || !away) continue;
    const hG = fx.scores?.find(s => s.participant_id === home.id && s.description === 'CURRENT')?.score?.goals ?? 0;
    const aG = fx.scores?.find(s => s.participant_id === away.id && s.description === 'CURRENT')?.score?.goals ?? 0;

    const rH = getElo(home.id), rA = getElo(away.id);
    const exp = eloExpected(rH, rA);
    const res = hG > aG ? 1 : hG === aG ? 0.5 : 0;
    const gd = Math.abs(hG - aG);
    const mov = gd === 0 ? 1 : gd === 1 ? 1 : gd === 2 ? 1.5 : (11 + gd) / 8;
    const delta = 32 * mov * (res - exp);
    elo[home.id] = rH + delta;
    elo[away.id] = rA - delta;

    const d = new Date(fx.starting_at);
    (formHist[home.id] ||= []).push({ date: d, gf: hG, ga: aG });
    (formHist[away.id] ||= []).push({ date: d, gf: aG, ga: hG });

    const stats = fx.statistics || [];
    for (const team of [home, away]) {
      const s = stats.find(x => x.participant_id === team.id &&
        (x.type?.developer_name?.includes('EXPECTED') || x.type?.name?.includes('Expected')));
      if (s) {
        const v = parseFloat(s.data?.value ?? 0);
        if (v > 0) (xgHist[team.id] ||= []).push(v);
      }
    }
  }

  const out = { elo, formHist, xgHist };
  cache.set(key, out, 1800);
  return out;
}

function recentForm(hist, teamId) {
  const games = (hist[teamId] || []).sort((a, b) => b.date - a.date).slice(0, 10);
  if (!games.length) return { ppg: 1.5, gd: 0, played: 0, results: [] };
  let wp = 0, wgd = 0, wt = 0;
  const results = [];
  games.forEach((g, i) => {
    const w = Math.pow(0.88, i);
    const pts = g.gf > g.ga ? 3 : g.gf === g.ga ? 1 : 0;
    wp += w * pts; wgd += w * (g.gf - g.ga); wt += w;
    if (i < 5) results.push(g.gf > g.ga ? 'W' : g.gf === g.ga ? 'D' : 'L');
  });
  return { ppg: wp / wt, gd: wgd / wt, played: games.length, results };
}

function recentXG(hist, teamId) {
  const arr = (hist[teamId] || []).slice(-10);
  if (arr.length < 3) return null;
  return arr.reduce((s, x) => s + x, 0) / arr.length;
}

function expectedGoals(eloH, eloA, fH, fA, xgH, xgA, leagueAvg = 2.7) {
  const p = eloExpected(eloH, eloA);
  const baseH = leagueAvg * 0.55 * p;
  const baseA = leagueAvg * 0.55 * (1 - p);
  const adjH = 1 + (fH.gd / 3) * 0.25;
  const adjA = 1 + (fA.gd / 3) * 0.25;
  const hasXG = xgH != null && xgA != null;
  const w = hasXG ? 0.4 : 0;
  let lamH = baseH * adjH * (1 - w) + (hasXG ? xgH * w : 0);
  let lamA = baseA * adjA * (1 - w) + (hasXG ? xgA * w : 0);
  return { lamH: Math.max(0.3, Math.min(3.5, lamH)), lamA: Math.max(0.3, Math.min(3.5, lamA)) };
}

function extractOdds(fx) {
  const odds = { home: null, draw: null, away: null };
  if (!fx.odds?.length) return odds;
  const m1x2 = fx.odds.filter(o => o.market_id === 1);
  m1x2.sort((a, b) => new Date(b.last_update || 0) - new Date(a.last_update || 0));
  for (const o of m1x2) {
    const lbl = (o.label || '').toLowerCase();
    if (lbl.includes('home') || lbl === '1') { if (!odds.home) odds.home = o.value; }
    else if (lbl.includes('draw') || lbl === 'x') { if (!odds.draw) odds.draw = o.value; }
    else if (lbl.includes('away') || lbl === '2') { if (!odds.away) odds.away = o.value; }
  }
  return odds;
}

/* ============================================================
   ENDPOINT: /api/fixtures
   ============================================================ */
app.get('/api/fixtures', async (req, res) => {
  try {
    const days = Math.min(14, Math.max(1, +req.query.days || 3));
    const from = new Date().toISOString().slice(0, 10);
    const to = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

    const [upcoming, teamData] = await Promise.all([
      sm(`/fixtures/between/${from}/${to}`, {
        include: 'participants;league;odds',
        per_page: 50
      }),
      buildTeamData(60)
    ]);

    const now = new Date();
    const future = upcoming.filter(fx => new Date(fx.starting_at) > now);

    const results = future.map(fx => {
      const home = fx.participants?.find(p => p.meta?.location === 'home');
      const away = fx.participants?.find(p => p.meta?.location === 'away');
      if (!home || !away) return null;

      const eloH = teamData.elo[home.id] || 1500;
      const eloA = teamData.elo[away.id] || 1500;
      const fH = recentForm(teamData.formHist, home.id);
      const fA = recentForm(teamData.formHist, away.id);
      const xgH = recentXG(teamData.xgHist, home.id);
      const xgA = recentXG(teamData.xgHist, away.id);

      const { lamH, lamA } = expectedGoals(eloH, eloA, fH, fA, xgH, xgA);
      const M = dcMatrix(lamH, lamA);
      const p = markets(M);

      const odds = extractOdds(fx);

      let blended = { ...p };
      if (odds.home && odds.draw && odds.away) {
        const sum = 1 / odds.home + 1 / odds.draw + 1 / odds.away;
        const mH = (1 / odds.home) / sum;
        const mD = (1 / odds.draw) / sum;
        const mA = (1 / odds.away) / sum;
        const b = 0.7;
        blended.pH = p.pH * b + mH * (1 - b);
        blended.pD = p.pD * b + mD * (1 - b);
        blended.pA = p.pA * b + mA * (1 - b);
      }

      const valueBets = [];
      const testVB = (prob, odd, name) => {
        if (!odd || odd <= 1) return;
        const edge = prob * odd - 1;
        if (edge > 0.025) {
          const kelly = (prob * odd - 1) / (odd - 1);
          valueBets.push({
            name, edge: +edge.toFixed(4),
            odds: +odd.toFixed(2), fair: +(1 / prob).toFixed(2),
            prob: +prob.toFixed(4),
            stake: +(kelly * 0.25 * 100).toFixed(2)
          });
        }
      };
      testVB(p.pH, odds.home, 'HOME');
      testVB(p.pD, odds.draw, 'DRAW');
      testVB(p.pA, odds.away, 'AWAY');

      const scores = [];
      for (let h = 0; h < M.length; h++) for (let a = 0; a < M[h].length; a++) scores.push({ h, a, p: M[h][a] });
      scores.sort((a, b) => b.p - a.p);

      return {
        id: fx.id,
        starting_at: fx.starting_at,
        league: { name: fx.league?.name, logo: fx.league?.image_path },
        home: { id: home.id, name: home.name, logo: home.image_path },
        away: { id: away.id, name: away.name, logo: away.image_path },
        elo: { home: Math.round(eloH), away: Math.round(eloA), diff: Math.round(eloH - eloA) },
        form: {
          home: { ppg: +fH.ppg.toFixed(2), results: fH.results, played: fH.played },
          away: { ppg: +fA.ppg.toFixed(2), results: fA.results, played: fA.played }
        },
        xg: { home: xgH ? +xgH.toFixed(2) : null, away: xgA ? +xgA.toFixed(2) : null },
        lambda: { home: +lamH.toFixed(3), away: +lamA.toFixed(3) },
        probabilities: {
          model: { home: +p.pH.toFixed(4), draw: +p.pD.toFixed(4), away: +p.pA.toFixed(4) },
          blended: { home: +blended.pH.toFixed(4), draw: +blended.pD.toFixed(4), away: +blended.pA.toFixed(4) },
          over25: +p.pOver.toFixed(4),
          btts: +p.pBTTS.toFixed(4)
        },
        topScores: scores.slice(0, 8).map(s => ({ score: `${s.h}-${s.a}`, prob: +s.p.toFixed(4) })),
        odds,
        valueBets,
        confidence: fH.played >= 5 && fA.played >= 5 ? 'high' : fH.played >= 2 && fA.played >= 2 ? 'medium' : 'low'
      };
    }).filter(Boolean);

    results.sort((a, b) => new Date(a.starting_at) - new Date(b.starting_at));
    res.json({ fixtures: results, updatedAt: new Date().toISOString(), count: results.length });
  } catch (e) {
    console.error('[/api/fixtures]', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ============================================================
   STATIC FILES (hanya untuk lokal)
   Vercel menyajikan public/ via CDN secara otomatis
   ============================================================ */
if (!process.env.VERCEL) {
  app.use(express.static(path.join(__dirname, 'public')));
  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
}

/* ============================================================
   VERCEL DETECTION
   - module.exports = app  → Vercel mendeteksi Express
   - app.listen() hanya untuk lokal
   ============================================================ */
module.exports = app;

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`⚽ Predictor → http://localhost:${PORT}`));
}