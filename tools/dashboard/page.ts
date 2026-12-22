// The dashboard's one HTML file: a section per profile with small charts over its revisions and a table of every row.
// No script, no request and no dependency. Text from an artifact reaches the page only through `escape`, and links are
// made here from file paths, never taken from an artifact. Colours: the dataviz reference palette, slots 1 to 3, checked
// with its validator on both surfaces; the table repeats every value, so no colour carries one alone.
import { dirname, relative, sep } from 'node:path';
import { PERCENTILES, SERIES, STARTUP, type Dashboard, type Row, type Series, type Status } from './read.ts';

/** What the page needs besides the rows. */
export interface PageOptions {
  /** Where the page is written, which its links are relative to. */
  out: string;
  /** A commit's place in history, such as its commit time; null when unknown. */
  order: (commit: string) => number | null;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string): string => text.replace(/[&<>"']/g, c => ENTITIES[c]);
const format = (v: number): string => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));
const value = (v: number | null): string => (v === null ? '<span class="missing">missing</span>' : format(v));
const revision = (row: Row): string => (row.commit === null ? 'unknown' : `${row.commit.slice(0, 8)}${row.workingTree ? '+tree' : ''}`);

const ICON: Record<Status, string> = { pass: '✓', recorded: '•', inconclusive: '?', incomplete: '!', fail: '✗', failed: '✗', unreadable: '✗' };

const TITLES: Record<Series, string> = { interval: 'Frame interval, ms', cpu: 'CPU, ms', gpu: 'GPU span, ms' };

interface Point { x: number; value: number; row: Row }
interface Line { name: string; slot: number; points: (row: Row) => number | null }

const WIDTH = 360, HEIGHT = 200, LEFT = 44, RIGHT = 28, TOP = 10, BOTTOM = 30;

/** A round number at or above `v`. */
function ceiling(v: number): number {
  const unit = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map(step => step * unit).find(step => step >= v)!;
}

function chart(title: string, lines: readonly Line[], rows: readonly Row[], revisions: readonly string[]): string {
  const at = (i: number): number => LEFT + (revisions.length === 1 ? 0.5 : i / (revisions.length - 1)) * (WIDTH - LEFT - RIGHT);
  const points = lines.map(line => rows.flatMap((row): Point[] => {
    const v = line.points(row);
    return v === null ? [] : [{ x: revisions.indexOf(revision(row)), value: v, row }];
  }));
  const most = Math.max(0, ...points.flat().map(p => p.value));
  if (most === 0 && points.flat().length === 0) return `<figure><figcaption>${title}</figcaption><p class="missing">No row measured it.</p></figure>`;
  const top = ceiling(most || 1);
  const y = (v: number): number => TOP + (1 - v / top) * (HEIGHT - TOP - BOTTOM);
  let svg = '';
  for (let tick = 0; tick <= 4; tick++) {
    const v = top * tick / 4;
    svg += `<line class="${tick ? 'grid' : 'axis'}" x1="${LEFT}" x2="${WIDTH - RIGHT}" y1="${y(v)}" y2="${y(v)}"/>`
      + `<text class="tick" x="${LEFT - 6}" y="${y(v) + 4}" text-anchor="end">${+v.toPrecision(3)}</text>`;
  }
  const every = Math.ceil(revisions.length / 4);
  revisions.forEach((name, i) => {
    if (i % every === 0) svg += `<text class="tick" x="${at(i)}" y="${HEIGHT - 10}" text-anchor="middle">${escape(`${name.slice(0, 7)}${name.endsWith('+tree') ? '+' : ''}`)}</text>`;
  });
  lines.forEach((line, l) => {
    // The line joins the median of each revision's rows and breaks where a revision has none.
    let path = '', drawing = false;
    revisions.forEach((_, i) => {
      const here = points[l].filter(p => p.x === i).map(p => p.value).sort((a, b) => a - b);
      if (here.length === 0) { drawing = false; return; }
      const middle = (here[(here.length - 1) >> 1] + here[here.length >> 1]) / 2;
      path += `${drawing ? 'L' : 'M'}${at(i)} ${y(middle)}`;
      drawing = true;
    });
    svg += `<path class="line s${line.slot}" d="${path}"/>`;
    for (const p of points[l]) {
      const doubt = p.row.noisy || (p.row.status !== 'pass' && p.row.status !== 'recorded');
      const tip = `${line.name} ${format(p.value)} · ${revision(p.row)} ${p.row.side} · ${p.row.status}${p.row.noisy ? ', noisy' : ''}`;
      svg += `<g class="point"><title>${escape(tip)}</title><circle class="hit" cx="${at(p.x)}" cy="${y(p.value)}" r="9"/>`
        + `<circle class="${doubt ? 'hollow' : 'dot'} s${line.slot}" cx="${at(p.x)}" cy="${y(p.value)}" r="4"/></g>`;
    }
  });
  // A revision with rows and no value is marked on the axis, so that a failure does not look like a revision never run.
  revisions.forEach((name, i) => {
    if (!points.some(list => list.some(p => p.x === i))) {
      svg += `<g><title>${escape(`${name}: not measured`)}</title><text class="gap" x="${at(i)}" y="${y(0) - 4}" text-anchor="middle">✗</text></g>`;
    }
  });
  const legend = lines.length > 1 ? `<div class="legend">${lines.map(l => `<span><i class="s${l.slot}"></i>${l.name}</span>`).join('')}</div>` : '';
  return `<figure><figcaption>${title}</figcaption>${legend}<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${escape(title)}">${svg}</svg></figure>`;
}

function table(rows: readonly Row[], link: (file: string) => string): string {
  const percentiles = PERCENTILES.map(p => `p${p}`).join(' / ');
  const head = ['Revision', 'Side', 'Status', ...SERIES.map(s => `${s} ms<br>${percentiles}`), 'startup ms<br>init / build / first frame',
    'tracked GPU<br>MiB', 'runs', 'Traces and captures', 'Reasons'];
  const body = rows.map(row => {
    const links = [
      ...row.traces.map(t => `${link(t.file)}${t.outliers.map(o => ` <span class="outlier">${row.kind === 'trace' ? '' : 'worst '}frame ${o.frame}: ${format(o.ms)} ms</span>`).join('')}`),
      ...row.captures.map(c => `capture ${link(c)}`),
    ];
    const cells = [
      escape(revision(row)), row.side,
      `<span class="status ${row.status}">${ICON[row.status]} ${row.status}</span>${row.noisy ? ' <span class="status noisy">~ noisy</span>' : ''}`,
      ...[...SERIES.map(s => row.timings[s]), row.startup].map(three => three.map(value).join(' / ')), value(row.peakMiB), String(row.runs),
      links.join('<br>'), row.reasons.map(escape).join('<br>'),
    ];
    return `<tr>${cells.map((c, i) => `<td${i >= 3 && i < cells.length - 2 ? ' class="number"' : ''}>${c}</td>`).join('')}</tr>`;
  });
  return `<div class="scroll"><table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body.join('')}</tbody></table></div>`;
}

const STYLE = `
:root{color-scheme:light;--page:#f9f9f9;--surface:#fff;--ink:#191919;--second:#666;--grid:#e7e7e7;--axis:#c2c2c2;--s1:#257de0;--s2:#f47230;--s3:#00b894}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--page:#0b0b0b;--surface:#191919;--ink:#efefef;--second:#9c9c9c;--grid:#303030;--axis:#474747;--s1:#338ced;--s2:#e76624;--s3:#00a888}}
body{margin:0;padding:24px;background:var(--page);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:32px 0 8px;overflow-wrap:anywhere}p{margin:4px 0;color:var(--second)}
.charts{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;padding:12px;background:var(--surface);width:360px;max-width:100%;box-sizing:border-box;border-radius:6px}
figcaption{font-weight:600}svg{width:100%;height:auto;display:block}
.legend{display:flex;gap:12px;color:var(--second);font-size:12px}.legend i{display:inline-block;width:14px;height:2px;margin:0 5px 3px 0}
i.s1{background:var(--s1)}i.s2{background:var(--s2)}i.s3{background:var(--s3)}
.grid{stroke:var(--grid)}.axis{stroke:var(--axis)}.tick{fill:var(--second);font-size:11px;font-variant-numeric:tabular-nums}.gap{fill:var(--ink);font-size:13px}
.line{fill:none;stroke-width:2;stroke-linejoin:round}.line.s1{stroke:var(--s1)}.line.s2{stroke:var(--s2)}.line.s3{stroke:var(--s3)}
.dot{stroke:var(--surface);stroke-width:2}.dot.s1{fill:var(--s1)}.dot.s2{fill:var(--s2)}.dot.s3{fill:var(--s3)}
.hollow{fill:var(--surface);stroke-width:2}.hollow.s1{stroke:var(--s1)}.hollow.s2{stroke:var(--s2)}.hollow.s3{stroke:var(--s3)}
.hit{fill:transparent}.point:hover .dot,.point:hover .hollow{r:6}
.scroll{overflow-x:auto;margin-top:12px;background:var(--surface);border-radius:6px}
table{border-collapse:collapse;font-size:12px;width:100%}th,td{padding:5px 8px;text-align:left;vertical-align:top;border-bottom:1px solid var(--grid)}
th{color:var(--second);font-weight:600}td.number{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}td:last-child{min-width:220px}
.missing{color:var(--second);font-style:italic}.outlier{color:var(--second);white-space:nowrap}
.status{display:inline-block;margin:0 0 3px;white-space:nowrap;padding:1px 6px;border-radius:4px;border:2px solid var(--axis)}
.status.pass{border-color:#0aac23}.status.inconclusive,.status.noisy{border-color:#fbb315}.status.incomplete{border-color:#f18a59}
.status.fail,.status.failed,.status.unreadable{border-color:#dc3c3d}
a{color:inherit}`;

/** The dashboard as one HTML document. */
export function dashboardPage(data: Dashboard, options: PageOptions): string {
  const base = dirname(options.out);
  // Every segment is encoded, so a file name can neither leave the attribute nor read as a scheme.
  const link = (file: string): string => {
    const href = relative(base, file).split(sep).map(part => (part === '..' ? part : encodeURIComponent(part))).join('/');
    return `<a href="${escape(href.startsWith('..') ? href : `./${href}`)}">${escape(file.split(sep).slice(-2).join('/'))}</a>`;
  };
  const profiles = new Map<string, Row[]>();
  for (const row of data.rows) profiles.set(row.profile, [...profiles.get(row.profile) ?? [], row]);
  const place = (row: Row): number => (row.commit === null ? Infinity : options.order(row.commit) ?? Number.MAX_SAFE_INTEGER);
  const sections = [...profiles.keys()].sort().map(profile => {
    const rows = profiles.get(profile)!.sort((a, b) => place(a) - place(b) || Number(a.workingTree) - Number(b.workingTree)
      || revision(a).localeCompare(revision(b)) || a.side.localeCompare(b.side) || a.source.localeCompare(b.source));
    const revisions = [...new Set(rows.map(revision))];
    const comparable = !profile.startsWith('unmatched');
    const charts = comparable ? [
      ...SERIES.map(s => chart(TITLES[s], PERCENTILES.map((p, i): Line => ({ name: `p${p}`, slot: i + 1, points: r => r.timings[s][i] })), rows, revisions)),
      chart('Startup, ms', STARTUP.map((key, i): Line => ({ name: key.replace('Ms', ''), slot: i + 1, points: r => r.startup[i] })), rows, revisions),
      chart('Peak tracked GPU, MiB', [{ name: 'MiB', slot: 1, points: r => r.peakMiB }], rows, revisions),
    ].join('') : '';
    const heading = comparable ? profile : `Not comparable: ${link(rows[0].source)}`;
    return `<section><h2>${comparable ? escape(heading) : heading}</h2><div class="charts">${charts}</div>${table(rows, link)}</section>`;
  });
  const count = (status: Status): number => data.rows.filter(r => r.status === status).length;
  const summary = (Object.keys(ICON) as Status[]).filter(s => count(s) > 0).map(s => `${count(s)} ${s}`).join(', ');
  const notes = data.notes.length ? `<h2>Files not read as runs</h2>${data.notes.map(n => `<p>${link(n.file)}: ${escape(n.reason)}</p>`).join('')}` : '';
  const others = data.otherCaptures.length ? `<h2>Captures of no listed run</h2>${data.otherCaptures.map(c => `<p>${link(c)}</p>`).join('')}` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Performance runs</title><style>${STYLE}</style></head>
<body><h1>Performance runs</h1>
<p>${data.rows.length} rows in ${profiles.size} profiles: ${summary || 'none'}. Revisions are compared only within one profile.</p>
<p>A hollow point is noisy or not a clean pass or recording. ✗ on an axis marks a revision that did not measure the value.</p>
${sections.join('\n')}${notes}${others}
</body></html>
`;
}
