#!/usr/bin/env node
// パネルの下書き（boards/*.html と canvas.source.json）から、Design キャンバスに送るファイルとプレビュー画像を作る。
// キャンバスは枠の高さも矢印の座標も固定値で持つため、手で計算させるとずれる。ここで計測と計算をまとめて行う。
//
// 使い方: node build.mjs <作業フォルダ>
//   入力  canvas.source.json / boards/<Name>.html / assets.json（任意。画像のパス → アップロード先の URL）
//   出力  out/project/**（公開するファイル）/ preview/*.png（確認用）
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const FONT = 'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700&display=swap';
const COLORS = { '': '#5d6670', keep: '#1a56b0', ok: '#2e7d4f', del: '#b23b3b', bad: '#b3261e' };
const GAP_X = 80;
const TITLE_ABOVE = 240;
const GAP_Y = 120;

const warnings = [];
const beforePublish = [];
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
// 属性値の中の > でタグが切れないよう、引用符の中を読み飛ばす
const ATTRS = `(?:"[^"]*"|'[^']*'|[^'">])*?`;
const re = (src) => new RegExp(src, 'g');
const attrsOf = (src) => Object.fromEntries([...src.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1], m[2] ?? m[3]]));
const textWidth = (s) => [...unesc(s)].reduce((w, c) => w + (c.charCodeAt(0) >= 256 ? 14 : /[A-Z@%]/.test(c) ? 12 : 8.5), 0);

const VOID = new Set(['area', 'br', 'col', 'hr', 'img', 'input', 'source', 'wbr']);
function checkTags(board, html) {
  const stack = [];
  for (const [tag, close, name, self] of html.matchAll(re(`<(/?)([a-zA-Z][\\w-]*)${ATTRS}(/?)>`))) {
    if (VOID.has(name) || self) continue;
    if (!close) stack.push(tag);
    else if (!stack.pop()?.startsWith(`<${name}`)) throw new Error(`${board}: ${tag} に対応する開始タグが無い。閉じ忘れか、閉じる順番の間違い`);
  }
  if (stack.length) throw new Error(`${board}: ${stack.at(-1)} が閉じていない`);
}

// ---- 矢印 ----

function route(a, b, { via = 'h', shift = '0', points }) {
  if (points) return points.trim().split(/\s+/).map((p) => p.split(',').map(Number));
  const d = Number(shift);
  const mid = (lo, hi) => Math.round((lo + hi) / 2) + d;
  const yLo = Math.max(a.y, b.y), yHi = Math.min(a.y + a.h, b.y + b.h);
  const xLo = Math.max(a.x, b.x), xHi = Math.min(a.x + a.w, b.x + b.w);
  // 縦か横に少しだけ重なる配置もあるので、向きは中心どうしで決める
  const right = b.x + b.w / 2 > a.x + a.w / 2, down = b.y + b.h / 2 > a.y + a.h / 2;
  if (yHi - yLo >= 24) {
    const y = mid(yLo, yHi);
    return right ? [[a.x + a.w, y], [b.x - 1, y]] : [[a.x, y], [b.x + b.w + 1, y]];
  }
  if (xHi - xLo >= 24) {
    const x = mid(xLo, xHi);
    return down ? [[x, a.y + a.h], [x, b.y - 1]] : [[x, a.y], [x, b.y + b.h + 1]];
  }
  if (via === 'v') {
    const x = mid(a.x, a.x + a.w), y = mid(b.y, b.y + b.h) - d;
    return [[x, down ? a.y + a.h : a.y], [x, y], [right ? b.x - 1 : b.x + b.w + 1, y]];
  }
  const y = mid(a.y, a.y + a.h), x = mid(b.x, b.x + b.w) - d;
  return [[right ? a.x + a.w : a.x, y], [x, y], [x, down ? b.y - 1 : b.y + b.h + 1]];
}

let markerSeq = 0;
// 直線 1 本ごとに svg を分けるのは、キャンバスの編集画面で矢印を 1 本ずつ動かせるようにするため
function segment([x1, y1], [x2, y2], { color, dashed, head, label }) {
  const horizontal = y1 === y2;
  const n = Math.abs(horizontal ? x2 - x1 : y2 - y1);
  const back = horizontal ? x2 < x1 : y2 < y1;
  const h = head ? 4 : 0;
  const [from, to] = back ? [n, h] : [0, n - h];
  const w = horizontal ? n : 8, ht = horizontal ? 8 : n;
  const left = horizontal ? Math.min(x1, x2) : x1 - 4, top = horizontal ? y1 - 4 : Math.min(y1, y2);
  const path = horizontal ? `M ${from} 4 L ${to} 4` : `M 4 ${from} L 4 ${to}`;
  const id = head && `dc-arrow-head-filled-${++markerSeq}`;
  const defs = head
    ? `<defs><marker id="${id}" orient="auto" markerWidth="5" markerHeight="5" refX="2" refY="2" overflow="visible"><path d="M0 0 L4 2 L0 4 Z" fill="${color}" stroke="none" style="stroke: none; fill: ${color}; fill: context-stroke"/></marker></defs>`
    : '';
  const name = head ? `role="img" aria-label="${esc(unesc(label))}"` : 'aria-hidden="true"';
  return `<svg ${name} width="${w}" height="${ht}" viewBox="0 0 ${w} ${ht}" preserveAspectRatio="none" style="position: absolute; left: ${left}px; top: ${top}px; width: ${w}px; height: ${ht}px; overflow: visible; fill: none; stroke: ${color}; stroke-width: 2;${dashed ? ' stroke-dasharray: 6 6;' : ''} stroke-linecap: round; stroke-linejoin: round">${defs}<path d="${path}"${head ? ` marker-end="url(#${id})"` : ''}></path></svg>`;
}

const hits = (r, b) => r.x < b.x + b.w - 1 && r.x + r.w > b.x + 1 && r.y < b.y + b.h - 1 && r.y + r.h > b.y + 1;

function expandMap(board, attrs, inner) {
  const [W, H] = (attrs.size ?? '').split(/\s+/).map(Number);
  if (!W || !H) throw new Error(`${board}: pv-map に size="幅 高さ" が要る`);
  const warn = (m) => warnings.push(`${board}: ${m}`);
  const boxes = {};
  const names = {};
  const arrows = [];

  inner = inner.replace(re(`<pv-arrow(${ATTRS})(?:/>|>\\s*</pv-arrow>)`), (_, a) => (arrows.push(attrsOf(a)), ''));
  inner = inner.replace(re(`<div(${ATTRS})>(?:[^<]*(?:<span[^>]*>)?<b>([^<]*)</b>)?`), (m, src, title) => {
    const at = attrsOf(src);
    if (!at['data-box']) return m;
    const [x, y, w, h] = at['data-box'].trim().split(/\s+/).map(Number);
    if (![x, y, w, h].every(Number.isFinite)) throw new Error(`${board}: data-box="${at['data-box']}" は「x y 幅 高さ」で書く`);
    const band = /\bband\b/.test(at.class ?? '');
    const id = at['data-id'] ?? (title || at['data-box']);
    if (x < 0 || y < 0 || x + w > W || y + h > H) warn(`箱 ${id} が pv-map の外に出ている`);
    if (!band) {
      if (boxes[id]) throw new Error(`${board}: 箱 ${id} が重複している。data-id を分ける`);
      for (const [k, b] of Object.entries(boxes)) if (hits({ x, y, w, h }, b)) warn(`箱 ${id} と ${k} が重なっている`);
      boxes[id] = { x, y, w, h };
      names[id] = title || id;
    }
    const keep = Object.entries(at).filter(([k]) => !['data-box', 'style'].includes(k)).map(([k, v]) => ` ${k}="${v}"`).join('');
    const style = `position: absolute; left: ${x}px; top: ${y}px; width: ${w}px; height: ${h}px${at.style ? `; ${at.style}` : ''}`;
    return `<div${keep} style="${style}">${m.slice(m.indexOf('>', m.indexOf(src) + src.length) + 1)}`;
  });

  const lines = [], texts = [];
  const svgs = [], labels = [];
  for (const ar of arrows) {
    const name = `${ar.from} → ${ar.to}`;
    const a = boxes[ar.from], b = boxes[ar.to];
    if (!a || !b) throw new Error(`${board}: 矢印 ${name} の data-id が見つからない`);
    const color = COLORS[ar.kind ?? ''];
    if (!color) throw new Error(`${board}: 矢印 ${name} の kind="${ar.kind}" は使えない（${Object.keys(COLORS).filter(Boolean).join(' / ')}）`);
    const pts = route(a, b, ar);
    const touches = ([x, y], o) => x >= o.x - 2 && x <= o.x + o.w + 2 && y >= o.y - 2 && y <= o.y + o.h + 2;
    if (!touches(pts[0], a) || !touches(pts.at(-1), b)) warn(`矢印 ${name} の端が箱に届いていない。shift か points を直す`);
    const segs = pts.slice(1).map((p, i) => [pts[i], p]);
    const len = ([p, q]) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]);
    segs.forEach((s, i) => {
      const [p, q] = s;
      if (p[0] !== q[0] && p[1] !== q[1]) throw new Error(`${board}: 矢印 ${name} に斜めの線がある`);
      const r = { x: Math.min(p[0], q[0]), y: Math.min(p[1], q[1]), w: Math.abs(p[0] - q[0]) || 1, h: Math.abs(p[1] - q[1]) || 1 };
      for (const [k, box] of Object.entries(boxes)) if (k !== ar.from && k !== ar.to && hits(r, box)) warn(`矢印 ${name} が箱 ${k} を横切る`);
      lines.push({ ...r, name });
      svgs.push(segment(p, q, { color, dashed: ar.kind === 'del', head: i === segs.length - 1, label: `${names[ar.from]} → ${names[ar.to]}${ar.label ? `（${ar.label}）` : ''}` }));
    });
    if (!ar.label) continue;
    const [p, q] = segs.reduce((m, s) => (len(s) > len(m) ? s : m));
    const w = Math.ceil(textWidth(ar.label)) + 4;
    const horizontal = p[1] === q[1];
    const r = horizontal
      ? { x: Math.round((p[0] + q[0]) / 2 - w / 2), y: p[1] - 26, w, h: 18 }
      : { x: p[0] + 10, y: Math.round((p[1] + q[1]) / 2) - 9, w, h: 18 };
    for (const [k, box] of Object.entries(boxes)) if (hits(r, box)) warn(`矢印 ${name} の文字「${ar.label}」が箱 ${k} に重なる。間隔を広げるか短くする`);
    if (r.x < 0 || r.x + r.w > W || r.y < 0 || r.y + r.h > H) warn(`矢印 ${name} の文字「${ar.label}」が pv-map の外に出ている`);
    texts.push({ ...r, name, label: ar.label });
    labels.push(`<div class="lb" style="position: absolute; left: ${r.x}px; top: ${r.y}px; width: ${w}px; color: ${color}">${ar.label}</div>`);
  }

  texts.forEach((t, i) => {
    for (const l of lines) if (hits(l, t)) warn(`矢印の文字「${t.label}」に、矢印 ${l.name} の線が重なる`);
    for (const u of texts.slice(i + 1)) if (hits(t, u)) warn(`矢印の文字「${t.label}」と「${u.label}」が重なる`);
  });

  // 重なり順はファイルの順で決まるので、背景の帯 → 矢印 → 箱 → 文字の順に並べる
  const bands = [];
  inner = inner.replace(/<div[^>]*class="[^"]*\bband\b[^"]*"[^>]*>[^]*?<\/div>/g, (m) => (bands.push(m), ''));
  return `<div class="map" style="position: relative; width: ${W}px; height: ${H}px">\n${[...bands, ...svgs].join('\n')}\n${inner.trim()}\n${labels.join('\n')}\n</div>`;
}

function expand(board, src) {
  const html = src
    .replace(/<!--[^]*?-->/g, '')
    .replace(re(`<pv-arrow(${ATTRS})/>`), '<pv-arrow$1></pv-arrow>')
    .trim();
  checkTags(board, html);
  const out = html.replace(re(`<pv-map(${ATTRS})>([^]*?)</pv-map>`), (_, a, inner) => expandMap(board, attrsOf(a), inner));
  if (/<pv-/.test(out)) throw new Error(`${board}: 変換できない pv- タグが残っている。pv-arrow は pv-map の中に書く`);
  // {{ はキャンバスの差し込み記法。コードの抜粋に含まれると中身が消えるので、分断して文字として出す
  return out.replace(re(`<[/a-zA-Z]${ATTRS}>|\\{(?=\\{)`), (m) => (m === '{' ? '{<span></span>' : m.replace(/\{(?=\{)/g, '{\u200b')));
}

// ---- Chrome ----

const chromePath = process.env.CHROME_PATH ?? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
if (!chromePath) throw new Error('Chrome が見つからない。CHROME_PATH で場所を指定する');

async function chrome(file, ...args) {
  const profile = await mkdtemp(join(tmpdir(), 'pv-'));
  try {
    const { stdout } = await run(chromePath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', `--user-data-dir=${profile}`, '--virtual-time-budget=8000', '--allow-file-access-from-files', ...args, pathToFileURL(file).href], { maxBuffer: 1 << 28, timeout: 60000 });
    return stdout;
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const MEASURE = `
document.fonts.ready.then(() => {
  const out = [...document.querySelectorAll('.pv')].map((el) => {
    const root = el.getBoundingClientRect();
    const over = [];
    for (const c of el.querySelectorAll('*')) {
      if (c.closest('svg, [data-overflow-ok]') || getComputedStyle(c).display === 'inline') continue;
      const r = c.getBoundingClientRect();
      // 縦の 6px は、行の高さより大きい字形のはみ出し（見た目には影響しない）を見逃すため
      const why = [];
      if (c.tagName === 'IMG' && !c.naturalWidth) why.push('画像を読めない');
      // わざと出した要素を、その親の側でも数えない
      const marked = c.querySelector('[data-overflow-ok]');
      if (!marked && c.scrollWidth > c.clientWidth + 1) why.push('中身が幅を ' + (c.scrollWidth - c.clientWidth) + 'px 超えている');
      if (!marked && c.scrollHeight > c.clientHeight + 6) why.push('中身が高さを ' + (c.scrollHeight - c.clientHeight) + 'px 超えている');
      if (r.right > root.right - 63 || r.left < root.left + 63) why.push('パネルの左右の余白にはみ出している');
      if (why.length) over.push('「' + ((c.tagName === 'IMG' ? c.getAttribute('src') : c.textContent.trim().slice(0, 24)) || c.className) + '」' + why.join('、'));
    }
    const prose = el.cloneNode(true);
    prose.querySelectorAll('.diff, .shot').forEach((x) => x.remove());
    return { h: Math.ceil(root.height), chars: prose.textContent.replace(/\\s/g, '').length, over };
  });
  const pre = document.createElement('pre');
  pre.id = 'pv-result';
  pre.textContent = btoa(unescape(encodeURIComponent(JSON.stringify(out))));
  document.body.append(pre);
});`;

// ---- 本体 ----

const work = resolve(process.argv[2] ?? '');
if (!process.argv[2] || !existsSync(join(work, 'canvas.source.json'))) {
  console.error('使い方: node build.mjs <canvas.source.json と boards/ のある作業フォルダ>');
  process.exit(1);
}
const css = (await readFile(join(here, '../assets/board.css'), 'utf8')).replace(/\/\*[^]*?\*\//g, '').replace(/\n+/g, '\n').trim();
const source = JSON.parse(await readFile(join(work, 'canvas.source.json'), 'utf8'));
const uploaded = existsSync(join(work, 'assets.json')) ? JSON.parse(await readFile(join(work, 'assets.json'), 'utf8')) : {};

const rows = [];
for (const chapter of source.chapters) {
  const boards = [];
  for (const b of chapter.boards) {
    markerSeq = 0;
    boards.push({ w: 1200, ...b, html: expand(b.file, await readFile(join(work, 'boards', `${b.file}.html`), 'utf8')) });
  }
  rows.push({ title: chapter.title, boards });
}
const all = rows.flatMap((r) => r.boards);
if (all[0].file !== 'Main') throw new Error('最初のパネルのファイル名は Main にする（キャンバスの入口になる）');

const head = `<meta charset="utf-8"><base href="${pathToFileURL(work).href}/"><link rel="stylesheet" href="${FONT}"><style>\n${css}\n</style>`;
const rootOf = (b) => `<div class="pv" style="width: ${b.w}px${b.h ? `; height: ${b.h}px` : ''}">\n${b.html}\n</div>`;

await rm(join(work, 'out'), { recursive: true, force: true });
await rm(join(work, 'preview'), { recursive: true, force: true });
await mkdir(join(work, 'out/project'), { recursive: true });
await mkdir(join(work, 'preview'), { recursive: true });

const measureFile = join(work, 'preview/measure.html');
await writeFile(measureFile, `<!doctype html><html lang="ja"><head>${head}</head><body>${all.map(rootOf).join('\n')}<script>${MEASURE}</script></body></html>`);
const dom = await chrome(measureFile, '--dump-dom', '--window-size=2400,2000');
const result = dom.match(/id="pv-result">([^<]+)</)?.[1];
if (!result) throw new Error('パネルの計測に失敗した');
JSON.parse(Buffer.from(result, 'base64').toString()).forEach((m, i) => {
  all[i].h = m.h;
  all[i].chars = m.chars;
  for (const t of new Set(m.over)) warnings.push(`${all[i].file}: ${t}`);
});

const canvas = {
  v: 3,
  createdOnFiles: { v: 1, at: new Date().toISOString().replace(/\.\d+Z/, 'Z') },
  title: source.title,
  launch: { view: 'canvas' },
  pages: [],
  boards: {},
  order: all.map((b) => `${b.file}.dc.html`),
  notes: {},
  designSystems: [],
};
let y = 0;
rows.forEach((row, i) => {
  let x = 0;
  for (const b of row.boards) {
    Object.assign(b, { x, y });
    canvas.boards[`${b.file}.dc.html`] = { x, y, w: b.w, h: b.h, title: b.title };
    x += b.w + GAP_X;
  }
  canvas.notes[`row${i + 1}`] = { x: 0, y: y - TITLE_ABOVE, text: row.title, kind: 'title1', maxW: x - GAP_X };
  y += Math.max(...row.boards.map((b) => b.h)) + GAP_Y + TITLE_ABOVE;
});
await writeFile(join(work, 'out/project/canvas.json'), JSON.stringify(canvas, null, 1));

for (const b of all) {
  const html = rootOf(b).replace(re(`<img${ATTRS}>`), (tag) => {
    const { src } = attrsOf(tag);
    if (!src || src.startsWith('/_blob/')) return tag;
    if (!uploaded[src]) beforePublish.push(`${b.file}: 画像 ${src} をアップロードし、assets.json に URL を書いて、もう一度実行する`);
    return tag.replace(src, () => uploaded[src] ?? src);
  });
  if (/url\((?!['"]?(?:\/_blob\/|#))/.test(html)) warnings.push(`${b.file}: 画像は url(…) ではなく <img> で入れる（アップロード先に差し替えられないため）`);
  await writeFile(
    join(work, `out/project/${b.file}.dc.html`),
    `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>${esc(b.title)}</title>
<script src="./support.js"></script>
</head>
<body>
<x-dc>
<helmet>
<link rel="stylesheet" href="${FONT}">
<style>
${css}
</style>
</helmet>
${html}
</x-dc>
<script type="text/x-dc" data-dc-script data-props='{"$preview":{"width":${b.w},"height":${b.h}}}'>
class Component extends DCLogic {
renderVals() {
return {};
}
}
</script>
</body>
</html>
`,
  );
}

const shoot = async (name, body, w, h) => {
  const file = join(work, `preview/${name}.html`);
  await writeFile(file, `<!doctype html><html lang="ja"><head>${head}</head><body>${body}</body></html>`);
  await chrome(file, `--screenshot=${join(work, `preview/${name}.png`)}`, `--window-size=${w},${h}`);
  await rm(file);
};
const S = 0.35;
const width = Math.max(...all.map((b) => b.x + b.w)), height = y - TITLE_ABOVE;
const overview = rows.map((r) => `<div style="position:absolute;left:0;top:${r.boards[0].y + 60}px;font:700 72px/90px 'Noto Sans JP',sans-serif">${r.title}</div>`).join('') + all.map((b) => `<div style="position:absolute;left:${b.x}px;top:${b.y + TITLE_ABOVE}px;outline:2px solid #c9ced6">${rootOf(b)}</div>`).join('');
await Promise.all([
  shoot('_overview', `<div style="position:relative;width:${width + 80}px;height:${height + TITLE_ABOVE}px;transform:scale(${S});transform-origin:0 0;background:#eef0f2">${overview}</div>`, Math.ceil((width + 80) * S), Math.ceil((height + TITLE_ABOVE) * S)),
  ...all.map((b) => shoot(b.file, rootOf(b), b.w, b.h)),
]);
await rm(measureFile);

for (const r of rows) {
  console.log(r.title);
  for (const b of r.boards) {
    const limit = b.file === 'Main' ? 300 : rows.indexOf(r) < rows.length - 2 ? 200 : 400;
    console.log(`  ${b.file}  ${b.w}x${b.h}  ${b.chars} 字${b.chars > limit ? `（目安 ${limit} 字超え）` : ''}  ${b.title}`);
  }
}
console.log(warnings.length ? `\n直す点 ${warnings.length} 件:\n${warnings.map((w) => `- ${w}`).join('\n')}` : '\n直す点: なし');
if (beforePublish.length) console.log(`\n公開の前にすること:\n${beforePublish.map((w) => `- ${w}`).join('\n')}`);
console.log(`\n公開するファイル: ${join(work, 'out/project')}\nプレビュー: ${join(work, 'preview')}`);
