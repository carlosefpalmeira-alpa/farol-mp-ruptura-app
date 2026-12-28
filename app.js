
/* ============================================================
   Torre de Controle PCP — Farol de Disponibilidade de MP & Ruptura
   ============================================================ */

const STORAGE_KEY = 'mp-dashboard-dataset';
const CAUSAS = ['Bloqueio de Qualidade', 'Falta MP', 'Divergência de Consumo', 'Inutilizado Alto', 'Quebra de Equipamento', 'Falta Mão de Obra', 'Outros'];
const PLANTS = ['A022', 'A026', 'A055', 'A133'];
const MAX_SNAPSHOTS = 30;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // stay safely under the 5MB storage limit

let DATASET = { snapshots: [] };
let STATE = { month: null, year: null, plant: 'TODAS', tech: '', rupMonth: null, rupYear: null, rupView: 'mes', rupTech: '', dispTech: '', dispListMonth: 'auto' };
let OPEN_TECHS = new Set();

/* ---------------- Utility ---------------- */
function fmtPct(v) {
  if (v === null || v === undefined || isNaN(v)) return '—';
  return (Math.ceil(v * 1000) / 10).toFixed(1);
}
function clampPct(v) {
  // display-capped at 100 for readability, underlying farol logic uses raw value
  if (v === null || v === undefined) return null;
  return Math.min(v, 1.2);
}
function farolFromPct(v) {
  if (v === null || v === undefined) return 'gray';
  if (v >= 0.95) return 'green';
  if (v >= 0.90) return 'yellow';
  return 'red';
}
// Per-model (individual SKU) farol: only exactly at/above 100% counts as green.
// Anything below that is either Parcial (>=90%) or Crítico (<90%) — there is no
// "almost there" green for a single model, since it either has 100% of its MP or it doesn't.
function rowFarolFromPct(v) {
  if (v === null || v === undefined) return 'gray';
  if (v >= 0.9995) return 'green';
  if (v >= 0.90) return 'yellow';
  return 'red';
}
function rowFarolLabel(c) {
  return c === 'green' ? '100%' : c === 'yellow' ? 'Parcial' : c === 'red' ? 'Crítico' : 'Sem dado';
}
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
function nowStamp() {
  const d = new Date();
  return d.toISOString();
}
function fmtStamp(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return iso; }
}
function fmtInt(v) {
  if (v === null || v === undefined || isNaN(v)) return '—';
  return Math.round(v).toLocaleString('pt-BR');
}
function farolColorHex(v) {
  const c = farolFromPct(v);
  return c === 'green' ? '#16a34a' : c === 'yellow' ? '#d97706' : c === 'red' ? '#dc2626' : '#d0d5dd';
}
function computePercentual(row) {
  if (row.mptipo === 'Comum' || row.mptipo === 'Especifica - Não critica' || row.mptipo === 'Especifica - Nao critica') return 1;
  if (!row.previaAgosto || row.previaAgosto <= 0) return null;
  if (row.estoqueInicial === 0) return 0;
  return row.estoqueInicial / row.previaAgosto;
}

/* ---------------- Storage ---------------- */
// Claude's shared window.storage only exists inside claude.ai artifacts. When this
// dashboard is deployed standalone (Vercel, GitHub Pages, etc.) we fall back to the
// browser's own localStorage so saving still works — it just won't be shared across
// devices/people the way it is inside Claude. IS_STANDALONE drives a small UI notice.
const IS_STANDALONE = typeof window.storage === 'undefined' || !window.storage;
const STORAGE_DRIVER = IS_STANDALONE
  ? {
      async get(key) {
        try {
          const v = localStorage.getItem(key);
          return v === null ? null : { value: v };
        } catch (e) { return null; }
      },
      async set(key, value) {
        localStorage.setItem(key, value);
        return true;
      }
    }
  : {
      async get(key) { return window.storage.get(key, true); },
      async set(key, value) { return window.storage.set(key, value, true); }
    };

async function loadDataset() {
  try {
    const res = await STORAGE_DRIVER.get(STORAGE_KEY);
    if (res && res.value) {
      const parsed = JSON.parse(res.value);
      if (parsed && Array.isArray(parsed.snapshots) && parsed.snapshots.length) {
        return parsed;
      }
    }
  } catch (e) { /* no existing data */ }
  return null;
}
async function saveDataset(attempt = 1, silent = false) {
  // savedAt marks a user-driven change (upload / ruptura edit / restore). Initial
  // persistence of published data is silent and must NOT look like a newer local edit.
  if (!silent) DATASET.savedAt = Date.now();
  if (DATASET.snapshots.length > MAX_SNAPSHOTS) {
    DATASET.snapshots = DATASET.snapshots.slice(DATASET.snapshots.length - MAX_SNAPSHOTS);
  }
  let payload = JSON.stringify(DATASET);
  // if the file(s) this week are bigger than usual, count-based pruning alone isn't
  // enough — keep dropping the oldest snapshot until we're safely under the size limit.
  while (payload.length > MAX_PAYLOAD_BYTES && DATASET.snapshots.length > 1) {
    DATASET.snapshots.shift();
    payload = JSON.stringify(DATASET);
  }
  try {
    await STORAGE_DRIVER.set(STORAGE_KEY, payload);
    return true;
  } catch (e) {
    console.error('storage save failed (attempt ' + attempt + ')', e);
    if (attempt < 3) {
      await new Promise(res => setTimeout(res, attempt * 700));
      return saveDataset(attempt + 1, silent);
    }
    if (silent) return false; // visitors with blocked storage must never see an error
    toast('Não foi possível salvar neste navegador. Baixe um backup (botão "Atualizar dados" → Baixar backup) para não perder o que já foi registrado, e tente novamente em instantes.');
    return false;
  }
}

// Batches rapid, successive edits (e.g. filling out several causas one after another)
// into a single storage write instead of firing one request per field change.
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveDataset(); }, 500);
}

/* ---------------- Init ---------------- */
function showStandaloneNotice() {
  const el = document.getElementById('standalone-notice');
  if (!el) return;
  el.style.display = 'flex';
  const dismiss = document.getElementById('btn-dismiss-standalone-notice');
  if (dismiss) dismiss.onclick = () => { el.style.display = 'none'; };
}

// Loads the published dataset (dados.json). Returns null when the file is absent,
// unreadable or empty, so the app silently falls back to local data / the seed.
async function fetchPublished() {
  if (!IS_STANDALONE) return null; // inside Claude the shared window.storage is used instead
  try {
    const res = await fetch('dados.json?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && Array.isArray(data.snapshots) && data.snapshots.length) {
      return { publishedAt: Number(data.publishedAt) || 0, snapshots: data.snapshots };
    }
  } catch (e) { /* no published data available */ }
  return null;
}

// "How new is this local copy?" — explicit savedAt when the person changed something,
// otherwise the timestamp of its most recent snapshot (covers data saved by older builds).
function datasetFreshness(ds) {
  if (!ds) return 0;
  if (ds.savedAt) return Number(ds.savedAt) || 0;
  let t = 0;
  (ds.snapshots || []).forEach(sn => { const v = Date.parse(sn.timestamp); if (!isNaN(v) && v > t) t = v; });
  return t;
}

async function init() {
  const seedRaw = JSON.parse(document.getElementById('seed-data').textContent);
  let seedDataset;
  if (seedRaw && Array.isArray(seedRaw.snapshots)) {
    // full dataset embedded (produced by "Baixar site atualizado para publicar")
    seedDataset = seedRaw;
  } else {
    // legacy format: a flat rows array for a single initial month
    seedDataset = {
      snapshots: [{
        id: 'seed',
        month: window.__SEED_MONTH__ || 'Agosto',
        timestamp: window.__SEED_TIMESTAMP__ || nowStamp(),
        uploader: 'Carga inicial (template)',
        rows: Array.isArray(seedRaw) ? seedRaw : []
      }]
    };
  }

  // Data source priority (this is what makes a shared link show real numbers):
  //  1) dados.json published next to index.html  -> what EVERY visitor sees
  //  2) the local working copy, only if it holds changes newer than what was published
  //     (the person who updates the data, before publishing again)
  //  3) the seed embedded in index.html (empty template)
  const [local, published] = await Promise.all([loadDataset(), fetchPublished()]);
  if (published && (!local || published.publishedAt >= datasetFreshness(local))) {
    DATASET = { snapshots: published.snapshots };
    await saveDataset(1, true);
  } else if (local) {
    DATASET = local;
  } else {
    DATASET = seedDataset;
    await saveDataset(1, true);
  }

  if (normalizeDataset(DATASET)) await saveDataset(1, true);

  const ys = yearsAvailable();
  STATE.year = ys.length ? ys[ys.length - 1] : new Date().getFullYear();
  const ordered = monthsAvailable();
  STATE.month = ordered.length ? ordered[ordered.length - 1] : DATASET.snapshots[DATASET.snapshots.length - 1].month;
  bindEvents();
  renderAll();
  // Notice intentionally no longer shown automatically — the redeploy-to-update
  // workflow ("Baixar site atualizado") is the mechanism now; the popup was noise.
}

/* ---------------- Derived data helpers ---------------- */
const MONTH_PREFIX_ORDER = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const MONTH_CANONICAL_NAME = {
  jan: 'Janeiro', fev: 'Fevereiro', mar: 'Março', abr: 'Abril', mai: 'Maio',
  jun: 'Junho', jul: 'Julho', ago: 'Agosto', set: 'Setembro', out: 'Outubro',
  nov: 'Novembro', dez: 'Dezembro'
};
// Fixes typos in the month name coming from the spreadsheet header (e.g. "Fevereriro")
// so the correct spelling always shows in pills, charts, and history — regardless of
// how the column was actually typed that week.
function canonicalMonthName(m) {
  const prefix = String(m || '').trim().toLowerCase().slice(0, 3);
  return MONTH_CANONICAL_NAME[prefix] || m;
}
function monthOrderIndex(m) {
  const prefix = String(m || '').trim().toLowerCase().slice(0, 3);
  const idx = MONTH_PREFIX_ORDER.indexOf(prefix);
  return idx === -1 ? 99 : idx;
}
/* ---------------- Ano de referência ---------------- */
// Cada carga guarda o ano (snapshot.year). Cargas antigas não tinham: o ano é deduzido da data do envio
// (ex.: "Dezembro" enviado em janeiro pertence ao ano anterior).
function inferYear(month, ts) {
  const d = ts ? new Date(ts) : new Date();
  let y = isNaN(d) ? new Date().getFullYear() : d.getFullYear();
  const mi = monthOrderIndex(month), nm = isNaN(d) ? new Date().getMonth() : d.getMonth();
  if (mi === 99) return y;
  if (mi - nm >= 6) y -= 1; // ex.: arquivo de Dezembro enviado em Janeiro = ano anterior
  return y;                 // meses anteriores ao envio (carga histórica) ficam no ano do envio; p/ outro ano, use o campo Ano
}
function snapYear(sn) {
  if (!Number.isInteger(sn.year)) sn.year = inferYear(sn.month, sn.timestamp);
  return sn.year;
}
function yearsAvailable() {
  const ys = [...new Set(DATASET.snapshots.map(snapYear))];
  return ys.sort((a, b) => a - b);
}
// Ajustes únicos nos dados já salvos (idempotentes): define o ano das cargas e remove as datas
// "18/11/2026" criadas pela versão de teste que preenchia a data com o dia do upload.
function normalizeDataset(ds) {
  let changed = false;
  (ds.snapshots || []).forEach(sn => {
    if (!Number.isInteger(sn.year)) { sn.year = inferYear(sn.month, sn.timestamp); changed = true; }
    if (!sn.fixAno1228) {
      const ty = new Date(sn.timestamp).getFullYear();
      if (Number.isInteger(ty) && Number.isInteger(sn.year) && sn.year === ty + 1) { sn.year = ty; }
      sn.fixAno1228 = true; changed = true;
    }
    if (!sn.fixDatas1228) {
      (sn.rows || []).forEach(r => { if (r.dataOcorrencia === '2026-11-18' || r.dataAuto) { r.dataOcorrencia = null; r.dataAuto = false; changed = true; } });
      sn.fixDatas1228 = true; changed = true;
    }
  });
  return changed;
}

function monthsAvailable(year) {
  const y = year === undefined ? STATE.year : year;
  const seen = [];
  DATASET.snapshots.filter(s => y === null || snapYear(s) === y).forEach(s => { const cm = canonicalMonthName(s.month); if (!seen.includes(cm)) seen.push(cm); });
  seen.sort((a, b) => monthOrderIndex(a) - monthOrderIndex(b));
  return seen;
}
function latestSnapshotForMonth(month, year) {
  const target = canonicalMonthName(month);
  const y = year === undefined ? STATE.year : year;
  const list = DATASET.snapshots.filter(s => canonicalMonthName(s.month) === target && (y === null || snapYear(s) === y));
  return list.length ? list[list.length - 1] : null;
}
function currentSnapshot() {
  return latestSnapshotForMonth(STATE.month) || DATASET.snapshots[DATASET.snapshots.length - 1];
}
function techsAvailable(rows) {
  const seen = [];
  rows.forEach(r => { if (r.tecnologia && !seen.includes(r.tecnologia)) seen.push(r.tecnologia); });
  return seen.sort();
}
function filteredRows() {
  const snap = currentSnapshot();
  if (!snap) return [];
  return snap.rows.filter(r => {
    if (STATE.plant !== 'TODAS' && r.centro !== STATE.plant) return false;
    if (STATE.tech && r.tecnologia !== STATE.tech) return false;
    return true;
  });
}

/* weighted MP attendance for a set of rows
   - pctModelos: % of the models THAT HAVE A PRODUCTION PLAN this month (countScored)
     which have 100% of the MP available — this is the number that drives the farol.
   - paresRisco: % of the total production volume (pares) that is exposed to shortage
   - paresCobertura: inverse of paresRisco, % of volume covered
   NOTE: Comum / Especifica-Não critica rows are auto-100% by business rule (percentual=1)
   regardless of their raw estoque number, so both metrics respect the effective
   percentual per row rather than the raw stock figure. */
function mpAttendance(rows) {
  let countTotal = 0, countBelow = 0, countScored = 0;
  let sumPlan = 0, sumCovered = 0;
  rows.forEach(r => {
    countTotal++;
    const p = (r.percentual === null || r.percentual === undefined) ? computePercentual(r) : r.percentual;
    const hasPlan = r.previaAgosto && r.previaAgosto > 0;
    if (hasPlan) {
      countScored++;
      sumPlan += r.previaAgosto;
      const effP = (p === null) ? 0 : Math.min(p, 1);
      sumCovered += r.previaAgosto * effP;
      if (p === null || p < 0.9995) countBelow++;
    }
  });
  const pctModelos = countScored > 0 ? (countScored - countBelow) / countScored : null;
  const paresRisco = sumPlan > 0 ? (1 - sumCovered / sumPlan) : null;
  const paresCobertura = sumPlan > 0 ? (sumCovered / sumPlan) : null;
  return { pctModelos, countTotal, countBelow, countScored, paresRisco, paresCobertura, sumPlan, sumCovered };
}
function rupturaStats(rows) {
  let reviewed = 0, sim = 0;
  rows.forEach(r => {
    if (r.ruptura === 'Sim' || r.ruptura === 'Não') {
      reviewed++;
      if (r.ruptura === 'Sim') sim++;
    }
  });
  // binary compliance with the "zero rupturas" goal: any occurrence at all -> 0%/red,
  // otherwise 100%/green. No partial/yellow state for this indicator.
  const pct = sim > 0 ? 0 : 1;
  return { pct, reviewed, sim };
}

/* ---------------- Rendering ---------------- */
function renderAll() {
  const steps = [renderLastUpdate, renderFilters, renderKPIs, renderPlantGrid, renderMPTable, renderRupturaPanel, renderChart, renderRupturaChart, renderPrintSections, renderHistory, renderVolumeCard];
  steps.forEach(fn => {
    try { fn(); } catch (e) { console.error(fn.name, e); }
  });
}

function renderLastUpdate() {
  const snaps = DATASET.snapshots;
  const last = snaps[snaps.length - 1];
  document.getElementById('last-update').innerHTML =
    `Última atualização: <b>${fmtStamp(last.timestamp)}</b> &middot; ${last.uploader || 'PCP'}`;
  const statsEl = document.getElementById('stats-tech-count');
  if (statsEl) statsEl.textContent = techsAvailable(last.rows).length;
}

function renderPlantPills(containerId) {
  const wrap = document.getElementById(containerId);
  if (!wrap) return;
  wrap.innerHTML = '';
  ['TODAS', ...PLANTS].forEach(p => {
    const el = document.createElement('div');
    el.className = 'pill' + (p === STATE.plant ? ' active' : '');
    el.textContent = p === 'TODAS' ? 'Todas' : p;
    el.onclick = () => { STATE.plant = p; renderAll(); };
    wrap.appendChild(el);
  });
}

function techsAll() {
  const seen = new Set();
  DATASET.snapshots.forEach(sn => sn.rows.forEach(r => { if (r.tecnologia) seen.add(r.tecnologia); }));
  return [...seen].sort();
}
function fillSelect(sel, options, value) {
  if (!sel) return;
  sel.innerHTML = '';
  options.forEach(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; sel.appendChild(o); });
  sel.value = String(value === null || value === undefined ? '' : value);
}
function fillTechSelect(id, value, allLabel) {
  fillSelect(document.getElementById(id), [['', allLabel || 'Todas as tecnologias'], ...techsAll().map(t => [t, t])], value);
}
function renderFilters() {
  const ysel = document.getElementById('year-select');
  if (ysel) {
    fillSelect(ysel, yearsAvailable().map(y => [String(y), String(y)]), STATE.year);
    ysel.onchange = () => {
      STATE.year = parseInt(ysel.value, 10);
      const ms = monthsAvailable();
      if (!ms.includes(STATE.month)) STATE.month = ms[ms.length - 1] || STATE.month;
      STATE.rupYear = null; STATE.rupMonth = null; STATE.dispListMonth = 'auto';
      renderAll();
    };
  }
  const monthWrap = document.getElementById('month-pills');
  monthWrap.innerHTML = '';
  monthsAvailable().forEach(m => {
    const el = document.createElement('div');
    el.className = 'pill' + (m === STATE.month ? ' active' : '');
    el.textContent = m;
    el.onclick = () => { STATE.month = m; renderAll(); };
    monthWrap.appendChild(el);
  });

  renderPlantPills('plant-pills');
  renderPlantPills('mp-plant-pills');
  renderPlantPills('rup-plant-pills');

  const techSel = document.getElementById('tech-select');
  const snap = currentSnapshot();
  const rowsForTech = snap ? snap.rows.filter(r => STATE.plant === 'TODAS' || r.centro === STATE.plant) : [];
  const techs = techsAvailable(rowsForTech);
  const prevVal = STATE.tech;
  techSel.innerHTML = '<option value="">Todas</option>' + techs.map(t => `<option value="${t}">${t}</option>`).join('');
  if (techs.includes(prevVal)) techSel.value = prevVal; else { techSel.value = ''; STATE.tech = ''; }
}

function setLamps(containerId, color) {
  const c = document.getElementById(containerId);
  c.querySelectorAll('.lamp').forEach(l => l.className = 'lamp');
  if (color === 'gray') return;
  const lamp = c.querySelector(`.lamp[data-l="${color}"]`);
  if (lamp) lamp.classList.add('on-' + color);
}

function renderKPIs() {
  const rows = filteredRows();
  const mp = overallMpForScope();
  const rup = rupturaStats(rows);

  document.getElementById('kpi-mp-value').textContent = mp.pctModelos === null ? '—' : fmtPct(mp.pctModelos);
  setLamps('sem-mp', farolFromPct(mp.pctModelos));
  document.getElementById('kpi-mp-skus').innerHTML = mp.isAverage
    ? `média simples de <b>${mp.plantCount}</b> fábricas`
    : (mp.countBelow > 0
        ? `<b>${mp.countBelow}</b> de ${mp.countScored} modelos com plano abaixo de 100%`
        : `<b>${mp.countScored}</b> modelos com plano, todos atendidos`);

  const rupColor = rup.sim === 0 ? 'green' : 'red';
  document.getElementById('kpi-rup-value').textContent = fmtPct(rup.pct);
  setLamps('sem-rup', rupColor);
  document.getElementById('kpi-rup-skus').innerHTML = rup.reviewed > 0
    ? `<b>${rup.sim}</b> com ruptura de ${rup.reviewed} apontados`
    : 'nenhum apontamento nesta semana';

  // trend vs previous snapshot in same month/plant/tech scope
  renderTrendBadge('kpi-mp-trend', mp.pctModelos, 'mp');
  renderTrendBadge('kpi-rup-trend', rup.pct, 'rup');
}

// When "Todas" fábricas is selected, the headline MP number is a SIMPLE AVERAGE of
// each of the 4 plants' own attendance % — not a pooled count across every row.
// A pooled count would let whichever plant has the most SKUs this week dominate the
// number; a simple average gives each fábrica equal weight, which is what's expected
// here. When a single plant is selected, this is just that plant's own value.
function overallMpForScope() {
  if (STATE.plant !== 'TODAS') {
    return { ...mpAttendance(filteredRows()), isAverage: false };
  }
  const snap = currentSnapshot();
  const perPlant = PLANTS.map(p => {
    const rows = snap ? snap.rows.filter(r => r.centro === p && (!STATE.tech || r.tecnologia === STATE.tech)) : [];
    return mpAttendance(rows).pctModelos;
  }).filter(v => v !== null);
  const pctModelos = perPlant.length ? perPlant.reduce((a, b) => a + b, 0) / perPlant.length : null;
  return { pctModelos, isAverage: true, plantCount: perPlant.length };
}

function previousComparableSnapshot() {
  const keys = [];
  DATASET.snapshots.forEach(sn => {
    const k = [snapYear(sn), monthOrderIndex(sn.month), canonicalMonthName(sn.month)];
    if (!keys.some(x => x[0] === k[0] && x[1] === k[1])) keys.push(k);
  });
  keys.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const idx = keys.findIndex(k => k[0] === STATE.year && k[1] === monthOrderIndex(STATE.month));
  if (idx <= 0) return null;
  return latestSnapshotForMonth(keys[idx - 1][2], keys[idx - 1][0]);
}
function renderTrendBadge(elId, currentVal, kind) {
  const el = document.getElementById(elId);
  const prevSnap = previousComparableSnapshot();
  if (!prevSnap || currentVal === null) { el.innerHTML = ''; return; }
  let prevVal;
  if (kind === 'mp' && STATE.plant === 'TODAS') {
    const perPlant = PLANTS.map(p => {
      const rows = prevSnap.rows.filter(r => r.centro === p && (!STATE.tech || r.tecnologia === STATE.tech));
      return mpAttendance(rows).pctModelos;
    }).filter(v => v !== null);
    prevVal = perPlant.length ? perPlant.reduce((a, b) => a + b, 0) / perPlant.length : null;
  } else {
    const rows = prevSnap.rows.filter(r => (STATE.plant === 'TODAS' || r.centro === STATE.plant) && (!STATE.tech || r.tecnologia === STATE.tech));
    prevVal = kind === 'mp' ? mpAttendance(rows).pctModelos : rupturaStats(rows).pct;
  }
  if (prevVal === null) { el.innerHTML = ''; return; }
  const diff = (currentVal - prevVal) * 100;
  const better = kind === 'mp' ? diff >= 0 : diff <= 0;
  const cls = Math.abs(diff) < 0.05 ? 'flat' : (better ? 'up' : 'down');
  const arrow = Math.abs(diff) < 0.05 ? '→' : (diff > 0 ? '↑' : '↓');
  el.innerHTML = `<span class="trend ${cls}">${arrow} ${Math.abs(diff).toFixed(1)} p.p. vs mês anterior</span>`;
}

function renderPlantGrid() {
  const grid = document.getElementById('plant-grid');
  grid.innerHTML = '';
  const snap = currentSnapshot();
  const computed = PLANTS.map(p => {
    const rows = snap ? snap.rows.filter(r => r.centro === p && (!STATE.tech || r.tecnologia === STATE.tech)) : [];
    return { p, mp: mpAttendance(rows), rup: rupturaStats(rows) };
  });
  computed.sort((a, b) => {
    const av = a.mp.pctModelos === null ? -1 : a.mp.pctModelos;
    const bv = b.mp.pctModelos === null ? -1 : b.mp.pctModelos;
    return bv - av;
  });
  computed.forEach(({ p, mp, rup }) => {
    const mpColor = farolFromPct(mp.pctModelos);
    const rupColor = rup.sim === 0 ? 'green' : 'red';
    const dotCls = c => c === 'green' ? 'g' : c === 'yellow' ? 'y' : c === 'red' ? 'r' : '';
    const card = document.createElement('div');
    card.className = 'plant-card' + (STATE.plant === p ? ' active' : '');
    card.innerHTML = `
      <div class="plant-card-top">
        <span class="plant-code">${p}</span>
        <span class="mini-dots"><span class="dot ${dotCls(mpColor)}"></span><span class="dot ${dotCls(rupColor)}"></span></span>
      </div>
      <div class="plant-metric-row"><span class="lbl">Disponibilidade MP (modelos)</span><span class="val">${mp.pctModelos === null ? '—' : fmtPct(mp.pctModelos) + '%'}</span></div>
      <div class="plant-metric-row"><span class="lbl">Ruptura</span><span class="val ${rup.sim > 0 ? 'val-danger' : ''}">${rup.sim}</span></div>`;
    card.onclick = () => { STATE.plant = (STATE.plant === p ? 'TODAS' : p); renderAll(); };
    grid.appendChild(card);
  });
}

function renderMPTable() {
  const rows = filteredRows();
  const byTech = {};
  rows.forEach(r => {
    if (!r.tecnologia) return;
    (byTech[r.tecnologia] = byTech[r.tecnologia] || []).push(r);
  });
  const techNames = Object.keys(byTech).sort();
  document.getElementById('mp-count-badge').textContent = `${techNames.length} tecnologias`;

  const tbody = document.getElementById('mp-table-body');
  tbody.innerHTML = '';
  if (!techNames.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-note">Nenhum dado para os filtros selecionados.</td></tr>';
    return;
  }

  techNames.forEach(tech => {
    const techRows = byTech[tech];
    const agg = mpAttendance(techRows);
    const color = farolFromPct(agg.pctModelos);
    const plantsHere = [...new Set(techRows.map(r => r.centro))].join(', ');
    const isOpen = OPEN_TECHS.has(tech);

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><span class="tech-name"><span class="caret ${isOpen ? 'open' : ''}"></span>${tech}</span></td>
      <td>${plantsHere}</td>
      <td class="pct-cell">${agg.pctModelos === null ? '—' : fmtPct(agg.pctModelos) + '%'}</td>
      <td><span class="status-chip ${color}"><span class="sdot"></span>${rowFarolLabel(color)}</span></td>
      <td>${agg.countBelow > 0 ? `${agg.countBelow} de ${agg.countScored} modelos abaixo de 100%` : `${agg.countScored} modelos atendidos`}</td>`;
    tr.querySelector('.tech-name').onclick = () => {
      if (OPEN_TECHS.has(tech)) OPEN_TECHS.delete(tech); else OPEN_TECHS.add(tech);
      renderMPTable();
    };
    tbody.appendChild(tr);

    if (isOpen) {
      const below = techRows.filter(r => {
        const p = (r.percentual === null || r.percentual === undefined) ? computePercentual(r) : r.percentual;
        return r.previaAgosto > 0 && (p === null || p < 0.9995);
      }).sort((a, b) => (a.percentual || 0) - (b.percentual || 0));

      if (!below.length) {
        const sr = document.createElement('tr');
        sr.className = 'subrow';
        sr.innerHTML = `<td colspan="5" style="color:var(--green);">Todos os modelos desta tecnologia com 100% de MP disponível.</td>`;
        tbody.appendChild(sr);
      } else {
        below.forEach(r => {
          const p = (r.percentual === null || r.percentual === undefined) ? computePercentual(r) : r.percentual;
          const c = rowFarolFromPct(p);
          const sr = document.createElement('tr');
          sr.className = 'subrow';
          sr.innerHTML = `
            <td><div class="model-name"><span class="mm">${r.modelo} · cor ${r.cor}</span><span class="dd">${r.descricao || ''}</span></div></td>
            <td>${r.centro}</td>
            <td class="pct-cell">${fmtPct(p)}%</td>
            <td><span class="status-chip ${c}"><span class="sdot"></span>${rowFarolLabel(c)}</span></td>
            <td>${Math.round(r.estoqueInicial || 0).toLocaleString('pt-BR')} / ${Math.round(r.previaAgosto || 0).toLocaleString('pt-BR')} pares</td>`;
          tbody.appendChild(sr);
        });
      }
    }
  });
}

/* ---------------- Seções detalhadas do PDF (só aparecem na impressão) ---------------- */
function escHtml(v) { return String(v === null || v === undefined ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fmtDateBR(iso) { return iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : 'sem data'; }
function renderPrintSections() {
  // 1) Disponibilidade de MP: tudo que está abaixo de 100%, agrupado por tecnologia
  const rows = filteredRows();
  const byTech = {};
  rows.forEach(r => { if (r.tecnologia) (byTech[r.tecnologia] = byTech[r.tecnologia] || []).push(r); });
  const body = document.getElementById('print-mp-body');
  if (body) {
    body.innerHTML = '';
    const full = [];
    let anyBelow = false;
    Object.keys(byTech).sort().forEach(tech => {
      const techRows = byTech[tech];
      const below = techRows.filter(r => {
        const p = (r.percentual === null || r.percentual === undefined) ? computePercentual(r) : r.percentual;
        return r.previaAgosto > 0 && (p === null || p < 0.9995);
      }).sort((a, b) => (a.percentual || 0) - (b.percentual || 0));
      if (!below.length) { full.push(tech); return; }
      anyBelow = true;
      const agg = mpAttendance(techRows);
      const color = farolFromPct(agg.pctModelos);
      const tr = document.createElement('tr');
      tr.className = 'tech-row';
      tr.innerHTML = `
        <td><span class="tech-name">${escHtml(tech)}</span></td>
        <td>${escHtml([...new Set(techRows.map(r => r.centro))].join(', '))}</td>
        <td class="pct-cell">${agg.pctModelos === null ? '—' : fmtPct(agg.pctModelos) + '%'}</td>
        <td><span class="status-chip ${color}"><span class="sdot"></span>${color === 'green' ? 'Dentro da meta' : rowFarolLabel(color)}</span></td>
        <td>${agg.countBelow} de ${agg.countScored} modelos abaixo de 100%</td>`;
      body.appendChild(tr);
      below.forEach(r => {
        const p = (r.percentual === null || r.percentual === undefined) ? computePercentual(r) : r.percentual;
        const c = rowFarolFromPct(p);
        const sr = document.createElement('tr');
        sr.className = 'subrow';
        sr.innerHTML = `
          <td><div class="model-name"><span class="mm">${escHtml(r.modelo)} · cor ${escHtml(r.cor)}</span><span class="dd">${escHtml(r.descricao || '')}</span></div></td>
          <td>${escHtml(r.centro)}</td>
          <td class="pct-cell">${fmtPct(p)}%</td>
          <td><span class="status-chip ${c}"><span class="sdot"></span>${rowFarolLabel(c)}</span></td>
          <td>${Math.round(r.estoqueInicial || 0).toLocaleString('pt-BR')} / ${Math.round(r.previaAgosto || 0).toLocaleString('pt-BR')} pares</td>`;
        body.appendChild(sr);
      });
    });
    if (!anyBelow) body.innerHTML = '<tr><td colspan="5" style="color:var(--green);padding:12px 16px;">Todos os modelos com 100% de MP disponível.</td></tr>';
    const sc = document.getElementById('print-mp-scope');
    if (sc) sc.textContent = `${STATE.month}/${STATE.year} · ${STATE.plant === 'TODAS' ? 'todas as fábricas' : STATE.plant}${STATE.tech ? ' · ' + STATE.tech : ''}`;
    const nt = document.getElementById('print-mp-note');
    if (nt) nt.textContent = full.length ? `Tecnologias com 100% dos modelos atendidos: ${full.join(', ')}.` : '';
  }

  // 2) Ruptura: modelos e cores impactados (mesmo mês e mesmas regras do gráfico de ocorrências)
  const rb = document.getElementById('print-rup-body');
  if (rb) {
    const ref = rupRef();
    const rupMonth = ref.month;
    const annualPdf = STATE.rupView === 'ano';
    const items = collectRuptures(ref.year, annualPdf ? null : ref.idx, rupTechEff());
    if (!annualPdf) { // rupturas "Sim" da carga atual que ainda estão sem data também entram na lista do PDF
      const cur = currentSnapshot();
      if (cur) cur.rows.filter(r => r.ruptura === 'Sim' && PLANTS.includes(r.centro) && (!rupTechEff() || r.tecnologia === rupTechEff()) && !r.dataOcorrencia).forEach(r => items.push(r));
    }
    rb.innerHTML = '';
    items.forEach(r => {
      const tr = document.createElement('tr');
      tr.className = 'subrow';
      tr.innerHTML = `
        <td><div class="model-name"><span class="mm">${escHtml(r.modelo)} · cor ${escHtml(r.cor)}</span><span class="dd">${escHtml(r.descricao || '')}</span></div></td>
        <td>${escHtml(r.centro)}</td>
        <td>${escHtml(r.tecnologia || '')}</td>
        <td>${escHtml(r.causa || 'Não informada')}</td>
        <td>${fmtDateBR(r.dataOcorrencia)}</td>`;
      rb.appendChild(tr);
    });
    if (!items.length) rb.innerHTML = `<tr><td colspan="5" style="color:var(--green);padding:12px 16px;">Nenhuma ruptura registrada em ${escHtml(annualPdf ? String(ref.year) : rupMonth)}.</td></tr>`;
    const sc = document.getElementById('print-rup-scope');
    if (sc) sc.textContent = `${annualPdf ? 'Ano ' + ref.year : rupMonth + '/' + ref.year} · todas as fábricas · ${items.length} ocorrência(s)`;
    const nt = document.getElementById('print-rup-note');
    if (nt) nt.textContent = `Ruptura referente a ${rupMonth}/${ref.year}, informada junto com a disponibilidade de ${STATE.month}/${STATE.year}.`;
  }
}

function renderRupturaPanel() {
  const rows = filteredRows();
  const marked = rows.filter(r => r.ruptura === 'Sim');
  document.getElementById('rup-count-badge').textContent = `${marked.length} com ruptura`;

  const tbody = document.getElementById('rup-table-body');
  tbody.innerHTML = '';

  if (!marked.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-note">Nenhuma ruptura registrada para os filtros atuais. Use "+ Registrar ruptura" abaixo da tabela para apontar um bloqueio.</td></tr>';
  } else {
    marked.forEach(r => {
      const tr = document.createElement('tr');
      tr.className = 'ruptura-row';
      tr.innerHTML = `
        <td><div class="model-name"><span class="mm">${r.modelo} · cor ${r.cor}</span><span class="dd">${r.descricao || ''}</span></div></td>
        <td>${r.centro}</td>
        <td>${r.tecnologia || '—'}</td>
        <td><button class="toggle-btn is-yes" data-key="${r.chave}">Sim</button></td>
        <td><select class="causa-select" data-key="${r.chave}">${CAUSAS.map(c => `<option value="${c}" ${c === r.causa ? 'selected' : ''}>${c}</option>`).join('')}</select></td>
        <td><input type="date" class="date-input" data-key="${r.chave}" value="${r.dataOcorrencia || ''}"></td>`;
      tbody.appendChild(tr);
    });
  }

  // add-row control
  const addRow = document.createElement('tr');
  addRow.innerHTML = `<td colspan="6" style="padding:14px 20px;">
    <button class="btn ghost" id="btn-add-ruptura" style="font-size:12.5px;padding:8px 14px;">+ Registrar ruptura</button>
  </td>`;
  tbody.appendChild(addRow);

  tbody.querySelectorAll('.toggle-btn').forEach(btn => {
    btn.onclick = () => setRuptura(btn.dataset.key, 'Não');
  });
  tbody.querySelectorAll('.causa-select').forEach(sel => {
    sel.onchange = () => setCausa(sel.dataset.key, sel.value);
  });
  tbody.querySelectorAll('.date-input').forEach(inp => {
    inp.onchange = () => setDataOcorrencia(inp.dataset.key, inp.value);
  });
  const addBtn = document.getElementById('btn-add-ruptura');
  if (addBtn) addBtn.onclick = openAddRupturaPicker;
}

function setRuptura(chave, value) {
  const snap = currentSnapshot();
  const row = snap.rows.find(r => r.chave === chave);
  if (!row) return;
  row.ruptura = value;
  if (value !== 'Sim') row.causa = row.causa || null;
  scheduleSave();
  renderKPIs(); renderPlantGrid(); renderRupturaPanel(); renderRupturaChart();
  toast(value === 'Sim' ? 'Ruptura registrada.' : 'Ruptura removida.');
}
function setCausa(chave, causa) {
  const snap = currentSnapshot();
  const row = snap.rows.find(r => r.chave === chave);
  if (!row) return;
  row.causa = causa;
  scheduleSave();
  toast('Causa atualizada.');
}

function setDataOcorrencia(chave, data) {
  const snap = currentSnapshot();
  const row = snap.rows.find(r => r.chave === chave);
  if (!row) return;
  row.dataOcorrencia = data || null;
  row.dataAuto = false;
  scheduleSave();
  renderRupturaChart();
  toast('Data da ocorrência atualizada.');
}

async function openAddRupturaPicker() {
  const snap = currentSnapshot();
  // search across ALL plants — a model like "Brasil" can be produced in more than one
  // fábrica, so the picker must not be restricted to the currently selected plant filter.
  const options = snap.rows
    .filter(r => (!STATE.tech || r.tecnologia === STATE.tech) && r.ruptura !== 'Sim')
    .slice(0, 4000);
  const search = prompt('Digite o modelo (ou parte da descrição) para registrar a ruptura — busca em todas as fábricas:');
  if (!search) return;
  const term = search.trim().toLowerCase();
  const rawMatches = options.filter(r =>
    String(r.modelo).includes(term) ||
    (r.descricao || '').toLowerCase().includes(term) ||
    String(r.chave).toLowerCase().includes(term)
  );
  // Interleave round-robin by plant so a term matching many SKUs in one fábrica
  // doesn't crowd out matches from other fábricas that also produce the model.
  const byPlant = {};
  PLANTS.forEach(p => { byPlant[p] = rawMatches.filter(r => r.centro === p); });
  const matches = [];
  let more = true;
  while (more && matches.length < 40) {
    more = false;
    for (const p of PLANTS) {
      if (byPlant[p].length) { matches.push(byPlant[p].shift()); more = true; }
      if (matches.length >= 40) break;
    }
  }
  if (!matches.length) { toast('Nenhum modelo encontrado com esse termo.'); return; }
  const list = matches.map((r, i) => `${i + 1}. [${r.centro}] ${r.modelo} cor ${r.cor} — ${r.descricao || ''} (${r.tecnologia || ''})`).join('\n');
  const pick = prompt(`Modelos encontrados em todas as fábricas — digite o número:\n${list}`);
  const idx = parseInt(pick, 10) - 1;
  if (isNaN(idx) || !matches[idx]) return;
  const causa = prompt(`Causa da ruptura para ${matches[idx].modelo} (${CAUSAS.join(', ')}):`, CAUSAS[0]);
  const causaFinal = CAUSAS.includes(causa) ? causa : CAUSAS[0];
  const todayStr = todayLocalYMD();
  const dataInput = prompt('Data da ocorrência (AAAA-MM-DD):', todayStr);
  const dataFinal = /^\d{4}-\d{2}-\d{2}$/.test(dataInput || '') ? dataInput : todayStr;
  matches[idx].ruptura = 'Sim';
  matches[idx].causa = causaFinal;
  matches[idx].dataOcorrencia = dataFinal;
  const ok = await saveDataset();
  renderAll();
  if (ok) toast('Ruptura registrada. Para todos verem, baixe o dados.json e publique de novo.');
}

/* ---------------- Chart ---------------- */
// Draws the numeric value above each point, since this chart gets screenshotted for
// email — recipients can't hover to see a tooltip, so the label has to be visible.
const valueLabelPlugin = {
  id: 'valueLabels',
  afterDatasetsDraw(chart) {
    const { ctx } = chart;
    chart.data.datasets.forEach((ds, dsIndex) => {
      if (ds.hideLabels) return;
      const meta = chart.getDatasetMeta(dsIndex);
      if (meta.hidden) return;
      meta.data.forEach((point, i) => {
        const val = ds.data[i];
        if (val === null || val === undefined) return;
        ctx.save();
        ctx.fillStyle = ds.pointBackgroundColor || ds.borderColor || '#12172a';
        ctx.font = '700 11px IBM Plex Mono, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(val.toFixed(1) + '%', point.x, point.y - 10);
        ctx.restore();
      });
    });
  }
};
const MONTH_SHORT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const PLANT_COLORS = { A022: '#3159e3', A026: '#16a34a', A055: '#d97706', A133: '#dc2626' };
function escHtml2(v) { return String(v === null || v === undefined ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ---------------- Disponibilidade de MP: visão anual ---------------- */
const dispTechEff = () => STATE.dispTech || STATE.tech;
function dispPctForSnap(snap, plant, tech) {
  if (!snap) return null;
  if (plant === 'TODAS') {
    const per = PLANTS.map(p => mpAttendance(snap.rows.filter(r => r.centro === p && (!tech || r.tecnologia === tech))).pctModelos).filter(v => v !== null);
    return per.length ? per.reduce((a, b) => a + b, 0) / per.length : null;
  }
  return mpAttendance(snap.rows.filter(r => r.centro === plant && (!tech || r.tecnologia === tech))).pctModelos;
}
let chartInstance = null;
// Neste painel a meta é 100%: só aparece "100,0%" quando a meta foi de fato batida (>= 99,95%); abaixo disso o valor é truncado (99,93% -> 99,9%).
function fmtPctExec(v) {
  if (v === null || v === undefined || isNaN(v)) return '—';
  return v >= 0.9995 ? '100.0' : (Math.floor(v * 1000) / 10).toFixed(1);
}
const PLANT_CITY = { A022: 'Campina Grande', A026: 'Santa Rita', A055: 'Montes Claros', A133: 'Carpina' };
const FAROL_COLOR = { green: '#16a34a', yellow: '#d97706', red: '#dc2626', gray: '#98a2b3' };
const FAROL_BG = { green: 'rgba(22,163,74,0.13)', yellow: 'rgba(217,119,6,0.16)', red: 'rgba(220,38,38,0.14)', gray: '#f4f6fa' };

// Faixas de farol no fundo do gráfico (verde >=95%, amarelo 90-95%, vermelho <90%) e rótulos acima dos pontos
const execBandsPlugin = {
  id: 'execBands',
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea: ca, scales: { y } } = chart;
    const band = (from, to, color) => {
      const y1 = y.getPixelForValue(Math.min(to, y.max)), y2 = y.getPixelForValue(Math.max(from, y.min));
      if (y2 <= ca.top || y1 >= ca.bottom) return;
      ctx.save(); ctx.fillStyle = color; ctx.fillRect(ca.left, Math.max(y1, ca.top), ca.right - ca.left, Math.min(y2, ca.bottom) - Math.max(y1, ca.top)); ctx.restore();
    };
    band(99.95, 120, 'rgba(22,163,74,0.10)'); band(90, 99.95, 'rgba(217,119,6,0.08)'); band(0, 90, 'rgba(220,38,38,0.07)');
    ctx.save(); ctx.strokeStyle = 'rgba(22,163,74,0.6)'; ctx.setLineDash([5, 4]); ctx.lineWidth = 1;
    const y100 = y.getPixelForValue(100); ctx.beginPath(); ctx.moveTo(ca.left, y100); ctx.lineTo(ca.right, y100); ctx.stroke();
    ctx.setLineDash([]); ctx.fillStyle = 'rgba(22,163,74,0.95)'; ctx.font = '600 10px IBM Plex Mono, monospace'; ctx.textAlign = 'left';
    ctx.fillText('meta 100%', ca.left + 6, y100 + 13); ctx.restore();
  },
  afterDatasetsDraw(chart) {
    const { ctx } = chart; const ds = chart.data.datasets[0]; const meta = chart.getDatasetMeta(0);
    meta.data.forEach((pt, i) => {
      const v = ds.data[i]; if (v === null || v === undefined) return;
      ctx.save(); ctx.fillStyle = ds.pointBackgroundColor[i]; ctx.font = '700 13px Archivo, Inter, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(ds.labelsTxt[i], pt.x, pt.y - 14); ctx.restore();
    });
  }
};

function renderChart() {
  const tech = dispTechEff();
  fillTechSelect('disp-tech-select', STATE.dispTech, STATE.tech ? `Filtro geral (${STATE.tech})` : 'Todas as tecnologias');
  const tsel = document.getElementById('disp-tech-select');
  if (tsel) tsel.onchange = () => { STATE.dispTech = tsel.value; renderAll(); };
  const yl = document.getElementById('disp-year-label'); if (yl) yl.textContent = `· ${STATE.year}`;
  document.getElementById('chart-scope-label').textContent =
    (STATE.plant === 'TODAS' ? 'todas as fábricas' : STATE.plant) + (tech ? ' · ' + tech : '');
  renderDispList();

  // --- dados: um valor por mês (fração 0-1) para o recorte escolhido e para cada fábrica
  const snaps = MONTH_PREFIX_ORDER.map(k => latestSnapshotForMonth(MONTH_CANONICAL_NAME[k], STATE.year));
  const series = plant => snaps.map(sn => dispPctForSnap(sn, plant, tech));
  const main = series(STATE.plant);
  const valid = main.map((v, i) => v === null ? null : { v, i }).filter(Boolean);

  // --- indicadores-resumo
  const kpi = document.getElementById('disp-kpis');
  if (kpi) {
    if (!valid.length) kpi.innerHTML = '<div class="empty-note">Sem dados de disponibilidade em ' + STATE.year + ' para este recorte.</div>';
    else {
      const avg = valid.reduce((a, x) => a + x.v, 0) / valid.length;
      const best = valid.reduce((a, x) => x.v > a.v ? x : a), worst = valid.reduce((a, x) => x.v < a.v ? x : a);
      const last = valid[valid.length - 1], prev = valid.length > 1 ? valid[valid.length - 2] : null;
      const delta = prev ? (last.v - prev.v) * 100 : null;
      const inMeta = valid.filter(x => x.v >= 0.9995).length;
      const card = (lab, val, sub, color) => `<div class="dk"><div class="dk-l">${lab}</div><div class="dk-v" style="color:${color}">${val}</div><div class="dk-s">${sub}</div></div>`;
      kpi.innerHTML =
        card('Média do ano', fmtPctExec(avg) + '%', `${valid.length} ${valid.length === 1 ? 'mês' : 'meses'} com dado`, FAROL_COLOR[rowFarolFromPct(avg)]) +
        card('Último mês', fmtPctExec(last.v) + '%', `${MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[last.i]]}` + (delta === null ? '' : ` · ${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(1)} p.p.`), FAROL_COLOR[rowFarolFromPct(last.v)]) +
        card('Melhor mês', fmtPctExec(best.v) + '%', MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[best.i]], FAROL_COLOR[rowFarolFromPct(best.v)]) +
        card('Pior mês', fmtPctExec(worst.v) + '%', MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[worst.i]], FAROL_COLOR[rowFarolFromPct(worst.v)]) +
        card('Meses na meta', `${inMeta}/${valid.length}`, 'meta: 100% atendido', inMeta === valid.length ? FAROL_COLOR.green : (inMeta === 0 ? FAROL_COLOR.red : FAROL_COLOR.yellow));
    }
  }

  // --- gráfico: uma única linha consolidada, pontos coloridos pelo farol
  if (typeof Chart !== 'undefined') {
    const vals = main.map(v => v === null ? null : (v >= 0.9995 ? 100 : Math.floor(v * 1000) / 10));
    const present = vals.filter(v => v !== null);
    const lo = present.length ? Math.max(0, Math.floor((Math.min(...present) - 6) / 5) * 5) : 80;
    const cols = main.map(v => FAROL_COLOR[rowFarolFromPct(v)]);
    const ctx = document.getElementById('trend-chart').getContext('2d');
    if (chartInstance) chartInstance.destroy();
    chartInstance = new Chart(ctx, {
      type: 'line',
      data: { labels: MONTH_SHORT, datasets: [{
        label: STATE.plant === 'TODAS' ? 'Disponibilidade de MP (média das 4 fábricas)' : `Disponibilidade de MP (${STATE.plant})`,
        data: vals, labelsTxt: main.map(v => v === null ? '' : fmtPctExec(v) + '%'),
        borderColor: '#0072B4', borderWidth: 2.5, tension: 0.25, spanGaps: true, fill: false,
        pointRadius: 8, pointHoverRadius: 10, pointBackgroundColor: cols, pointBorderColor: '#ffffff', pointBorderWidth: 2
      }] },
      plugins: [execBandsPlugin],
      options: {
        responsive: true, layout: { padding: { top: 18, right: 26 } },
        plugins: {
          legend: { display: false },
          tooltip: { backgroundColor: '#ffffff', borderColor: '#e3e7ee', borderWidth: 1, titleColor: '#12172a', bodyColor: '#12172a',
            callbacks: { label: it => ` Disponibilidade: ${it.dataset.labelsTxt[it.dataIndex]}` } }
        },
        scales: {
          y: { min: lo, max: 104, grid: { color: 'rgba(0,0,0,0.04)' }, ticks: { stepSize: 5, color: '#667085', callback: v => v > 100 ? '' : v + '%' } },
          x: { grid: { display: false }, ticks: { color: '#475467', font: { family: 'IBM Plex Mono', size: 12 } } }
        }
      }
    });
  }

  // --- mapa de calor: fábricas x meses (clique numa célula para abrir aquele mês/fábrica)
  const hm = document.getElementById('disp-heatmap');
  if (hm) {
    const rows = [['TODAS', 'Consolidado', 'média das 4 fábricas'], ...PLANTS.map(p => [p, p, PLANT_CITY[p] || ''])];
    let html = '<table class="hm"><thead><tr><th></th>' + MONTH_SHORT.map(m => `<th>${m}</th>`).join('') + '</tr></thead><tbody>';
    rows.forEach(([key, name, sub]) => {
      const ser = series(key);
      html += `<tr class="${key === 'TODAS' ? 'hm-total' : ''}"><th class="hm-row"><b>${name}</b><span>${sub}</span></th>` +
        ser.map((v, i) => {
          if (v === null) return '<td class="hm-empty">–</td>';
          const f = rowFarolFromPct(v);
          const sel = MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[i]] === STATE.month && STATE.plant === key ? ' hm-sel' : '';
          return `<td class="hm-cell${sel}" data-m="${i}" data-p="${key}" style="background:${FAROL_BG[f]};color:${FAROL_COLOR[f]}" title="${name} · ${MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[i]]}: ${fmtPctExec(v)}%">${fmtPctExec(v)}%</td>`;
        }).join('') + '</tr>';
    });
    html += '</tbody></table><div class="hm-legend"><span><i style="background:#16a34a"></i>100% (meta batida)</span><span><i style="background:#d97706"></i>90% a 99,99%</span><span><i style="background:#dc2626"></i>&lt; 90%</span><span class="hm-hint">Clique em uma célula para abrir o mês e a fábrica.</span></div>';
    hm.innerHTML = html;
    hm.querySelectorAll('.hm-cell').forEach(td => td.onclick = () => {
      STATE.month = MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[+td.dataset.m]]; STATE.plant = td.dataset.p; STATE.rupMonth = null; STATE.rupYear = null;
      renderAll(); window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }
}

// Lista abaixo do gráfico: modelos abaixo de 100% (mesmo critério da tabela de tecnologias)
function renderDispList() {
  const tech = dispTechEff();
  const msel = document.getElementById('disp-list-month');
  const months = monthsAvailable();
  fillSelect(msel, [['auto', `Mês selecionado (${STATE.month})`], ['all', `Todos os meses de ${STATE.year}`], ...months.map(m => [m, m])], STATE.dispListMonth);
  if (msel) msel.onchange = () => { STATE.dispListMonth = msel.value; renderDispList(); };
  const target = STATE.dispListMonth === 'auto' ? [STATE.month] : STATE.dispListMonth === 'all' ? months : [STATE.dispListMonth];
  const body = document.getElementById('disp-list-body');
  if (!body) return;
  const items = [];
  target.forEach(m => {
    const snap = latestSnapshotForMonth(m, STATE.year);
    if (!snap) return;
    snap.rows.forEach(r => {
      if (STATE.plant !== 'TODAS' && r.centro !== STATE.plant) return;
      if (tech && r.tecnologia !== tech) return;
      const p = (r.percentual === null || r.percentual === undefined) ? computePercentual(r) : r.percentual;
      if (r.previaAgosto > 0 && (p === null || p < 0.9995)) items.push({ m, r, p });
    });
  });
  items.sort((a, b) => monthOrderIndex(a.m) - monthOrderIndex(b.m) || String(a.r.tecnologia).localeCompare(String(b.r.tecnologia)) || (a.p || 0) - (b.p || 0));
  body.innerHTML = items.length ? items.map(({ m, r, p }) => {
    const c = rowFarolFromPct(p);
    return `<tr class="subrow"><td>${escHtml2(m)}</td><td>${escHtml2(r.tecnologia)}</td>
      <td><div class="model-name"><span class="mm">${escHtml2(r.modelo)} · cor ${escHtml2(r.cor)}</span><span class="dd">${escHtml2(r.descricao || '')}</span></div></td>
      <td>${escHtml2(r.centro)}</td><td class="pct-cell">${fmtPct(p)}%</td>
      <td><span class="status-chip ${c}"><span class="sdot"></span>${rowFarolLabel(c)}</span></td>
      <td>${Math.round(r.estoqueInicial || 0).toLocaleString('pt-BR')} / ${Math.round(r.previaAgosto || 0).toLocaleString('pt-BR')} pares</td></tr>`;
  }).join('') : '<tr><td colspan="7" class="empty-note" style="color:var(--green);">Nenhum modelo abaixo de 100% neste recorte.</td></tr>';
  const cnt = document.getElementById('disp-list-count'); if (cnt) cnt.textContent = `${items.length} ${items.length === 1 ? 'item' : 'itens'}`;
}

/* ---------------- Ruptura: ocorrências (mês anterior à disponibilidade) ---------------- */
const MONTH_DAYS_PT = {
  'janeiro': 31, 'fevereiro': 28, 'março': 31, 'marco': 31, 'abril': 30, 'maio': 31,
  'junho': 30, 'julho': 31, 'agosto': 31, 'setembro': 30, 'outubro': 31,
  'novembro': 30, 'dezembro': 31
};
function daysInMonthPT(monthLabel, year) {
  const key = String(monthLabel || '').trim().toLowerCase();
  if (key === 'fevereiro' && year && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) return 29;
  return MONTH_DAYS_PT[key] || 31;
}
function prevMonthName(m) {
  const i = monthOrderIndex(m);
  return i === 99 ? m : MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[(i + 11) % 12]];
}
// Referência da ruptura: por padrão, o mês ANTERIOR ao da disponibilidade (Janeiro -> Dezembro do ano anterior).
function rupRef() {
  const autoMonth = prevMonthName(STATE.month);
  const autoYear = STATE.year - (monthOrderIndex(STATE.month) === 0 ? 1 : 0);
  const month = STATE.rupMonth || autoMonth;
  const year = STATE.rupYear || (STATE.rupMonth ? STATE.year : autoYear);
  return { month, year, idx: monthOrderIndex(month), autoMonth, autoYear };
}
function effectiveRupMonth() { return rupRef().month; }
const rupTechEff = () => STATE.rupTech || STATE.tech;

// Ocorrências "Sim" com data real, de todas as cargas (mesma chave + mesma data conta uma vez; vale a carga mais recente).
function collectRuptures(year, monthIdx, tech) {
  const occ = new Map();
  DATASET.snapshots.forEach(sn => sn.rows.forEach(r => {
    if (r.ruptura !== 'Sim' || !PLANTS.includes(r.centro) || (tech && r.tecnologia !== tech)) return;
    if (!r.dataOcorrencia || r.dataAuto || !/^\d{4}-\d{2}-\d{2}/.test(r.dataOcorrencia)) return;
    const y = parseInt(r.dataOcorrencia.slice(0, 4), 10), mi = parseInt(r.dataOcorrencia.slice(5, 7), 10) - 1;
    if (y !== year || (monthIdx !== null && mi !== monthIdx)) return;
    occ.set(r.chave + '|' + r.dataOcorrencia, r);
  }));
  return [...occ.values()].sort((a, b) => String(a.dataOcorrencia).localeCompare(String(b.dataOcorrencia)) || String(a.centro).localeCompare(String(b.centro)));
}

function renderRupControls(ref) {
  const view = STATE.rupView;
  const years = [...new Set([...yearsAvailable(), ref.year])].sort((a, b) => a - b);
  fillSelect(document.getElementById('rup-view-select'), [['mes', 'Mensal (por dia)'], ['ano', 'Anual (por mês)']], view);
  fillSelect(document.getElementById('rup-month-select'),
    [['', `Automático · ${ref.autoMonth}`], ...MONTH_PREFIX_ORDER.map(k => [MONTH_CANONICAL_NAME[k], MONTH_CANONICAL_NAME[k]])], STATE.rupMonth);
  fillSelect(document.getElementById('rup-year-select'), [['', `Automático · ${ref.autoYear}`], ...years.map(y => [String(y), String(y)])], STATE.rupYear);
  fillTechSelect('rup-tech-select', STATE.rupTech, STATE.tech ? `Filtro geral (${STATE.tech})` : 'Todas as tecnologias');
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onchange = () => { fn(el.value); renderAll(); }; };
  on('rup-view-select', v => { STATE.rupView = v; });
  on('rup-month-select', v => { STATE.rupMonth = v || null; });
  on('rup-year-select', v => { STATE.rupYear = v ? parseInt(v, 10) : null; });
  on('rup-tech-select', v => { STATE.rupTech = v; });
  const mSel = document.getElementById('rup-month-select'), mLbl = document.getElementById('rup-month-label');
  if (mSel) mSel.style.display = view === 'ano' ? 'none' : '';
  if (mLbl) mLbl.style.display = view === 'ano' ? 'none' : '';
  const k = document.getElementById('rup-ref-kpi'); if (k) k.textContent = `(referente a ${prevMonthName(STATE.month)})`;
  const pn = document.getElementById('rup-ref-panel'); if (pn) pn.textContent = `· referente a ${prevMonthName(STATE.month)}`;
}

let rupturaChartInstance = null, rupPlantChart = null, rupCauseChart = null;

// totais no topo de cada barra empilhada + mensagem quando não há ruptura
const rupTotalsPlugin = {
  id: 'rupTotals',
  afterDatasetsDraw(chart) {
    const o = chart.options.plugins.rupTotals; if (!o) return;
    const { ctx, scales: { y }, chartArea: ca } = chart; const meta = chart.getDatasetMeta(0);
    o.totals.forEach((t, i) => {
      if (!t || !meta.data[i]) return;
      ctx.save(); ctx.fillStyle = '#2E2E2E'; ctx.font = '700 12px Archivo, Inter, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(String(t), meta.data[i].x, y.getPixelForValue(t) - 6); ctx.restore();
    });
    // rótulo do acumulado no último ponto da linha
    const li = chart.data.datasets.findIndex(d => d.type === 'line');
    if (li > -1) {
      const lm = chart.getDatasetMeta(li); const vals = chart.data.datasets[li].data;
      let last = vals.length - 1; while (last >= 0 && (vals[last] === null || vals[last] === undefined)) last--;
      if (last >= 0 && lm.data[last] && vals[last] > 0) {
        ctx.save(); ctx.fillStyle = '#2E2E2E'; ctx.font = '700 12px Archivo, Inter, sans-serif'; ctx.textAlign = 'right';
        ctx.fillText('acum. ' + vals[last], lm.data[last].x - 8, lm.data[last].y - 8); ctx.restore();
      }
    }
    if (o.empty) {
      ctx.save(); ctx.fillStyle = '#16a34a'; ctx.font = '700 16px Archivo, Inter, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('✓ Nenhuma ruptura no período', (ca.left + ca.right) / 2, (ca.top + ca.bottom) / 2); ctx.restore();
    }
  }
};

function wrapLabel(t, max) {
  const words = String(t).split(/\s+/), lines = []; let cur = '';
  words.forEach(w => { if ((cur + ' ' + w).trim().length > max && cur) { lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); });
  if (cur) lines.push(cur); return lines.length > 3 ? [lines[0], lines[1], lines.slice(2).join(' ').slice(0, max - 1) + '…'] : lines;
}
function topOf(map) { const e = Object.entries(map).sort((a, b) => b[1] - a[1]); return e.length ? e[0] : null; }

let _rupFontHook = false;
function renderRupturaChart() {
  if (!_rupFontHook && document.fonts && document.fonts.ready) { _rupFontHook = true; document.fonts.ready.then(() => { try { renderRupturaChart(); } catch (e) {} }); }
  const ref = rupRef();
  const tech = rupTechEff();
  const annual = STATE.rupView === 'ano';
  renderRupControls(ref);
  const label = document.getElementById('rup-chart-scope-label');
  if (label) label.textContent = (annual ? `Ano ${ref.year}` : `${ref.month}/${ref.year}`) + (tech ? ' · ' + tech : '') + ' · todas as fábricas';
  const title = document.getElementById('rup-chart-title');
  if (title) title.textContent = annual ? 'evolução mensal e acumulado do ano' : 'evolução diária e acumulado do mês';

  const yearItems = collectRuptures(ref.year, null, tech);
  const items = annual ? yearItems : yearItems.filter(r => parseInt(r.dataOcorrencia.slice(5, 7), 10) - 1 === ref.idx);
  renderRupList(items, annual);

  const refNote = document.getElementById('rup-ref-note');
  if (refNote) refNote.textContent = annual
    ? `Visão anual: ocorrências de ruptura com data em ${ref.year} (cada mês é informado na planilha da disponibilidade do mês seguinte).`
    : `ruptura referente a ${ref.month}/${ref.year} · informada com a disponibilidade de ${STATE.month}/${STATE.year}`;

  // aviso de ocorrências "Sim" da carga atual que não entram no gráfico
  const cv = document.getElementById('ruptura-chart');
  if (cv && cv.parentElement) {
    let note = document.getElementById('rup-chart-note');
    if (!note) { note = document.createElement('div'); note.id = 'rup-chart-note'; note.className = 'empty-note'; note.style.cssText = 'margin-top:8px;padding:6px;font-size:12px;color:#b45309;'; cv.parentElement.appendChild(note); }
    const refSnap = currentSnapshot();
    const semData = refSnap ? refSnap.rows.filter(r => r.ruptura === 'Sim' && PLANTS.includes(r.centro) && (!tech || r.tecnologia === tech) && !r.dataOcorrencia).length : 0;
    note.textContent = semData ? `${semData} ocorrência(s) "Sim" sem data na carga de ${STATE.month} não aparecem no gráfico — preencha a coluna "Data da ruptura".` : '';
    note.style.display = semData ? '' : 'none';
  }

  // ---------- agregações
  const monthOf = r => parseInt(r.dataOcorrencia.slice(5, 7), 10) - 1;
  const byPlant = {}, byCause = {};
  PLANTS.forEach(p => byPlant[p] = 0);
  items.forEach(r => { byPlant[r.centro]++; const c = r.causa || 'Não informada'; byCause[c] = (byCause[c] || 0) + 1; });
  const total = items.length;
  const ytd = yearItems.filter(r => monthOf(r) <= ref.idx).length;
  const prevIdx = (ref.idx + 11) % 12, prevYear = ref.idx === 0 ? ref.year - 1 : ref.year;
  const prevTotal = collectRuptures(prevYear, prevIdx, tech).length;
  const topPlant = topOf(byPlant), topCause = topOf(byCause);
  const monthTotals = MONTH_PREFIX_ORDER.map((_, mi) => yearItems.filter(r => monthOf(r) === mi).length);

  // ---------- cartões
  const kpi = document.getElementById('rup-kpis');
  if (kpi) {
    const card = (lab, val, sub, color) => `<div class="dk"><div class="dk-l">${lab}</div><div class="dk-v" style="color:${color}">${val}</div><div class="dk-s">${sub}</div></div>`;
    const RED = '#dc2626', GREEN = '#16a34a', ORANGE = '#d97706', NEUTRAL = '#2E2E2E';
    const plantTxt = topPlant && topPlant[1] > 0 ? [topPlant[0], `${topPlant[1]} de ${total} ocorrências (${Math.round(topPlant[1] / total * 100)}%)`] : ['—', 'sem ocorrências'];
    const causeTxt = topCause ? [topCause[0], `${topCause[1]} de ${total} (${Math.round(topCause[1] / total * 100)}%)`] : ['—', 'sem ocorrências'];
    const causeFs = causeTxt[0].length > 16 ? 'font-size:17px;line-height:1.25;' : '';
    let cards;
    if (annual) {
      const withData = monthTotals.filter(n => n > 0).length;
      const worstIdx = monthTotals.indexOf(Math.max(...monthTotals));
      cards = card('Ocorrências no ano', total, `acumulado de ${ref.year}`, total ? RED : GREEN) +
        card('Meses com ruptura', `${withData}/12`, total ? `média de ${(total / Math.max(withData, 1)).toFixed(1)} por mês afetado` : 'nenhum mês afetado', total ? ORANGE : GREEN) +
        card('Pior mês', total ? MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[worstIdx]] : '—', total ? `${monthTotals[worstIdx]} ocorrências` : 'sem ocorrências', total ? RED : GREEN);
    } else {
      const delta = total - prevTotal;
      cards = card(`Ocorrências em ${ref.month}`, total, `vs mês anterior: ${prevTotal}  ${delta === 0 ? '=' : delta > 0 ? '▲ +' + delta : '▼ ' + delta}`, total ? RED : GREEN) +
        card('Acumulado do ano', ytd, `Jan a ${MONTH_SHORT[ref.idx]}/${ref.year}`, ytd ? ORANGE : GREEN) +
        card('Fábricas afetadas', `${PLANTS.filter(p => byPlant[p] > 0).length}/4`, total ? 'no mês' : 'nenhuma', total ? ORANGE : GREEN);
    }
    kpi.innerHTML = cards + card('Fábrica mais impactada', plantTxt[0], plantTxt[1], NEUTRAL) +
      `<div class="dk"><div class="dk-l">Causa principal</div><div class="dk-v" style="color:${NEUTRAL};${causeFs}">${escHtml2(causeTxt[0])}</div><div class="dk-s">${causeTxt[1]}</div></div>`;
  }

  if (typeof Chart === 'undefined') return;
  const mono = { family: 'IBM Plex Mono', size: 11 };

  // ---------- gráfico principal: barras empilhadas por fábrica + linha de acumulado
  let labels, perPlant, totals, cum, causesAt;
  if (annual) {
    labels = MONTH_SHORT;
    perPlant = PLANTS.map(p => MONTH_PREFIX_ORDER.map((_, mi) => yearItems.filter(r => r.centro === p && monthOf(r) === mi).length));
    totals = monthTotals;
    let lastIdx = -1;
    DATASET.snapshots.filter(sn => snapYear(sn) === ref.year).forEach(sn => { lastIdx = Math.max(lastIdx, monthOrderIndex(sn.month) - 1); });
    monthTotals.forEach((n, i) => { if (n > 0) lastIdx = Math.max(lastIdx, i); });
    let acc = 0; cum = monthTotals.map((n, i) => { acc += n; return i <= lastIdx ? acc : null; });
    causesAt = MONTH_PREFIX_ORDER.map((_, mi) => yearItems.filter(r => monthOf(r) === mi));
  } else {
    const nd = daysInMonthPT(ref.month, ref.year);
    const dayOf = r => parseInt(r.dataOcorrencia.slice(8, 10), 10);
    labels = Array.from({ length: nd }, (_, i) => String(i + 1));
    perPlant = PLANTS.map(p => labels.map((_, d) => items.filter(r => r.centro === p && dayOf(r) === d + 1).length));
    totals = labels.map((_, d) => items.filter(r => dayOf(r) === d + 1).length);
    let acc = 0; cum = totals.map(n => (acc += n));
    causesAt = labels.map((_, d) => items.filter(r => dayOf(r) === d + 1));
  }
  const maxBar = Math.max(1, ...totals);
  const datasets = PLANTS.map((p, i) => ({ type: 'bar', label: p, data: perPlant[i], backgroundColor: PLANT_COLORS[p] + 'dd', borderColor: PLANT_COLORS[p], borderWidth: 1, borderRadius: 3, stack: 'f', yAxisID: 'y', order: 2 }));
  datasets.push({ type: 'line', label: annual ? 'Acumulado do ano' : 'Acumulado do mês', data: total === 0 ? cum.map(() => null) : cum, borderColor: '#2E2E2E', backgroundColor: '#2E2E2E', borderWidth: 2.5, tension: 0.15, pointRadius: 3, pointBackgroundColor: '#2E2E2E', yAxisID: 'y1', order: 1, spanGaps: false });
  const ctx = document.getElementById('ruptura-chart').getContext('2d');
  if (rupturaChartInstance) rupturaChartInstance.destroy();
  rupturaChartInstance = new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets },
    plugins: [rupTotalsPlugin],
    options: {
      responsive: true, layout: { padding: { top: 16 } },
      interaction: { mode: 'index', intersect: false },
      plugins: {
        rupTotals: { totals, empty: total === 0 },
        legend: { labels: { color: '#475467', font: mono, usePointStyle: true, boxWidth: 8 } },
        tooltip: { backgroundColor: '#ffffff', borderColor: '#e3e7ee', borderWidth: 1, titleColor: '#12172a', bodyColor: '#12172a', footerColor: '#475467',
          callbacks: {
            title: it => annual ? `${MONTH_CANONICAL_NAME[MONTH_PREFIX_ORDER[it[0].dataIndex]]}/${ref.year}` : `Dia ${it[0].label} de ${ref.month}`,
            label: it => it.dataset.type === 'line' ? ` ${it.dataset.label}: ${it.parsed.y}` : (it.parsed.y ? ` ${it.dataset.label}: ${it.parsed.y}` : null),
            footer: it => { const d = causesAt[it[0].dataIndex] || []; const m = {}; d.forEach(r => { const c = r.causa || 'Não informada'; m[c] = (m[c] || 0) + 1; });
              return Object.entries(m).map(([c, n]) => `${c} ×${n}`); }
          } }
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: '#667085', font: { family: 'IBM Plex Mono', size: annual ? 12 : 10 } },
          title: { display: !annual, text: `Dia de ${ref.month}`, color: '#667085', font: mono } },
        y: { stacked: true, beginAtZero: true, suggestedMax: maxBar + 1, ticks: { precision: 0, color: '#667085' }, grid: { color: '#edf0f4' },
          title: { display: true, text: annual ? 'Ocorrências no mês' : 'Ocorrências no dia', color: '#667085', font: mono } },
        y1: { position: 'right', beginAtZero: true, suggestedMax: Math.max(3, total + 1), ticks: { precision: 0, color: '#2E2E2E' }, grid: { display: false },
          title: { display: true, text: annual ? 'Acumulado no ano' : 'Acumulado no mês', color: '#2E2E2E', font: mono } }
      }
    }
  });

  // ---------- apoio: por fábrica e por causa
  const barH = (id, labelsArr, dataArr, colors, prev) => {
    const el = document.getElementById(id); if (!el) return null;
    if (prev) prev.destroy();
    return new Chart(el.getContext('2d'), {
      type: 'bar',
      data: { labels: labelsArr.map(l => wrapLabel(l, 26)), datasets: [{ data: dataArr, backgroundColor: colors, borderRadius: 4 }] },
      plugins: [{ id: 'barVals', afterDatasetsDraw(ch) { const { ctx: c } = ch; ch.getDatasetMeta(0).data.forEach((b, i) => { const v = ch.data.datasets[0].data[i];
        c.save(); c.fillStyle = '#2E2E2E'; c.font = '700 12px Archivo, Inter, sans-serif'; c.textAlign = 'left'; c.fillText(String(v), b.x + 6, b.y + 4); c.restore(); }); } }],
      options: { indexAxis: 'y', responsive: true, layout: { padding: { right: 24 } }, plugins: { legend: { display: false }, tooltip: { enabled: true, callbacks: { title: it => labelsArr[it[0].dataIndex] } } },
        scales: { x: { beginAtZero: true, ticks: { precision: 0, color: '#667085' }, grid: { color: '#edf0f4' } }, y: { grid: { display: false },
          afterFit(sc) { const c = sc.chart.ctx; c.save(); c.font = '12px Inter, Arial, sans-serif'; let w = 0;
            sc.chart.data.labels.forEach(l => (Array.isArray(l) ? l : [l]).forEach(t => { w = Math.max(w, c.measureText(String(t)).width); })); c.restore();
            sc.width = Math.max(sc.width, Math.ceil(w * 1.12) + 24); }, ticks: { color: '#2E2E2E', font: { family: 'Inter', size: 12 }, padding: 6 } } } }
    });
  };
  const plantsSorted = [...PLANTS].sort((a, b) => byPlant[b] - byPlant[a]);
  rupPlantChart = barH('rup-by-plant', plantsSorted.map(p => `${p} · ${PLANT_CITY[p]}`), plantsSorted.map(p => byPlant[p]), plantsSorted.map(p => PLANT_COLORS[p]), rupPlantChart);
  const causes = Object.entries(byCause).sort((a, b) => b[1] - a[1]);
  const cEmpty = document.getElementById('rup-cause-empty'); if (cEmpty) cEmpty.style.display = causes.length ? 'none' : '';
  rupCauseChart = barH('rup-by-cause', causes.map(c => c[0]), causes.map(c => c[1]), causes.map(() => '#EA5F00'), rupCauseChart);
}

function fmtDateBR2(iso) { return iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : 'sem data'; }
function renderRupList(items, annual) {
  const body = document.getElementById('rup-chart-list-body');
  if (!body) return;
  body.innerHTML = items.length ? items.map(r => `<tr class="subrow">
      <td>${fmtDateBR2(r.dataOcorrencia)}</td><td>${escHtml2(r.centro)}</td><td>${escHtml2(r.tecnologia || '')}</td>
      <td><div class="model-name"><span class="mm">${escHtml2(r.modelo)} · cor ${escHtml2(r.cor)}</span><span class="dd">${escHtml2(r.descricao || '')}</span></div></td>
      <td>${escHtml2(r.causa || 'Não informada')}</td></tr>`).join('')
    : '<tr><td colspan="5" class="empty-note" style="color:var(--green);">Nenhuma ruptura com data neste período.</td></tr>';
  const cnt = document.getElementById('rup-chart-list-count'); if (cnt) cnt.textContent = `${items.length} ${items.length === 1 ? 'ocorrência' : 'ocorrências'}`;
}

/* ---------------- Volume de Produção card ---------------- */
function renderVolumeCard() {
  const snap = currentSnapshot();
  const totalEl = document.getElementById('kpi-vol-total');
  if (!snap || !totalEl) return;

  // Grand total is computed from EVERY row in the snapshot, not just the sum of the
  // 4 known plants — this guarantees it always matches the source spreadsheet's own
  // totals even if a row has an unexpected/mistyped centro value.
  const totalPlan = snap.rows.reduce((a, r) => a + (r.previaAgosto || 0), 0);
  const totalGap = snap.rows.reduce((a, r) => a + (r.paresSemana01 || 0), 0);
  const pct = totalPlan > 0 ? (totalPlan - totalGap) / totalPlan : null;

  const perPlant = PLANTS.map(p => {
    const rows = snap.rows.filter(r => r.centro === p);
    const plan = rows.reduce((a, r) => a + (r.previaAgosto || 0), 0);
    const gap = rows.reduce((a, r) => a + (r.paresSemana01 || 0), 0);
    return { p, plan, gap };
  }).sort((a, b) => b.plan - a.plan);

  totalEl.innerHTML = `${fmtInt(totalPlan)}<span class="unit"> pares</span>`;
  document.getElementById('kpi-vol-gap').textContent = `${fmtInt(totalGap)} pares indisponíveis em estoque`;
  document.getElementById('kpi-vol-pct').textContent = pct === null ? '— atendido' : `${fmtPct(pct)}% atendido`;

  const bd = document.getElementById('volume-breakdown');
  if (!bd) return;
  bd.innerHTML = '';
  perPlant.forEach(x => {
    const pctP = x.plan > 0 ? (x.plan - x.gap) / x.plan : null;
    const row = document.createElement('div');
    row.className = 'volume-row';
    row.innerHTML = `
      <span class="vp-name">${x.p} <span class="vp-count">(${fmtInt(x.plan)})</span></span>
      <div class="vp-bar-wrap"><div class="vp-bar" style="width:${pctP === null ? 0 : Math.min(pctP * 100, 100)}%;background:${farolColorHex(pctP)}"></div></div>
      <span class="vp-pct">${pctP === null ? '—' : fmtPct(pctP) + '%'}</span>`;
    bd.appendChild(row);
  });
}

/* ---------------- History ---------------- */
function renderHistory() {
  const list = document.getElementById('history-list');
  list.innerHTML = '';
  [...DATASET.snapshots].reverse().forEach(s => {
    const div = document.createElement('div');
    div.className = 'history-item';
    const cy = snapYear(s), base = new Date().getFullYear();
    const ys = [...new Set([base - 2, base - 1, base, base + 1, cy])].sort((a, b) => a - b);
    div.innerHTML = `<span class="when">${fmtStamp(s.timestamp)}</span><span class="meta">${canonicalMonthName(s.month)}/${cy} &middot; ${s.rows.length} modelos &middot; ${s.uploader || 'PCP'} &middot; ano: <select class="hist-year" title="Corrigir o ano desta carga" style="font:inherit;font-size:11px;padding:1px 4px;border:1px solid #e3e7ee;border-radius:6px;background:#fff;">${ys.map(y => `<option value="${y}"${y === cy ? ' selected' : ''}>${y}</option>`).join('')}</select></span>`;
    div.querySelector('.hist-year').onchange = ev => {
      const ny = parseInt(ev.target.value, 10);
      if (!Number.isInteger(ny) || ny === s.year) return;
      s.year = ny; s.fixAno1228 = true;
      const ys2 = yearsAvailable(); if (!ys2.includes(STATE.year)) STATE.year = ny;
      saveDataset(1, true); renderAll();
      toast(`${canonicalMonthName(s.month)} movido para ${ny}.`);
    };
    list.appendChild(div);
  });
}

/* ---------------- Upload / Update flow ---------------- */
// Normaliza texto de cabeçalho: tira acentos, NBSP/quebras de linha/espaços duplicados, caixa.
function normHeader(v) {
  return String(v === null || v === undefined ? '' : v)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u00a0\u200b\ufeff\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}
function findHeaderRow(sheetRows) {
  const lim = Math.min(sheetRows.length, 40);
  for (let i = 0; i < lim; i++) {
    const row = sheetRows[i] || [];
    if (row.some(c => normHeader(c) === 'centro')) return i;
  }
  return -1;
}
function colIndex(headerRow, matcher) {
  for (let i = 0; i < headerRow.length; i++) {
    if (matcher(normHeader(headerRow[i]))) return i;
  }
  return -1;
}
const _isPrevia = v => { const m = v.match(/^(previa|plano)\s+(\S+)/); return !!m && m[2] !== 'de'; };
// Escolhe a aba que realmente contém o cabeçalho (preferindo "disponibilidade").
function pickSheet(wb) {
  let best = null;
  wb.SheetNames.forEach(n => {
    const grid = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: null });
    const hi = findHeaderRow(grid);
    if (hi === -1) return;
    const h = grid[hi];
    let score = 1;
    if (colIndex(h, v => v.startsWith('estoque inicial previsto')) > -1) score += 2;
    if (colIndex(h, _isPrevia) > -1) score += 2;
    if (normHeader(n).includes('disponibilidade')) score += 1;
    if (!best || score > best.score) best = { name: n, grid, hi, score };
  });
  return best;
}

// Excel cells are free text — "Sim", "sim", "SIM ", etc. must all count the same way.
// A strict === 'Sim' comparison elsewhere in the app was silently dropping any
// non-exact-case entry, which is why some ruptura rows were going missing.
function normalizeRuptura(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toLowerCase();
  if (['sim', 's', 'yes', 'y'].includes(s)) return 'Sim';
  if (['não', 'nao', 'n', 'no'].includes(s)) return 'Não';
  return null;
}

function _ymd(y,m,d){ return `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`; }
function todayLocalYMD() { const d = new Date(); return _ymd(d.getFullYear(), d.getMonth() + 1, d.getDate()); }
function parseDateCell(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !isNaN(v)) {
    // SheetJS devolve a data no fuso local (com pequena imprecisão): +12h evita cair no dia anterior.
    const d = new Date(v.getTime() + 12 * 3600 * 1000);
    return _ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  if (typeof v === 'string') {
    const t = v.trim();
    const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return iso[0];
    const br = t.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/);
    if (br) { let y = +br[3]; if (y < 100) y += 2000; return _ymd(y, +br[2], +br[1]); }
    const sa = t.match(/^(\d{1,2})[\/.\-](\d{1,2})$/); // dd/mm sem ano -> ano corrente
    if (sa) return _ymd(new Date().getFullYear(), +sa[2], +sa[1]);
    return null;
  }
  if (typeof v === 'number' && v > 20000) {
    const d = new Date(Math.round((v - 25569) * 86400 * 1000)); // serial Excel, em UTC
    if (!isNaN(d)) return _ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  return null;
}

async function handleFile(file) {
  const statusEl = document.getElementById('upload-status');
  statusEl.className = 'upload-status';
  statusEl.textContent = 'Lendo arquivo…';
  try {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array', cellDates: true });
    const picked = pickSheet(wb);
    if (!picked) throw new Error('Não encontrei a linha de cabeçalho (coluna "Centro") em nenhuma aba. Abas lidas: ' + wb.SheetNames.join(', '));
    const grid = picked.grid;
    const headerIdx = picked.hi;
    const header = grid[headerIdx].map(h => String(h === null || h === undefined ? '' : h).replace(/[\u00a0\r\n]+/g, ' ').trim());

    const idxChave = colIndex(header, v => v.startsWith('chave'));
    const idxCentro = colIndex(header, v => v === 'centro');
    const idxTec = colIndex(header, v => v === 'tecnologia');
    const idxModelo = colIndex(header, v => v === 'modelo');
    const idxDesc = colIndex(header, v => v.startsWith('descricao modelo'));
    const idxCor = colIndex(header, v => v === 'cor');
    const idxColecao = colIndex(header, v => v === 'colecao');
    const idxMptipo = colIndex(header, v => v.startsWith('mp comum') || v.startsWith('mp especifica'));
    const idxEstoque = colIndex(header, v => v.startsWith('estoque inicial previsto') || v.startsWith('estoque inicial'));
    // The monthly target-plan column has been named "Previa <mês>" in some weekly
    // files and "Plano <mês>" in others — accept both, but never match the unrelated
    // "Plano de Produção" column (reject if the word right after is "de").
    const idxPrevia = colIndex(header, _isPrevia);
    const idxPercentual = colIndex(header, v => v.startsWith('percentual mp'));
    const idxRuptura = colIndex(header, v => v.startsWith('ruptura'));
    const idxCausa = colIndex(header, v => v === 'causa' || v.startsWith('causa'));
    const idxParesSemana = colIndex(header, v => v.startsWith('pares semana'));
    let idxDataOcorrencia = colIndex(header, v => v.startsWith('data') && (v.includes('ruptura') || v.includes('ocorr')));
    if (idxDataOcorrencia === -1) idxDataOcorrencia = colIndex(header, v => v.startsWith('data') || v === 'dt ruptura');

    if (idxCentro === -1 || idxEstoque === -1 || idxPrevia === -1) {
      const faltam = [idxCentro === -1 && 'Centro', idxEstoque === -1 && 'Estoque Inicial Previsto', idxPrevia === -1 && 'Prévia/Plano <mês>'].filter(Boolean);
      throw new Error('Colunas não encontradas na aba "' + picked.name + '": ' + faltam.join(', ') + '. Cabeçalhos lidos: ' + header.filter(Boolean).slice(0, 25).join(' | '));
    }

    // Detecção por CONTEÚDO: se o título da coluna de data não foi reconhecido (ou a coluna lida não traz
    // nenhuma data nas linhas com ruptura "Sim"), procura a coluna cujas células "Sim" parecem datas.
    const isDateLike = v => (v instanceof Date && !isNaN(v)) ||
      (typeof v === 'string' && /^\s*\d{1,2}[\/.\-]\d{1,2}([\/.\-]\d{2,4})?/.test(v)) ||
      (typeof v === 'number' && v > 45000 && v < 48000 && idxRuptura > -1);
    if (idxRuptura > -1) {
      const simGrid = [];
      for (let i = headerIdx + 1; i < grid.length; i++) { const r = grid[i]; if (r && normalizeRuptura(r[idxRuptura]) === 'Sim') simGrid.push(r); }
      const hits = c => simGrid.filter(r => c >= 0 && isDateLike(r[c]) && parseDateCell(r[c])).length;
      if (simGrid.length && hits(idxDataOcorrencia) === 0) {
        let best = -1, bestHits = 0;
        for (let c = 0; c < header.length; c++) {
          if (c === idxRuptura || c === idxCausa || c === idxChave || c === idxCentro) continue;
          const h = hits(c);
          if (h > bestHits) { best = c; bestHits = h; }
        }
        if (best > -1 && bestHits >= Math.ceil(simGrid.length / 2)) idxDataOcorrencia = best;
      }
    }

    let month = 'Mês';
    const previaHeaderText = header[idxPrevia] || '';
    const m = normHeader(previaHeaderText).match(/(?:previa|plano)\s+(\S+)/);
    if (m) month = canonicalMonthName(m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase());

    const prevSnap = DATASET.snapshots[DATASET.snapshots.length - 1];
    const prevByChave = {};
    if (prevSnap) prevSnap.rows.forEach(r => { prevByChave[r.chave] = r; });

    const rows = [];
    for (let i = headerIdx + 1; i < grid.length; i++) {
      const r = grid[i];
      if (!r) continue;
      const centro = r[idxCentro];
      if (!centro) continue;
      const chave = idxChave > -1 ? r[idxChave] : `${centro}${r[idxModelo]}${r[idxCor]}`;
      const row = {
        chave: String(chave),
        centro: String(centro).trim().toUpperCase(),
        tecnologia: idxTec > -1 ? r[idxTec] : null,
        modelo: idxModelo > -1 ? r[idxModelo] : null,
        descricao: idxDesc > -1 ? r[idxDesc] : null,
        cor: idxCor > -1 ? r[idxCor] : null,
        colecao: idxColecao > -1 ? r[idxColecao] : null,
        mptipo: idxMptipo > -1 ? r[idxMptipo] : null,
        estoqueInicial: idxEstoque > -1 ? Number(r[idxEstoque]) || 0 : 0,
        previaAgosto: idxPrevia > -1 ? Number(r[idxPrevia]) || 0 : 0,
        percentual: null,
        ruptura: idxRuptura > -1 ? normalizeRuptura(r[idxRuptura]) : null,
        causa: idxCausa > -1 ? (r[idxCausa] || null) : null,
        paresSemana01: idxParesSemana > -1 ? (Number(r[idxParesSemana]) || 0) : 0,
        dataOcorrencia: idxDataOcorrencia > -1 ? parseDateCell(r[idxDataOcorrencia]) : null
      };
      row.percentual = (idxPercentual > -1 && typeof r[idxPercentual] === 'number') ? r[idxPercentual] : computePercentual(row);

      // The spreadsheet is now the source of truth for Ruptura/Causa/Data — a blank
      // "Ruptura?" cell means "no rupture this week", full stop. We do NOT carry the
      // previous week's "Sim" forward anymore, otherwise a resolved item stays stuck
      // as a rupture forever just because the cell was left blank instead of "Não".
      // The only thing we still backfill is causa/data when the file marks "Sim" but
      // simply forgot to fill those two specific cells that same week.
      if (row.ruptura === 'Sim' && prevByChave[row.chave]) {
        if (!row.causa && prevByChave[row.chave].causa) row.causa = prevByChave[row.chave].causa;
        if (!row.dataOcorrencia && prevByChave[row.chave].dataOcorrencia && !prevByChave[row.chave].dataAuto) row.dataOcorrencia = prevByChave[row.chave].dataOcorrencia;
      }
      // guard against duplicate "Chave" rows within the same file — keep the first
      // occurrence and skip the rest so a spreadsheet mistake never double-counts totals.
      if (rows.some(existing => existing.chave === row.chave)) continue;
      rows.push(row);
    }

    if (!rows.length) throw new Error('Nenhuma linha de dados foi encontrada abaixo do cabeçalho.');

    // week-over-week diff, purely informational — helps confirm the update looks right
    let diffMsg = '';
    if (prevSnap) {
      const newChaves = new Set(rows.map(r => r.chave));
      const oldChaves = new Set(prevSnap.rows.map(r => r.chave));
      const added = [...newChaves].filter(c => !oldChaves.has(c)).length;
      const removed = [...oldChaves].filter(c => !newChaves.has(c)).length;
      diffMsg = ` (${added} novos, ${removed} removidos vs. última carga de ${prevSnap.rows.length})`;
    }

    const uploaderName = document.getElementById('uploader-name').value.trim();
    const snapshot = {
      id: 'snap-' + Date.now(),
      month,
      year: (parseInt((document.getElementById('upload-year') || {}).value, 10) || inferYear(month)),
      fixDatas1228: true, fixAno1228: true,
      timestamp: nowStamp(),
      uploader: uploaderName || 'PCP',
      rows
    };
    DATASET.snapshots.push(snapshot);
    await saveDataset();

    statusEl.className = 'upload-status ok';
    const simRows = rows.filter(r => r.ruptura === 'Sim');
    const comData = simRows.filter(r => r.dataOcorrencia).length;
    const colData = idxDataOcorrencia > -1 ? (header[idxDataOcorrencia] ? `coluna "${header[idxDataOcorrencia]}"` : 'coluna sem título, detectada pelo conteúdo') : 'coluna de data NÃO encontrada';
    const diag = simRows.length ? ` Rupturas "Sim": ${simRows.length} · com data lida (${colData}): ${comData}.` : '';
    statusEl.textContent = `Pronto! ${rows.length} modelos carregados para ${month}${diffMsg}.${diag}`;
    if (simRows.length && comData < simRows.length) {
      statusEl.textContent += ` ⚠ ${simRows.length - comData} ruptura(s) SEM DATA na planilha carregada: elas não aparecem no gráfico. Preencha a coluna "Data da ruptura" (uma data por linha com "Sim") e suba o arquivo de novo.`;
      statusEl.style.color = '#b45309';
    } else statusEl.style.color = '';
    STATE.month = month;
    STATE.year = snapshot.year;
    STATE.rupYear = null; STATE.rupMonth = null;
    renderAll();
    toast('Dados atualizados com sucesso.');
    const cta = document.getElementById('post-upload-cta');
    if (cta) {
      cta.style.display = 'block';
      cta.innerHTML = `
        <div style="background:#eef4ff;border:1px solid #c2cef8;border-radius:10px;padding:12px 14px;">
          <p style="margin:0 0 8px;font-size:12.5px;color:#1e3a8a;line-height:1.5;">
            <b>Falta um passo:</b> pra quem receber o link enxergar esses dados, baixe o dados.json, coloque na pasta do site e publique a pasta de novo.
          </p>
          <button class="btn primary" id="btn-cta-export-site" style="font-size:12.5px;padding:8px 14px;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 15V3m0 0L7 8m5-5l5 5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>
            Baixar dados.json agora
          </button>
        </div>`;
      const ctaBtn = document.getElementById('btn-cta-export-site');
      if (ctaBtn) ctaBtn.onclick = exportPublishedData;
    }
  } catch (err) {
    console.error(err);
    statusEl.className = 'upload-status err';
    statusEl.textContent = 'Erro: ' + err.message;
  }
}

/* ---------------- Modal / events ---------------- */
function openModal() {
  document.getElementById('modal').classList.add('show');
  document.getElementById('upload-status').textContent = '';
  document.getElementById('upload-status').className = 'upload-status';
  const cta = document.getElementById('post-upload-cta');
  if (cta) { cta.style.display = 'none'; cta.innerHTML = ''; }
}
function closeModal() {
  document.getElementById('modal').classList.remove('show');
}

function bindEvents() {
  document.getElementById('btn-update').onclick = openModal;
  document.getElementById('btn-cancel-modal').onclick = closeModal;
  document.getElementById('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });

  const dz = document.getElementById('dropzone');
  const fi = document.getElementById('file-input');
  dz.onclick = () => fi.click();
  fi.onchange = () => { if (fi.files[0]) handleFile(fi.files[0]); };
  ['dragenter', 'dragover'].forEach(evt => dz.addEventListener(evt, e => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(evt => dz.addEventListener(evt, e => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', e => { if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });

  document.getElementById('btn-mobile').onclick = () => {
    const app = document.getElementById('app');
    app.classList.toggle('mobile-preview');
    const btn = document.getElementById('btn-mobile');
    const isMobile = app.classList.contains('mobile-preview');
    btn.innerHTML = isMobile
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="13" rx="1"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg> Versão PC'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="7" y="2" width="10" height="20" rx="2"/><line x1="11" y1="18" x2="13" y2="18"/></svg> Versão mobile';
  };
  document.getElementById('btn-share').onclick = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast('Link copiado! Já pode colar no e-mail ou chat.');
    } catch (e) {
      toast('Não foi possível copiar automaticamente. Link: ' + window.location.href);
    }
  };
  document.getElementById('btn-pdf').onclick = () => {
    toast('Abrindo impressão — escolha "Salvar como PDF" no destino.');
    setTimeout(() => window.print(), 300);
  };
  document.getElementById('tech-select').onchange = (e) => { STATE.tech = e.target.value; renderAll(); };

  bindCollapseToggle('btn-toggle-mp-table', 'mp-table-wrap', 'tecnologias');
  bindCollapseToggle('btn-toggle-rup-table', 'rup-table-wrap', 'ocorrências', true);
  bindCollapseToggle('btn-toggle-history', 'history-list-wrap', 'histórico', true);
  bindCollapseToggle('btn-toggle-rup-chart-list', 'rup-chart-list-wrap', 'lista de ocorrências', true);
  bindCollapseToggle('btn-toggle-disp-list', 'disp-list-wrap', 'lista de modelos', true);
  const upy = document.getElementById('upload-year');
  if (upy) { const cy = new Date().getFullYear(); fillSelect(upy, [['', 'Automático (pelo mês da planilha)'], ...[cy - 1, cy, cy + 1].map(y => [String(y), String(y)])], ''); }

  document.getElementById('btn-export-site').onclick = exportPublishedData;
  document.getElementById('btn-export-backup').onclick = exportBackup;
  const backupInput = document.getElementById('backup-file-input');
  document.getElementById('btn-import-backup').onclick = () => backupInput.click();
  backupInput.onchange = () => { if (backupInput.files[0]) importBackup(backupInput.files[0]); };
}

// Downloads dados.json — the file that carries the data everyone sees. Put it in the
// site folder (next to index.html), replacing the old one, and publish the whole folder.
function exportPublishedData() {
  try {
    const payload = { publishedAt: Date.now(), snapshots: DATASET.snapshots };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'dados.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('dados.json baixado! Coloque na pasta do site (junto do index.html) e publique a pasta inteira no Vercel.');
  } catch (e) {
    console.error(e);
    toast('Não foi possível gerar o dados.json.');
  }
}

function exportBackup() {
  try {
    const blob = new Blob([JSON.stringify(DATASET, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `backup-farol-mp-ruptura-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('Backup baixado. Guarde este arquivo — ele restaura todos os apontamentos de ruptura.');
  } catch (e) {
    console.error(e);
    toast('Não foi possível gerar o backup.');
  }
}

async function importBackup(file) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || !Array.isArray(parsed.snapshots) || !parsed.snapshots.length) {
      throw new Error('Arquivo de backup inválido — formato inesperado.');
    }
    DATASET = parsed;
    await saveDataset();
    normalizeDataset(DATASET);
    STATE.year = yearsAvailable().slice(-1)[0];
    STATE.month = DATASET.snapshots.filter(x => snapYear(x) === STATE.year).slice(-1)[0].month;
    renderAll();
    toast('Backup restaurado com sucesso.');
  } catch (e) {
    console.error(e);
    toast('Erro ao restaurar backup: ' + e.message);
  }
}

function bindCollapseToggle(btnId, wrapId, noun, startCollapsed) {
  const btn = document.getElementById(btnId);
  const wrap = document.getElementById(wrapId);
  if (!btn || !wrap) return;
  const applyState = (hiddenNow) => {
    wrap.style.display = hiddenNow ? 'none' : '';
    btn.innerHTML = hiddenNow
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="6 9 12 15 18 9"/></svg> Mostrar ${noun}`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="18 15 12 9 6 15"/></svg> Ocultar ${noun}`;
  };
  if (startCollapsed) applyState(true);
  btn.onclick = () => {
    const hiddenNow = wrap.style.display !== 'none';
    applyState(hiddenNow);
  };
}

init();

