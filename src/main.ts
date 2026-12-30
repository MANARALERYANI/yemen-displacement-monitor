import './styles.css';
import { Deck, MapView, WebMercatorViewport, FlyToInterpolator } from '@deck.gl/core';
import { GeoJsonLayer, ArcLayer, IconLayer } from '@deck.gl/layers';
import type { AppData, CountryPayload, Arc, AggGov, AggDist } from './types';
import {
  loadData, aggGov, aggDist, selectedWeekIdxs, readTokens, makeScale, fmt, fmtK,
} from './data';
import { trendSVG, barsSVG } from './charts';
import { sankeySVG } from './sankey';

// ------------------------------- state -------------------------------------
interface State { country: string; period: number; level: 'gov' | 'dist'; selGov: string | null; hoverFlow: string | null; }
const state: State = { country: '', period: 0, level: 'gov', selGov: null, hoverFlow: null };

const flowKey = (a: Arc) => a.oPc + '' + a.dPc;
// Flow → cumulative (0). Stock → latest round (last index), never summed across rounds.
const defaultPeriod = (c: CountryPayload) => (c.metric_type === 'stock' ? c.weeks.length - 1 : 0);

// Stable neighbour FeatureCollections (per country+gov) so hover-driven layer
// rebuilds keep the same data reference and deck.gl skips re-parsing.
const neighborCache = new Map<string, any>();
function neighborsFor(G: string) {
  const key = C.iso + ':' + G;
  let fc = neighborCache.get(key);
  if (!fc) { fc = { type: 'FeatureCollection', features: C.geo.features.filter((f) => f.properties.pc !== G) }; neighborCache.set(key, fc); }
  return fc;
}
// Arrowhead bearing: east = 0°, north = 90°, CCW positive (matches IconLayer getAngle
// on a north-up map). Longitude scaled by cos(lat) so the angle reads true on screen.
function bearing(o: [number, number], d: [number, number]): number {
  const mid = ((o[1] + d[1]) / 2) * Math.PI / 180;
  return Math.atan2(d[1] - o[1], (d[0] - o[0]) * Math.cos(mid)) * 180 / Math.PI;
}
// A white arrowhead (tip at east), used as an alpha mask so getColor tints it.
const ARROW_ICON =
  'data:image/svg+xml;base64,' + btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">' +
    '<path d="M6 16 L60 32 L6 48 L20 32 Z" fill="#fff"/></svg>');
const ARROW_MAP = { arrow: { x: 0, y: 0, width: 64, height: 64, anchorX: 60, anchorY: 32, mask: true } };

// A circular (loop) arrow — used for "within the same area" movement, tinted per origin.
const LOOP_ICON =
  'data:image/svg+xml;base64,' + btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">' +
    '<path d="M46 18 A20 20 0 1 0 52 34" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round"/>' +
    '<path d="M40 12 L49 16 L44 25 Z" fill="#fff"/></svg>');
const LOOP_MAP = { loop: { x: 0, y: 0, width: 64, height: 64, anchorX: 32, anchorY: 32, mask: true } };

// Categorical colours keyed by ORIGIN, shared by the map arcs and the Sankey ribbons.
const ORIGIN_PALETTE: [number, number, number][] = [
  [226, 35, 26], [242, 106, 33], [233, 168, 0], [0, 131, 61], [28, 171, 226], [55, 78, 162],
  [150, 26, 73], [122, 81, 149], [0, 150, 150], [106, 142, 47], [201, 79, 140], [90, 100, 110],
  [180, 95, 6], [46, 139, 87], [70, 130, 180],
];
let originColors: Record<string, [number, number, number]> = {};
function computeOriginColors(origins: string[]) {
  const uniq = [...new Set(origins)].sort();
  originColors = {};
  uniq.forEach((o, i) => { originColors[o] = ORIGIN_PALETTE[i % ORIGIN_PALETTE.length]; });
}
const originColor = (pc: string): [number, number, number] => originColors[pc] || tokens.accent;
const rgbCss = (c: [number, number, number]) => `rgb(${c[0]},${c[1]},${c[2]})`;

let DATA: AppData;
let C: CountryPayload;                 // current country payload
let curGov: AggGov | null = null;      // aggregation for the current selection (gov view)
let curDist: AggDist | null = null;    // ... or district view
let tokens = readTokens();
let viewState: any = { longitude: 47, latitude: 15.5, zoom: 5, pitch: 0, bearing: 0 };
let deck: Deck<any>;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const rgba = (c: [number, number, number], a = 255): [number, number, number, number] => [c[0], c[1], c[2], a];

// ------------------------------- boot --------------------------------------
init().catch((e) => {
  console.error(e);
  $('nowebgl').textContent = 'Failed to load data. ' + e.message;
  $('nowebgl').hidden = false;
});

async function init() {
  DATA = await loadData();
  const names = Object.keys(DATA.countries);
  state.country = (DATA.default && names.includes(DATA.default)) ? DATA.default : names[0];
  C = DATA.countries[state.country];
  state.period = defaultPeriod(C);

  buildCountrySelector(names);
  buildThemeToggle();
  $('backBtn').addEventListener('click', () => { state.level = 'gov'; state.selGov = null; fitCountry(); render(); });

  if (!setupDeck()) return;              // WebGL check
  fitCountry(true);
  render();
  window.addEventListener('resize', () => { deck.setProps({}); updateLabels(); });
}

// ---------------------------- deck.gl setup --------------------------------
function setupDeck(): boolean {
  try {
    deck = new Deck({
      canvas: 'deck',
      views: [new MapView({ repeat: false })],
      viewState,
      controller: { dragRotate: false, touchRotate: false },
      parameters: { cullMode: 'none' },
      onViewStateChange: ({ viewState: vs }: any) => { viewState = vs; deck.setProps({ viewState }); updateLabels(); },
      onLoad: () => { if (state.level === 'gov' && !state.selGov) fitCountry(false); updateLabels(); },
      onHover: onHover,
      onClick: onClick,
      layers: [],
    });
    return true;
  } catch (e) {
    console.error(e);
    $('nowebgl').hidden = false;
    return false;
  }
}

// ------------------------------- view fit ----------------------------------
function bboxOf(fc: { features: any[] }): [number, number, number, number] {
  let mnx = 180, mny = 90, mxx = -180, mxy = -90;
  const walk = (co: any) => {
    if (typeof co[0] === 'number') { mnx = Math.min(mnx, co[0]); mxx = Math.max(mxx, co[0]); mny = Math.min(mny, co[1]); mxy = Math.max(mxy, co[1]); }
    else co.forEach(walk);
  };
  fc.features.forEach((f) => walk(f.geometry.coordinates));
  return [mnx, mny, mxx, mxy];
}

function fitBounds(b: [number, number, number, number], animate: boolean, pad = 40) {
  const el = $('map'); const w = el.clientWidth || 800, h = el.clientHeight || 600;
  const vp = new WebMercatorViewport({ width: w, height: h });
  const { longitude, latitude, zoom } = vp.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: pad });
  viewState = {
    longitude, latitude, zoom: Math.min(zoom, 9), pitch: 0, bearing: 0,
    transitionDuration: animate ? 750 : 0,
    transitionInterpolator: animate ? new FlyToInterpolator({ speed: 1.6 }) : undefined,
  };
  deck?.setProps({ viewState });
  requestAnimationFrame(updateLabels);
}
const fitCountry = (animate = false) => fitBounds(bboxOf(C.geo), animate, 18);
function fitGov(g: string, animate = true) {
  const bb = C.dbbox?.[g];
  if (bb) { const [x0, y0, x1, y1] = bb; const dx = (x1 - x0) * 0.15, dy = (y1 - y0) * 0.15; fitBounds([x0 - dx, y0 - dy, x1 + dx, y1 + dy], animate, 30); }
}

// ------------------------------- render ------------------------------------
function render() {
  C = DATA.countries[state.country];
  tokens = readTokens();
  const idxs = selectedWeekIdxs(C, state.period);
  const selSet = new Set(idxs);

  const layers: any[] = [];
  if (state.level === 'gov') layers.push(...govLayers(idxs));
  else layers.push(...distLayers(idxs));
  deck.setProps({ layers });

  updatePanels(idxs, selSet);
  updateChrome();
  updateLabels();
}

// A flow is dimmed when another flow is being hovered in the side list.
const dimmed = (a: Arc) => state.hoverFlow != null && flowKey(a) !== state.hoverFlow;
const emph = (a: Arc) => state.hoverFlow === flowKey(a);

// Build the arc + arrowhead pair for a set of flows (shared by gov & dist views).
// Arcs are coloured by ORIGIN and drawn with a pronounced bend (getHeight).
function flowVisual(idBase: string, arcs: Arc[], maxV: number, srcA: number, height: number) {
  const w = (v: number) => 1.6 + Math.sqrt(v / maxV) * 7;
  const arcAlpha = (a: Arc, base: number) => (dimmed(a) ? Math.round(base * 0.16) : base);
  const headSize = (a: Arc) => (emph(a) ? 1.35 : 1) * (13 + Math.sqrt(a.v / maxV) * 16);
  // Bendier for short hops, a touch flatter for long sweeps — reads well at country scale.
  const heightFn = (a: Arc) => {
    const dx = a.d[0] - a.o[0], dy = a.d[1] - a.o[1];
    const dist = Math.sqrt(dx * dx + dy * dy);
    return height * (dist < 2 ? 1.5 : dist > 6 ? 0.8 : 1);
  };
  return [
    new ArcLayer({
      id: idBase + '-arc', data: arcs, pickable: true, parameters: { depthTest: false },
      getSourcePosition: (d: Arc) => d.o, getTargetPosition: (d: Arc) => d.d,
      getSourceColor: (d: Arc) => rgba(originColor(d.oPc), arcAlpha(d, Math.round(srcA * 0.65))),
      getTargetColor: (d: Arc) => rgba(originColor(d.oPc), arcAlpha(d, 245)),
      getWidth: (d: Arc) => (emph(d) ? 1.6 : 1) * w(d.v), widthUnits: 'pixels',
      widthMinPixels: 1.3, getHeight: heightFn, greatCircle: false,
      updateTriggers: { getWidth: [maxV, state.hoverFlow], getSourceColor: [state.hoverFlow, originColors, tokens], getTargetColor: [state.hoverFlow, originColors, tokens], getHeight: [height] },
    }),
    new IconLayer({
      id: idBase + '-head', data: arcs, pickable: true, parameters: { depthTest: false },
      getPosition: (d: Arc) => d.d, getIcon: () => 'arrow',
      iconAtlas: ARROW_ICON, iconMapping: ARROW_MAP as any,
      sizeUnits: 'pixels', getSize: (d: Arc) => headSize(d), sizeScale: 1,
      getAngle: (d: Arc) => bearing(d.o, d.d),
      getColor: (d: Arc) => rgba(originColor(d.oPc), dimmed(d) ? 45 : 255),
      billboard: true,
      updateTriggers: { getSize: [maxV, state.hoverFlow], getColor: [state.hoverFlow, originColors, tokens], getAngle: [] },
    }),
  ];
}

// Loop-arrow layer for within-same-area movement (replaces the plain bubble).
function loopLayer(id: string, items: { oPc: string; pos: [number, number]; v: number }[], maxV: number) {
  return new IconLayer({
    id, data: items, pickable: false, parameters: { depthTest: false },
    getPosition: (d: any) => d.pos, getIcon: () => 'loop',
    iconAtlas: LOOP_ICON, iconMapping: LOOP_MAP as any,
    sizeUnits: 'pixels', getSize: (d: any) => 13 + Math.sqrt(d.v / maxV) * 22,
    getColor: (d: any) => rgba(originColor(d.oPc), 235), billboard: true,
    updateTriggers: { getSize: [maxV], getColor: [originColors] },
  });
}

// ---- gov-level layers ----
function govLayers(idxs: number[]) {
  const A = aggGov(C, idxs); curGov = A; curDist = null;
  const maxDest = Math.max(1, ...Object.values(A.dest));
  const scale = makeScale(maxDest, tokens.ramp);
  const topFlows = A.flows.slice(0, 20);   // draw more arcs so mid-tail dests (e.g. Hadramawt) show
  const maxFlow = Math.max(1, ...topFlows.map((f) => f.v));
  const internArr = Object.entries(A.intern).map(([pc, v]) => {
    const g = C.gov[pc]; return g?.lon ? { oPc: pc, pos: [g.lon, g.lat!] as [number, number], v } : null;
  }).filter(Boolean) as any[];
  const maxIntern = Math.max(1, ...internArr.map((d) => d.v));
  computeOriginColors([...topFlows.map((f) => f.oPc), ...internArr.map((d) => d.oPc)]);

  return [
    new GeoJsonLayer({
      id: 'gov-choropleth', data: C.geo, pickable: true, stroked: true, filled: true, autoHighlight: true,
      highlightColor: [255, 255, 255, 40],
      getFillColor: (f: any) => rgba(scale(A.dest[f.properties.pc] || 0), 230),
      getLineColor: rgba(tokens.stroke, 235), lineWidthUnits: 'pixels', getLineWidth: 1.2,
      updateTriggers: { getFillColor: [state.country, state.period, tokens] },
    }),
    ...flowVisual('gov', topFlows, maxFlow, 100, 0.5),
    loopLayer('gov-loop', internArr, maxIntern),   // drawn on top so it's not hidden by arcs
  ];
}

// ---- district-level layers ----
function distLayers(idxs: number[]) {
  const G = state.selGov!;
  const A = aggDist(C, idxs, G); curDist = A; curGov = null;
  const dgeo = C.dgeo?.[G] || { type: 'FeatureCollection', features: [] };
  const maxDest = Math.max(1, ...Object.values(A.dest));
  const scale = makeScale(maxDest, tokens.ramp);
  const intern = A.intern.slice(0, 16);
  const maxIntern = Math.max(1, ...intern.map((a) => a.v), ...Object.values(A.internBubble));
  const inflow = A.inflow.slice(0, 6);
  const maxInflow = Math.max(1, ...inflow.map((a) => a.v));

  const internBub = Object.entries(A.internBubble).map(([pc, v]) => {
    const d = C.dcent?.[pc]; return d ? { oPc: pc, pos: [d.lon, d.lat] as [number, number], v } : null;
  }).filter(Boolean) as any[];
  computeOriginColors([...inflow.map((a) => a.oPc), ...intern.map((a) => a.oPc), ...internBub.map((d) => d.oPc)]);

  const neighbors = neighborsFor(G);

  return [
    // Surrounding governorates kept for context (gov outline only, no districts).
    new GeoJsonLayer({
      id: 'dist-neighbors', data: neighbors, pickable: true, stroked: true, filled: true, autoHighlight: true,
      highlightColor: [28, 171, 226, 45],
      getFillColor: rgba(tokens.land, 150), getLineColor: rgba(tokens.stroke, 200),
      lineWidthUnits: 'pixels', getLineWidth: 1,
    }),
    new GeoJsonLayer({
      id: 'dist-choropleth', data: dgeo, pickable: true, stroked: true, filled: true, autoHighlight: true,
      highlightColor: [255, 255, 255, 40],
      getFillColor: (f: any) => rgba(scale(A.dest[f.properties.pc] || 0), 235),
      getLineColor: rgba(tokens.stroke, 245), lineWidthUnits: 'pixels', getLineWidth: 1.1,
      updateTriggers: { getFillColor: [G, state.period, tokens] },
    }),
    ...flowVisual('dist-in', inflow, maxInflow, 60, 0.7),       // external inflow (from other govs)
    ...flowVisual('dist', intern, maxIntern, 100, 0.42),        // internal district movement
    loopLayer('dist-loop', internBub, maxIntern),              // on top
  ];
}

// ------------------------------ interactions -------------------------------
const FLOW_IDS = {
  gov: ['gov-arc', 'gov-head'],
  dist: ['dist-in-arc', 'dist-in-head', 'dist-arc', 'dist-head'],
};
function onHover(info: any) {
  const tip = $('tip');
  const x = info.x, y = info.y;
  const setHover = (k: string | null) => { if (k !== state.hoverFlow) { state.hoverFlow = k; refreshFlowLayers(); syncSankeyEmph(); } };
  if (x == null) { setHover(null); tip.classList.remove('on'); tip.setAttribute('aria-hidden', 'true'); return; }

  // Lines get priority with a tolerance: a flow within ~8px of the cursor wins over the
  // area beneath it. Only genuinely line-free ground reports the area total.
  const flowHit = deck.pickObject({ x, y, radius: 8, layerIds: FLOW_IDS[state.level] });
  let html = '';
  if (flowHit?.object) {
    setHover(flowKey(flowHit.object as Arc));
    html = flowTip(flowHit.object as Arc);
  } else {
    setHover(null);
    const o = info.object; const id: string | undefined = info.layer?.id;
    if (o && id === 'dist-neighbors') html = `<b>${o.properties.name}</b><div class="tip-hint">click to view its districts →</div>`;
    else if (o?.properties) html = tipHTML(info);
  }
  if (!html) { tip.classList.remove('on'); tip.setAttribute('aria-hidden', 'true'); return; }
  tip.innerHTML = html;
  tip.classList.add('on'); tip.setAttribute('aria-hidden', 'false');
  const pad = 14; tip.style.left = Math.min(x + pad, window.innerWidth - 264) + 'px';
  tip.style.top = Math.min(y + pad, window.innerHeight - 110) + 'px';
}

// Tooltip for a hovered flow line/arrowhead.
function flowTip(o: Arc): string {
  const nameOf = (p: string) => C.gov[p]?.name || C.dcent?.[p]?.name || p;
  const ppl = C.hh_to_people > 1 ? ` · ~${fmtK(o.v * C.hh_to_people)} people` : '';
  return `<b>${nameOf(o.oPc)} → ${nameOf(o.dPc)}</b><div class="tip-big"><span class="tv">${fmt(o.v)}</span> ${C.unit} moved${ppl}</div>`;
}

// Map hover is deterministic: only the choropleth is pickable, so a hover always
// describes ONE area — its arrivals, within-area moves, and where people came from.
// (Individual flows are read in the "Top movements" list, not by hovering the map.)
function tipHTML(info: any): string {
  const o = info.object; if (!o?.properties) return '';
  const pc = o.properties.pc, nm = o.properties.name;
  const unit = C.unit;
  const people = (v: number) => C.hh_to_people > 1 ? ` · ~${fmtK(v * C.hh_to_people)} people` : '';
  const nameOf = (p: string) => C.gov[p]?.name || C.dcent?.[p]?.name || p;

  let arrivals = 0, within = 0, origins: Arc[] = [];
  if (state.level === 'gov' && curGov) {
    arrivals = curGov.dest[pc] || 0; within = curGov.intern[pc] || 0;
    origins = curGov.flows.filter((f) => f.dPc === pc).slice(0, 3);
  } else if (curDist) {
    arrivals = curDist.dest[pc] || 0; within = curDist.internBubble[pc] || 0;
    origins = [...curDist.inflow.filter((f) => f.dPc === pc), ...curDist.intern.filter((f) => f.dPc === pc)]
      .sort((a, b) => b.v - a.v).slice(0, 3);
  }

  const src = origins.length
    ? `<div class="tip-sec">Top origins</div>` + origins.map((f) =>
      `<div class="tip-row"><span>${nameOf(f.oPc)}</span><b>${fmtK(f.v)}</b></div>`).join('')
    : '';
  const withinLine = within > 0 ? `<div class="tip-row"><span>within same area</span><b>${fmtK(within)}</b></div>` : '';
  const drill = state.level === 'gov' && C.dgeo?.[pc] ? `<div class="tip-hint">click to drill into districts →</div>` : '';
  return `<b>${nm}</b><div class="tip-big"><span class="tv">${fmt(arrivals)}</span> ${unit} arrived${people(arrivals)}</div>${withinLine}${src}${drill}`;
}

function onClick(info: any) {
  const id: string | undefined = info.layer?.id;
  // Clicking a surrounding governorate while drilled → switch the drill to it.
  if (state.level === 'dist' && id === 'dist-neighbors') {
    const pc = info.object?.properties?.pc;
    if (pc && C.dgeo?.[pc]) { state.selGov = pc; fitGov(pc); render(); }
    return;
  }
  if (state.level !== 'gov') return;
  // Prefer the clicked polygon; if an arc intercepted the pick, re-pick the choropleth
  // underneath so governorates under dense flow arcs still drill.
  let pc: string | undefined = info.object?.properties?.pc;
  if (!pc && info.x != null) {
    const hit = deck.pickObject({ x: info.x, y: info.y, radius: 3, layerIds: ['gov-choropleth'] });
    pc = (hit?.object as any)?.properties?.pc;
  }
  if (pc && C.dgeo?.[pc]) { state.level = 'dist'; state.selGov = pc; fitGov(pc); render(); }
}

// ------------------------------- panels ------------------------------------
function updatePanels(_idxs: number[], selSet: Set<number>) {
  const people = C.hh_to_people;
  const nameGov = (pc: string) => C.gov[pc]?.name || pc;
  const nameDist = (pc: string) => C.dcent?.[pc]?.name || pc;
  let total: number, conflict: number, areasActive: number;
  let barItems: { name: string; value: number }[];
  let flowPairs: { oName: string; dName: string; v: number; key: string; oPc: string }[];

  if (state.level === 'gov' && curGov) {
    const A = curGov;
    total = A.total;
    conflict = Object.entries(A.reasons).filter(([k]) => /conflict/i.test(k)).reduce((s, [, v]) => s + v, 0);
    barItems = Object.entries(A.dest).map(([pc, v]) => ({ name: nameGov(pc), value: v }));
    areasActive = barItems.filter((d) => d.value > 0).length;
    flowPairs = [
      ...A.flows.map((f) => ({ oName: nameGov(f.oPc), dName: nameGov(f.dPc), v: f.v, key: f.oPc + '' + f.dPc, oPc: f.oPc })),
      // self-loops (e.g. Taiz → Taiz) shown too, per request
      ...Object.entries(A.intern).map(([pc, v]) => ({ oName: nameGov(pc), dName: nameGov(pc), v, key: pc + '' + pc, oPc: pc })),
    ];
  } else {
    const A = curDist!;
    total = A.total; conflict = 0;
    barItems = Object.entries(A.dest).map(([pc, v]) => ({ name: nameDist(pc), value: v }));
    areasActive = barItems.filter((d) => d.value > 0).length;
    flowPairs = [
      ...A.intern.map((f) => ({ oName: nameDist(f.oPc), dName: nameDist(f.dPc), v: f.v, key: f.oPc + '' + f.dPc, oPc: f.oPc })),
      ...Object.entries(A.internBubble).map(([pc, v]) => ({ oName: nameDist(pc), dName: nameDist(pc), v, key: pc + '' + pc, oPc: pc })),
    ];
  }

  const flowWord = C.metric_type === 'flow' ? 'displaced' : 'IDPs (present)';
  const kpis = [
    { v: fmtK(total), n: `${flowWord} · ${C.unit}`, cls: 'cyan' },
    { v: `~${fmtK(total * people)}`, n: 'indicative people', cls: 'accent' },
    ...(state.level === 'gov' && conflict > 0 ? [{ v: `${Math.round(conflict / Math.max(1, total) * 100)}%`, n: 'conflict-driven', cls: 'red' }] : []),
    { v: String(areasActive), n: state.level === 'gov' ? 'areas with arrivals' : 'districts with arrivals', cls: '' },
  ];
  $('kpis').innerHTML = kpis.map((k) => `<div class="kpi ${k.cls}"><div class="v">${k.v}</div><div class="n">${k.n}</div></div>`).join('');

  // Top movements Sankey (from → to) — coloured by origin, hovering a link highlights the map.
  $('flows').innerHTML = sankeySVG(flowPairs, C.unit, people, (oPc) => rgbCss(originColor(oPc)));
  wireFlowHover();

  $('trend').innerHTML = trendSVG(C, selSet);
  $('bars').innerHTML = barsSVG(barItems, people > 1, people);
  $('barsSub').textContent = `top ${Math.min(8, areasActive)}`;
  $('trendSub').textContent = C.metric_type === 'flow' ? `${C.weeks.length} weeks` : `${C.weeks.length} rounds`;
}

// Hovering a Sankey link highlights the matching arc + arrowhead on the map.
function wireFlowHover() {
  const links = $('flows').querySelectorAll<SVGElement>('.sk-link');
  const set = (k: string | null) => { if (state.hoverFlow === k) return; state.hoverFlow = k; refreshFlowLayers(); syncSankeyEmph(); };
  links.forEach((r) => {
    const k = (r as any).dataset.key || null;
    r.addEventListener('mouseenter', () => set(k));
    r.addEventListener('mouseleave', () => set(null));
  });
}
// Mirror the highlight back onto the Sankey link itself.
function syncSankeyEmph() {
  $('flows').querySelectorAll<SVGElement>('.sk-link').forEach((el) => {
    const k = (el as any).dataset.key;
    el.classList.toggle('dim', state.hoverFlow != null && k !== state.hoverFlow);
    el.classList.toggle('on', state.hoverFlow != null && k === state.hoverFlow);
  });
}
// Rebuild only the layers (cheap) so arc emphasis updates without recomputing panels.
function refreshFlowLayers() {
  const idxs = selectedWeekIdxs(C, state.period);
  deck.setProps({ layers: state.level === 'gov' ? govLayers(idxs) : distLayers(idxs) });
}

// ------------------------------- chrome ------------------------------------
function updateChrome() {
  const flow = C.metric_type === 'flow';
  $('appTitle').textContent = C.title ?? (C.label ? `${C.country} · ${C.label}` : `${C.country} · Displacement Monitor`);
  $('appSub').textContent = C.subtitle ?? (flow ? 'New internal displacement — origin → destination'
    : 'Present internally displaced persons (stock) — by round');
  $('trendTitle').textContent = flow ? 'Weekly trend' : 'Stock over rounds';
  $('barsTitle').textContent = state.level === 'gov' ? 'By governorate' : 'By district';
  $('flowTitle').textContent = 'Top movements';
  $('flowSub').textContent = state.level === 'gov'
    ? (flow ? 'governorate → governorate' : 'origin → present area')
    : 'district → district';
  $('srcNote').innerHTML = `Source: IOM DTM${flow ? ` — ${C.source ?? C.label ?? 'Yemen'}` : ' — DTM API'}. `
    + `Boundaries: geoBoundaries. ${flow ? 'People = households × ' + C.hh_to_people + ' (indicative).' : ''}`;

  // last-refresh indicator
  updateRefreshPill();

  // period control
  buildPeriod(flow);
  // crumb + back
  $('backBtn').hidden = state.level !== 'dist';
  const crumb = $('crumb');
  if (state.level === 'dist') {
    crumb.innerHTML = `<span class="lnk" id="crumbAll">${C.country}</span> › <b>${C.gov[state.selGov!]?.name || ''}</b> districts`;
    $('crumbAll')?.addEventListener('click', () => { state.level = 'gov'; state.selGov = null; fitCountry(); render(); });
  } else {
    crumb.innerHTML = `<b>${C.country}</b> · all ${flow ? 'governorates' : 'admin-1 areas'}`;
  }
  // legend
  buildLegend(flow);
}

function updateRefreshPill() {
  const pill = $('refreshPill');
  const built = new Date(DATA.generated + 'T00:00:00');
  const latest = C.data_to ?? C.weeks[C.weeks.length - 1]?.end;   // last record, not the end of its week
  const days = Math.floor((Date.now() - built.getTime()) / 86400000);
  const d = (s?: string) => s ? new Date(s + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
  const stale = days > 8 ? 'stale' : days > 3 ? 'aging' : 'fresh';
  const ago = days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  pill.className = 'refresh ' + stale;
  pill.innerHTML = `<span class="rdot"></span> Data built ${d(DATA.generated)} (${ago}) · latest ${d(latest)}`;
}

// ------------------------------ controls -----------------------------------
function buildCountrySelector(names: string[]) {
  const sel = $('countrySel') as HTMLSelectElement;
  const enabled = names;                                   // v1: only countries present in data.json
  sel.innerHTML = enabled.map((n) => `<option value="${n}">${n}</option>`).join('')
    + DATA.pending.map((n) => `<option value="${n}" disabled>${n} (coming soon)</option>`).join('');
  sel.value = state.country;
  sel.addEventListener('change', () => {
    state.country = sel.value; state.level = 'gov'; state.selGov = null;
    C = DATA.countries[state.country]; state.period = defaultPeriod(C);
    fitCountry(true); render();
  });
}

function buildPeriod(flow: boolean) {
  const seg = $('periodSeg'); const lab = $('periodLab');
  if (flow) {
    lab.textContent = 'Period';
    const opts = [{ v: 0, t: 'All' }, { v: 4, t: 'Last 4w' }, { v: 2, t: 'Last 2w' }, { v: 1, t: 'Latest wk' }];
    seg.innerHTML = opts.map((o) => `<button data-p="${o.v}" aria-pressed="${state.period === o.v}">${o.t}</button>`).join('');
  } else {
    lab.textContent = 'Round';
    const n = C.weeks.length; const cur = state.period < 0 || state.period >= n ? n - 1 : state.period;
    seg.innerHTML = C.weeks.map((w) => `<button data-p="${w.i}" aria-pressed="${cur === w.i}">${w.label}</button>`).join('');
  }
  seg.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    state.period = Number((b as HTMLElement).dataset.p); render();
  }));
}

function buildThemeToggle() {
  $('themeBtn').addEventListener('click', () => {
    const app = $('app'); const now = app.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    app.setAttribute('data-theme', now); document.documentElement.setAttribute('data-theme', now);
    tokens = readTokens(); render();
  });
  document.documentElement.setAttribute('data-theme', 'light');
}

function buildLegend(flow: boolean) {
  const ramp = tokens.ramp.map((c) => `<i style="background:rgb(${c.join(',')})"></i>`).join('');
  $('legend').innerHTML = `
    <span class="lg"><span class="ramp">${ramp}</span> arrivals (low→high)</span>
    <span class="lg"><span class="sw" style="background:var(--accent)"></span> ${flow ? 'movement flow' : 'origin → present'}</span>
    <span class="lg"><span class="dot" style="background:color-mix(in srgb,var(--conflict) 30%,transparent);border:1.4px solid var(--conflict)"></span> within same area</span>`;
}

// ------------------------------- labels ------------------------------------
function updateLabels() {
  const host = $('maplabels'); if (!deck) return;
  const el = $('map'); const w = el.clientWidth, h = el.clientHeight;
  if (!w || !h) return;
  const vp = new WebMercatorViewport({ ...viewState, width: w, height: h });

  // {name, pos, cls} — every area is labelled; those with no movement are de-emphasised.
  let entries: { name: string; pos: [number, number]; cls: string }[] = [];

  if (state.level === 'gov' && curGov) {
    const max = Math.max(1, ...Object.values(curGov.dest));
    entries = Object.entries(C.gov).filter(([, g]) => g.lon != null).map(([pc, g]) => {
      const v = curGov!.dest[pc] || 0;
      return { name: g.name, pos: [g.lon!, g.lat!] as [number, number], cls: v <= 0 ? 'faint' : v > max * 0.4 ? 'big' : '' };
    });
  } else if (curDist) {
    const G = state.selGov!; const max = Math.max(1, ...Object.values(curDist.dest));
    // districts of the drilled governorate
    for (const [pc, dc] of Object.entries(C.dcent || {})) {
      if (dc.g !== G) continue;
      const v = curDist.dest[pc] || 0;
      entries.push({ name: dc.name, pos: [dc.lon, dc.lat], cls: v <= 0 ? 'faint' : v > max * 0.5 ? 'big' : '' });
    }
    // surrounding governorate names for context
    for (const [pc, g] of Object.entries(C.gov)) {
      if (pc === G || g.lon == null) continue;
      entries.push({ name: g.name, pos: [g.lon!, g.lat!], cls: 'neighbor' });
    }
  }

  // Project, then greedily de-collide: important labels keep their spot; overlapping
  // less-important ones (e.g. Sana'a vs Sana'a City) are nudged down until they clear.
  const rank = (c: string) => (c === 'big' ? 3 : c === '' ? 2 : c === 'faint' ? 1 : 0);
  const items = entries.map((e) => ({ e, p: vp.project(e.pos) as [number, number] }))
    .filter(({ p }) => p[0] >= -40 && p[1] >= -20 && p[0] <= w + 40 && p[1] <= h + 20)
    .sort((a, b) => rank(b.e.cls) - rank(a.e.cls));
  const placed: { x: number; y: number }[] = [];
  const out: string[] = [];
  for (const { e, p } of items) {
    let [x, y] = p;
    for (let t = 0; t < 6 && placed.some((q) => Math.abs(q.x - x) < 56 && Math.abs(q.y - y) < 12); t++) y += 13;
    placed.push({ x, y });
    out.push(`<span class="mlab ${e.cls}" style="left:${x.toFixed(0)}px;top:${y.toFixed(0)}px">${e.name}</span>`);
  }
  host.innerHTML = out.join('');
}
