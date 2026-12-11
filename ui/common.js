// Utilidades compartidas entre el tablero (index.html) y la paleta (quick.html).

const PRIO_NAMES = ['Sin prioridad', 'Baja', 'Media', 'Alta', 'Urgente'];
const PRIO_WORDS = { 1: 1, baja: 1, low: 1, 2: 2, media: 2, med: 2, 3: 3, alta: 3, high: 3, 4: 4, urgente: 4, urg: 4 };
const EASE = 'cubic-bezier(.2, .8, .2, 1)';
const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)').matches;

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Fecha local AAAA-MM-DD, `offset` días desde hoy. */
function isoDate(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const DUE_WORDS = { hoy: 0, 'mañana': 1, manana: 1 };

/** "@18:00", "@9:30", "@18hs", "@7h" → "HH:MM" (igual que `quick_time` en Rust). "@18" no. */
function quickTime(w) {
  const m = /^@(\d{1,2})(?::(\d{2}))?(hs|h)?$/i.exec(w);
  if (!m || (!m[2] && !m[3])) return null;
  const hh = +m[1], mm = +(m[2] || 0);
  if (hh > 23 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
const nowHM = () => { const d = new Date(); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** "Llamar al contador #trabajo !alta @mañana @18:00" → { title, labels, priority, due, time } */
function parseQuick(text) {
  const words = [], labels = [];
  let priority = 0, due = null, time = null;
  for (const w of text.split(/\s+/).filter(Boolean)) {
    const t = quickTime(w);
    const p = w[0] === '!' && PRIO_WORDS[w.slice(1).toLowerCase()];
    const d = w[0] === '@' ? DUE_WORDS[w.slice(1).toLowerCase()] : undefined;
    if (t) time = t;
    else if (w.length > 1 && w[0] === '#') labels.push(w.slice(1).toLowerCase());
    else if (p) priority = p;
    else if (d !== undefined) due = isoDate(d);
    else words.push(w);
  }
  // Con hora y sin día: hoy, o mañana si esa hora ya pasó.
  if (time && !due) due = isoDate(time > nowHM() ? 0 : 1);
  return { title: words.join(' '), labels, priority, due, time };
}

/** Texto corto de un vencimiento: "Hoy 18:00", "Mañana", "12 dic". */
function dueText(due, time) {
  if (!due) return null;
  const d = new Date(due + 'T00:00:00');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((d - today) / 86400000);
  let text = diff === 0 ? 'Hoy' : diff === 1 ? 'Mañana' : diff === -1 ? 'Ayer'
    : d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
  if (time) text += ' ' + time;
  const late = diff < 0 || (diff === 0 && time && time <= nowHM());
  return { text, diff, cls: late ? 'late' : diff === 0 ? 'today' : '' };
}

// ---------- Filtros de búsqueda ----------
// #etiqueta  !prioridad  @vencidas @hoy @semana @sinfecha @repite  y texto libre.
const DUE_FILTERS = {
  vencidas: { label: 'Vencidas', test: (d, done) => !done && d && d < isoDate() },
  hoy: { label: 'Para hoy', test: (d) => d === isoDate() },
  semana: { label: 'Próximos 7 días', test: (d) => d && d >= isoDate() && d <= isoDate(7) },
  sinfecha: { label: 'Sin fecha', test: (d) => !d },
};

function taskMatches(t, query, done = false) {
  if (!query) return true;
  const hay = `${t.title} ${t.description} ${t.labels.map((l) => '#' + l).join(' ')}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => {
    if (w.length > 1 && w[0] === '#') return t.labels.some((l) => l.startsWith(w.slice(1)));
    if (w[0] === '!' && PRIO_WORDS[w.slice(1)]) return t.priority === PRIO_WORDS[w.slice(1)];
    if (w[0] === '@') {
      if (w === '@repite') return !!t.recur;
      const f = DUE_FILTERS[w.slice(1)];
      if (f) return !!f.test(t.due, done);
    }
    return hay.includes(w);
  });
}

// ---------- Repeticiones ----------
const RECUR_OPTIONS = [
  ['', 'No se repite'],
  ['day:1', 'Todos los días'],
  ['weekday:1', 'Días hábiles'],
  ['week:1', 'Cada semana'],
  ['week:2', 'Cada 2 semanas'],
  ['month:1', 'Cada mes'],
];
const RECUR_SHORT = { 'day:1': 'Diaria', 'weekday:1': 'Hábiles', 'week:1': 'Semanal', 'week:2': 'Quincenal', 'month:1': 'Mensual' };
const recurKey = (r) => (r ? `${r.unit}:${r.every}` : '');
const recurLabel = (r) => RECUR_SHORT[recurKey(r)] || 'Se repite';

function labelColor(l) {
  let x = 0;
  for (const c of l) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${x % 360} 65% 64%)`;
}

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function prioIcon(p) {
  const s = h('span', 'prio');
  s.title = PRIO_NAMES[p];
  s.innerHTML = p === 4
    ? '<svg width="14" height="14" viewBox="0 0 14 14"><rect x="1" y="1" width="12" height="12" rx="3" fill="#f2994a"/><rect x="6.2" y="3.4" width="1.6" height="4.8" rx=".8" fill="#fff"/><rect x="6.2" y="9.3" width="1.6" height="1.6" rx=".8" fill="#fff"/></svg>'
    : `<svg width="14" height="14" viewBox="0 0 14 14">${[0, 1, 2].map((i) =>
        `<rect x="${1.5 + i * 4}" y="${9 - i * 3}" width="3" height="${4 + i * 3}" rx="1" style="fill:var(${i < p ? '--prio-on' : '--prio-off'})"/>`).join('')}</svg>`;
  return s;
}

// Íconos (trazo 1.5, 16px)
const ICONS = {
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  x: '<path d="M4 4l8 8M12 4l-8 8"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>',
  clip: '<path d="M10.5 5.5 6 10a1.5 1.5 0 0 0 2.1 2.1l5-5a3 3 0 0 0-4.2-4.2l-5 5a4.5 4.5 0 0 0 6.4 6.4l3.2-3.2"/>',
  folder: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/>',
  keyboard: '<rect x="1.5" y="4" width="13" height="8" rx="1.5"/><path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6"/>',
  calendar: '<rect x="2" y="3" width="12" height="11" rx="1.5"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3"/>',
  tag: '<path d="M2 2.5v5l6.5 6.5 5-5L7 2.5z"/><circle cx="5" cy="5.5" r=".8"/>',
  star: '<path d="m8 2 1.8 3.7 4 .6-2.9 2.8.7 4L8 11.2l-3.6 1.9.7-4L2.2 6.3l4-.6z"/>',
  more: '<circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/>',
  edit: '<path d="M10.5 2.5l3 3L6 13H3v-3z"/>',
  arrowRight: '<path d="M3 8h10M9 4l4 4-4 4"/>',
  enter: '<path d="M13 3v5a2 2 0 0 1-2 2H3M6 7l-3 3 3 3"/>',
  sun: '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/>',
  moon: '<path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/>',
  monitor: '<rect x="1.5" y="2.5" width="13" height="9" rx="1.5"/><path d="M5.5 14h5M8 11.5V14"/>',
  repeat: '<path d="M2.5 7V6a2.5 2.5 0 0 1 2.5-2.5h8M11 1.5l2 2-2 2M13.5 9v1a2.5 2.5 0 0 1-2.5 2.5H3M5 14.5l-2-2 2-2"/>',
  filter: '<path d="M2 3.5h12M4.5 8h7M7 12.5h2"/>',
  sliders: '<path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/>',
  archive: '<rect x="1.5" y="2.5" width="13" height="3" rx="1"/><path d="M2.5 5.5v7a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-7M6.5 8.5h3"/>',
  check: '<path d="m3 8.5 3 3 7-7"/>',
  checkCircle: '<circle cx="8" cy="8" r="6.25"/><path d="m5.5 8.2 1.8 1.8 3.4-3.6"/>',
  undo: '<path d="M5.5 3 2.5 6l3 3M2.5 6H10a3.5 3.5 0 0 1 0 7H7"/>',
  clock: '<circle cx="8" cy="8" r="6.25"/><path d="M8 4.5V8l2.5 1.5"/>',
  send: '<path d="M14 2 7 9M14 2l-4.5 12L7 9 2 6.5z"/>',
  key: '<circle cx="5" cy="11" r="2.5"/><path d="m6.8 9.2 6.7-6.7M11 4.5l1.5 1.5M9.5 6l1 1"/>',
  link: '<path d="M7 9a3 3 0 0 0 4.2 0l2-2A3 3 0 0 0 9 2.8l-.8.8M9 7a3 3 0 0 0-4.2 0l-2 2A3 3 0 0 0 7 13.2l.8-.8"/>',
  bell: '<path d="M4 6.5a4 4 0 0 1 8 0c0 3 1.2 4.3 1.5 4.5h-11C2.8 10.8 4 9.5 4 6.5zM6.5 13a1.6 1.6 0 0 0 3 0"/>',
  chevronLeft: '<path d="m10 3.5-4.5 4.5 4.5 4.5"/>',
  chevronRight: '<path d="m6 3.5 4.5 4.5-4.5 4.5"/>',
  pin: '<path d="M6 2h4l-.5 4 2.5 2.5v1H4v-1L6.5 6zM8 9.5V14"/>',
  note: '<path d="M3.5 2h6l3 3v8.5a.5.5 0 0 1-.5.5H3.5a.5.5 0 0 1-.5-.5v-11a.5.5 0 0 1 .5-.5z"/><path d="M9.5 2v3h3M5.5 8h5M5.5 10.5h3.5"/>',
  today: '<rect x="2" y="3" width="12" height="11" rx="1.5"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3"/><circle cx="8" cy="10.2" r="1.3" fill="currentColor" stroke="none"/>',
};
function icon(name, size = 16) {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
}

// ---------- Markdown ----------
// Soporta: títulos, negrita, cursiva, tachado, código, bloques de código, citas,
// listas (anidadas por sangría), checklists tildables, links, imágenes y separadores.

function safeUrl(u, img) {
  u = u.trim();
  if (/^(https?:|mailto:)/i.test(u)) return u;
  if (img && /^data:image\//i.test(u)) return u;
  return null;
}

function mdInline(src) {
  const tokens = [];
  const put = (html) => `\u0000${tokens.push(html) - 1}\u0000`;
  let s = src
    .replace(/`([^`]+)`/g, (_, c) => put(`<code>${esc(c)}</code>`))
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
      const u = safeUrl(url, true);
      return u ? put(`<img src="${esc(u)}" alt="${esc(alt)}">`) : m;
    })
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) => {
      const u = safeUrl(url);
      return u ? put(`<a href="${esc(u)}" title="${esc(u)}">${esc(text)}</a>`) : m;
    })
    .replace(/\bhttps?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/g, (u) => put(`<a href="${esc(u)}">${esc(u)}</a>`));
  s = esc(s)
    .replace(/\*\*(?=\S)(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)(.+?)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*(?=\S)(.+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?=\S)(.+?)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)(.+?)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => tokens[i]);
}

const MD_LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function renderMarkdown(src, offset = 0) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let html = '';
  let para = [];
  let i = 0;
  const flush = () => {
    if (para.length) html += `<p>${para.map(mdInline).join('<br>')}</p>`;
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (/^\s*```/.test(line)) {
      flush();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      html += `<pre><code>${esc(buf.join('\n'))}</code></pre>`;
    } else if (!line.trim()) {
      flush();
      i++;
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      const n = Math.min(m[1].length, 4);
      html += `<h${n}>${mdInline(m[2])}</h${n}>`;
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      html += '<hr>';
      i++;
    } else if (/^\s*>/.test(line)) {
      flush();
      const start = i;
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
      html += `<blockquote>${renderMarkdown(buf.join('\n'), offset + start)}</blockquote>`;
    } else if (MD_LIST.test(line)) {
      flush();
      html += '<ul class="md-list">';
      while (i < lines.length && (m = lines[i].match(MD_LIST))) {
        const indent = Math.floor(m[1].replace(/\t/g, '  ').length / 2);
        const ordered = /\d/.test(m[2]);
        let body = m[3];
        const task = body.match(/^\[([ xX])\](?:\s+(.*))?$/);
        let cls = ordered ? 'ol' : 'ul';
        let check = '';
        if (task) {
          const done = task[1] !== ' ';
          cls = 'task' + (done ? ' done' : '');
          check = `<input type="checkbox" data-line="${offset + i}"${done ? ' checked' : ''}>`;
          body = task[2] || '';
        }
        const n = ordered ? ` data-n="${parseInt(m[2], 10)}"` : '';
        html += `<li class="${cls}" style="--indent:${indent}"${n}>${check}<span>${mdInline(body)}</span></li>`;
        i++;
      }
      html += '</ul>';
    } else {
      para.push(line);
      i++;
    }
  }
  flush();
  return html;
}

function checklistStats(desc) {
  const items = desc.match(/^\s*(?:>\s*)?[-*+] \[[ xX]\]/gm) || [];
  return { total: items.length, done: items.filter((x) => /\[[xX]\]/.test(x)).length };
}

/** Alterna el checkbox de la línea `n` de un texto markdown. */
function toggleChecklistLine(src, n) {
  const lines = src.split('\n');
  if (lines[n] != null) {
    lines[n] = lines[n].replace(/\[([ xX])\]/, (_, c) => (c === ' ' ? '[x]' : '[ ]'));
  }
  return lines.join('\n');
}
