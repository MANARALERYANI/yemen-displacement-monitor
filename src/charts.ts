import type { CountryPayload } from './types';
import { fmt, fmtK } from './data';

// Inline-SVG builders — themed through CSS custom properties, no chart lib.
// (Ported spirit of the v0 renderTrend / bar chart.)

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Weekly / per-round trend: area + line + markers, selected points highlighted. */
export function trendSVG(c: CountryPayload, selected: Set<number>): string {
  const W = 300, H = 92, pad = { l: 6, r: 6, t: 10, b: 16 };
  const pts = c.perweek.map((p) => ({ i: p.i, v: p.total }));
  if (pts.length === 0) return '';
  const max = Math.max(1, ...pts.map((p) => p.v));
  const n = pts.length;
  const x = (i: number) => pad.l + (n === 1 ? (W - pad.l - pad.r) / 2 : (i / (n - 1)) * (W - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - v / max) * (H - pad.t - pad.b);

  const line = pts.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(pts[n - 1].i).toFixed(1)} ${(H - pad.b).toFixed(1)} L${x(pts[0].i).toFixed(1)} ${(H - pad.b).toFixed(1)} Z`;

  const marks = pts.map((p) => {
    const on = selected.has(p.i);
    return `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="${on ? 3.4 : 2}"
      fill="${on ? 'var(--accent)' : 'var(--surf)'}" stroke="${on ? 'var(--accent)' : 'var(--b4)'}" stroke-width="1.6">
      <title>${esc(c.weeks[p.i]?.label ?? '')}: ${fmt(p.v)}</title></circle>`;
  }).join('');

  const first = esc(c.weeks[0]?.label?.split('–')[0] ?? '');
  const last = esc(c.weeks[n - 1]?.label ?? '');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" preserveAspectRatio="none" role="img" aria-label="Trend">
    <path d="${area}" fill="color-mix(in srgb, var(--b4) 12%, transparent)"/>
    <path d="${line}" fill="none" stroke="var(--b4)" stroke-width="2" stroke-linejoin="round"/>
    ${marks}
    <text x="${pad.l}" y="${H - 3}" font-size="9" fill="var(--mut)">${first}</text>
    <text x="${W - pad.r}" y="${H - 3}" font-size="9" fill="var(--mut)" text-anchor="end">${last}</text>
  </svg>`;
}

/** Horizontal bar chart of top areas by value. */
export function barsSVG(items: { name: string; value: number }[], unitPeople = false, mult = 1): string {
  const top = items.filter((d) => d.value > 0).sort((a, b) => b.value - a.value).slice(0, 8);
  if (top.length === 0) return `<p class="src">No movement in this selection.</p>`;
  const max = Math.max(1, ...top.map((d) => d.value));
  const rowH = 26, gap = 6, W = 300, labW = 96, valW = 44;
  const barMax = W - labW - valW - 8;
  const H = top.length * (rowH + gap);

  const rows = top.map((d, k) => {
    const yy = k * (rowH + gap);
    const w = Math.max(2, (d.value / max) * barMax);
    const ppl = unitPeople ? `  ·  ~${fmtK(d.value * mult)}` : '';
    return `<g transform="translate(0 ${yy})">
      <text x="0" y="${rowH / 2 + 4}" font-size="11.5" font-weight="600" fill="var(--ink)">${esc(clip(d.name, 15))}</text>
      <rect x="${labW}" y="4" rx="4" height="${rowH - 8}" width="${w.toFixed(1)}" fill="var(--b4)"/>
      <text x="${labW + w + 6}" y="${rowH / 2 + 4}" font-size="11" font-weight="600" fill="var(--ink2)">${fmtK(d.value)}${ppl}</text>
    </g>`;
  }).join('');

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="By area">${rows}</svg>`;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** From→to movement list (governorate→governorate or district→district).
 *  Rows carry data-key so main.ts can wire hover → highlight the matching arc. */
export function flowsHTML(
  pairs: { oName: string; dName: string; v: number; key: string }[],
  unit: string, mult = 1,
): string {
  const top = pairs.filter((p) => p.v > 0).sort((a, b) => b.v - a.v).slice(0, 8);
  if (top.length === 0) return `<p class="src">No movement between areas in this selection.</p>`;
  const max = Math.max(1, ...top.map((p) => p.v));
  return top.map((p) => {
    const w = Math.max(3, (p.v / max) * 100);
    const ppl = mult > 1 ? ` · ~${fmtK(p.v * mult)} ppl` : '';
    return `<div class="flowrow" data-key="${esc(p.key)}" tabindex="0">
      <div class="fr-top">
        <span class="fr-o">${esc(clip(p.oName, 13))}</span>
        <span class="fr-arw" aria-hidden="true">→</span>
        <span class="fr-d">${esc(clip(p.dName, 13))}</span>
        <span class="fr-v">${fmtK(p.v)}</span>
      </div>
      <div class="fr-track"><i class="fr-bar" style="width:${w.toFixed(0)}%"></i></div>
      <div class="fr-sub">${fmt(p.v)} ${esc(unit)}${ppl}</div>
    </div>`;
  }).join('');
}
