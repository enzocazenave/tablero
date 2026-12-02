window.addEventListener('error', (e) => toast('⚠ ' + e.message));
window.addEventListener('unhandledrejection', (e) => toast('⚠ ' + e.reason));

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const COLORS = ['#8b8d98', '#5e6ad2', '#26b5ce', '#4cb782', '#f2c94c', '#f2994a', '#eb5757', '#bb87fc'];

let board = { columns: [] };
let filter = '';
let composerCol = null;   // columna con el input de "agregar tarea" abierto
let focusComposer = false;
let openId = null;        // tarea abierta en el modal
let newTaskId = null;     // tarea recién creada desde "Nueva tarea" (se descarta si queda vacía)
let drag = null;          // { type: 'task' | 'col', id, h }
let openMenu = null;
let filesDir = '';
let firstRender = true;

const boardEl = document.getElementById('board');
const $ = (s, el = document) => el.querySelector(s);
const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Íconos estáticos
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon, 14)));
document.querySelectorAll('.search-ic').forEach((el) => (el.innerHTML = icon('search', 14)));
$('#search-clear').innerHTML = icon('x', 12);
$('#help-btn').innerHTML = icon('keyboard');
$('#archive-btn').innerHTML = icon('archive');
$('#settings-btn').innerHTML = icon('sliders');
$('#new-task .btn-ic').innerHTML = icon('plus', 14);
$('#m-archive').innerHTML = icon('archive');
$('#m-delete').innerHTML = icon('trash');
for (const id of ['#m-close', '#help-close', '#settings-close', '#archive-close']) $(id).innerHTML = icon('x');

// ---------- Tema ----------
const THEME_UI = {
  system: { icon: 'monitor', label: 'Tema: sistema' },
  light: { icon: 'sun', label: 'Tema: claro' },
  dark: { icon: 'moon', label: 'Tema: oscuro' },
};
function syncThemeBtn() {
  const ui = THEME_UI[getThemePref()];
  const btn = $('#theme-btn');
  btn.innerHTML = icon(ui.icon);
  btn.title = `${ui.label}  (T)`;
}
function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(getThemePref()) + 1) % THEMES.length];
  setThemePref(next);
  toast(THEME_UI[next].label, { duration: 1500 });
}
$('#theme-btn').onclick = cycleTheme;
document.addEventListener('themechange', syncThemeBtn);
syncThemeBtn();

// ---------- Persistencia ----------
// Se mandan solo las columnas, con la revisión que conocemos: así Rust sabe si
// agregó algo (paleta, repeticiones) que esta ventana todavía no vio.
let saveTimer = null;
let saving = Promise.resolve();
function save(debounce = 0) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saving = invoke('save_board', { columns: board.columns, rev: board.rev || 0 })
      .catch((err) => toast('No se pudo guardar: ' + err));
  }, debounce);
}
/** Guarda ya lo pendiente; antes de pedirle a Rust que cambie el tablero. */
async function flushSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; save(); }
  await saving;
}
async function load() {
  if (saveTimer) await flushSave(); // que no se pierda lo que se estaba tipeando
  board = await invoke('get_board');
  for (const c of board.columns) for (const t of c.tasks) t.attachments ||= [];
  render();
  if (openId) {
    if (!find(openId)) closeModal(true);
    else { renderAttachments(); syncColumnPicker(); syncModalMeta(); }
  }
  if (archiveLayer.classList.contains('open')) renderArchive();
}

function find(id) {
  for (const col of board.columns) {
    const index = col.tasks.findIndex((t) => t.id === id);
    if (index >= 0) return { col, task: col.tasks[index], index };
  }
  return null;
}
function nextMatching(el, sel) {
  let n = el.nextElementSibling;
  while (n && !n.matches(sel)) n = n.nextElementSibling;
  return n;
}
function dueInfo(due) {
  if (!due) return null;
  const d = new Date(due + 'T00:00:00');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((d - today) / 86400000);
  const text = diff === 0 ? 'Hoy' : diff === 1 ? 'Mañana' : diff === -1 ? 'Ayer'
    : d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
  return { text, cls: diff < 0 ? 'late' : diff === 0 ? 'today' : '' };
}

// ---------- Toasts ----------
function toast(msg, opts = {}) {
  const box = $('#toasts');
  if (!box) return;
  box.querySelectorAll('.toast').forEach((t) => dismissToast(t));
  const t = h('div', 'toast');
  t.append(h('span', null, msg));
  if (opts.action) {
    const b = h('button', 'toast-btn', opts.action);
    b.onclick = () => { opts.onAction(); dismissToast(t); };
    t.append(b);
  }
  box.append(t);
  t.timer = setTimeout(() => dismissToast(t), opts.duration || 4500);
}
function dismissToast(t) {
  clearTimeout(t.timer);
  if (t.classList.contains('out')) return;
  t.classList.add('out');
  setTimeout(() => t.remove(), 180);
}

// ---------- Render con animación FLIP ----------
function snapshot() {
  const m = new Map();
  boardEl.querySelectorAll('[data-flip]').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width) m.set(el.dataset.flip, r);
  });
  return m;
}
function playFlip(prev) {
  if (REDUCED_MOTION) return;
  boardEl.querySelectorAll('[data-flip]').forEach((el) => {
    const before = prev.get(el.dataset.flip);
    if (!before) {
      if (!firstRender) {
        el.animate([{ opacity: 0, transform: 'translateY(6px) scale(.98)' }, { opacity: 1, transform: 'none' }],
          { duration: 220, easing: EASE });
      }
      return;
    }
    const after = el.getBoundingClientRect();
    const dx = before.left - after.left, dy = before.top - after.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 260, easing: EASE });
  });
}

function render(prev = snapshot()) {
  const scrolls = {};
  boardEl.querySelectorAll('.column').forEach((c) => (scrolls[c.dataset.id] = $('.tasks', c).scrollTop));
  const left = boardEl.scrollLeft;

  const tile = h('button', 'add-col-tile');
  tile.innerHTML = icon('plus', 14) + '<span>Nueva columna</span>';
  tile.onclick = addColumn;
  boardEl.replaceChildren(...board.columns.map(renderColumn), tile);

  boardEl.scrollLeft = left;
  boardEl.querySelectorAll('.column').forEach((c) => {
    if (scrolls[c.dataset.id]) $('.tasks', c).scrollTop = scrolls[c.dataset.id];
  });
  if (focusComposer) {
    focusComposer = false;
    const ta = $('.composer textarea');
    if (ta) {
      ta.focus();
      const list = $('.tasks', ta.closest('.column'));
      list.scrollTop = list.scrollHeight;
    }
  }
  playFlip(prev);
  if (firstRender) {
    firstRender = false;
    if (!REDUCED_MOTION) {
      boardEl.querySelectorAll('.column').forEach((c, i) =>
        c.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
          { duration: 320, delay: i * 40, easing: EASE, fill: 'backwards' }));
    }
  }
}

function renderColumn(col) {
  const sec = h('section', 'column');
  sec.dataset.id = col.id;
  sec.dataset.flip = 'col:' + col.id;

  const head = h('header', 'col-head');
  head.draggable = true;
  const dot = h('span', 'dot');
  dot.style.background = col.color;
  const title = h('span', 'col-title', col.title);
  title.title = 'Doble click para renombrar';
  title.ondblclick = () => startRename(col);
  const visible = col.tasks.filter((t) => taskMatches(t, filter, col.done));
  const count = h('span', 'count', filter ? `${visible.length}/${col.tasks.length}` : String(col.tasks.length));
  head.append(dot, title);
  if (col.done) {
    sec.classList.add('is-done');
    const mark = h('span', 'done-mark');
    mark.innerHTML = icon('checkCircle', 13);
    const days = board.settings?.archiveDays;
    mark.title = 'Columna de terminadas: no cuenta para vencimientos' +
      (days ? ` y se archiva sola a ${days === 1 ? 'el día' : `los ${days} días`}` : '');
    head.append(mark);
  }
  const star = h('button', 'icon-btn sm star' + (col.focus ? ' on' : ''));
  star.innerHTML = icon('star', 14);
  star.title = col.focus ? 'En foco: aparece en la bandeja y primero en la paleta' : 'Poner en foco';
  star.onclick = (e) => { e.stopPropagation(); col.focus = !col.focus; save(); render(); };
  const add = h('button', 'icon-btn sm');
  add.innerHTML = icon('plus', 14);
  add.title = 'Agregar tarea';
  add.onclick = (e) => { e.stopPropagation(); composerCol = col.id; focusComposer = true; render(); };
  const more = h('button', 'icon-btn sm');
  more.innerHTML = icon('more', 14);
  more.title = 'Opciones de columna';
  more.onclick = (e) => { e.stopPropagation(); columnMenu(col, more); };
  head.append(count, h('span', 'grow'), star, add, more);

  head.addEventListener('dragstart', (e) => {
    drag = { type: 'col', id: col.id };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', col.id);
    setTimeout(() => { sec.classList.add('dragging'); boardEl.insertBefore(colPh, sec); });
  });
  head.addEventListener('dragend', endDrag);

  const list = h('div', 'tasks');
  visible.forEach((t) => list.append(renderCard(t)));
  if (!col.tasks.length && composerCol !== col.id) list.append(h('div', 'empty', 'Sin tareas'));
  sec.append(head, list, renderComposer(col));

  const sched = (board.scheduled || []).filter((t) => t.recur?.column === col.id);
  if (sched.length) {
    const next = sched.map((t) => t.due).sort()[0];
    const b = h('button', 'col-foot');
    b.innerHTML = icon('repeat', 12);
    b.append(`${sched.length} programada${sched.length === 1 ? '' : 's'} · próxima ${dueInfo(next)?.text.toLowerCase() || ''}`);
    b.title = 'Repeticiones que van a aparecer acá';
    b.onclick = () => openArchive('scheduled');
    sec.append(b);
  }
  return sec;
}

const PRIO_TOKENS = ['', 'baja', 'media', 'alta', 'urgente'];
const DUE_TOKEN = { late: '@vencidas', today: '@hoy' };

function renderCard(t) {
  const card = h('article', 'card');
  card.draggable = true;
  card.dataset.id = t.id;
  card.dataset.flip = 'card:' + t.id;

  // Los chips con data-filter filtran el tablero al hacer click.
  const top = h('div', 'card-title');
  if (t.priority) {
    const p = prioIcon(t.priority);
    p.dataset.filter = '!' + PRIO_TOKENS[t.priority];
    p.title += ' · click para filtrar';
    top.append(p);
  }
  top.append(h('span', null, t.title || 'Sin título'));

  const meta = h('div', 'card-meta');
  const due = dueInfo(t.due);
  if (due) {
    const c = h('span', 'chip ' + due.cls);
    c.innerHTML = icon('calendar', 11);
    c.append(due.text);
    if (DUE_TOKEN[due.cls]) { c.dataset.filter = DUE_TOKEN[due.cls]; c.classList.add('clickable'); }
    meta.append(c);
  }
  if (t.recur) {
    const c = h('span', 'chip clickable');
    c.innerHTML = icon('repeat', 11);
    c.append(recurLabel(t.recur));
    c.dataset.filter = '@repite';
    c.title = 'Se repite · click para ver todas las que se repiten';
    meta.append(c);
  }
  const cl = checklistStats(t.description);
  if (cl.total) {
    const c = h('span', 'chip progress' + (cl.done === cl.total ? ' done' : ''));
    c.style.setProperty('--p', cl.done / cl.total);
    c.append(h('span', 'ring'), `${cl.done}/${cl.total}`);
    meta.append(c);
  }
  if (t.attachments?.length) {
    const c = h('span', 'chip');
    c.innerHTML = icon('clip', 11);
    c.append(String(t.attachments.length));
    meta.append(c);
  }
  for (const l of t.labels) {
    const c = h('span', 'chip clickable');
    const d = h('span', 'ldot');
    d.style.background = labelColor(l);
    c.append(d, l);
    c.dataset.filter = '#' + l;
    c.title = `Filtrar por #${l}`;
    meta.append(c);
  }
  card.append(top, meta);

  card.onclick = (e) => {
    const f = e.target.closest('[data-filter]');
    if (f) { e.stopPropagation(); toggleFilterToken(f.dataset.filter); return; }
    openModal(t.id);
  };
  card.addEventListener('dragstart', (e) => {
    drag = { type: 'task', id: t.id, h: card.offsetHeight };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', t.id);
    setTimeout(() => {
      ph.style.setProperty('--h', drag.h + 'px');
      card.parentElement.insertBefore(ph, card);
      card.classList.add('dragging');
    });
  });
  card.addEventListener('dragend', endDrag);
  return card;
}

function renderComposer(col) {
  const wrap = h('div', 'composer');
  if (composerCol !== col.id) {
    const b = h('button', 'add-task');
    b.innerHTML = icon('plus', 14) + '<span>Agregar tarea</span>';
    b.onclick = () => { composerCol = col.id; focusComposer = true; render(); };
    wrap.append(b);
    return wrap;
  }
  const ta = h('textarea');
  ta.rows = 2;
  ta.placeholder = 'Título de la tarea…  #etiqueta  !alta  @mañana';
  const hint = h('div', 'composer-hint');
  hint.innerHTML = '<kbd>Enter</kbd> agregar · <kbd>Esc</kbd> cerrar';
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const { title, labels, priority, due } = parseQuick(ta.value);
      if (!title) return;
      col.tasks.push({ id: uid('t'), title, description: '', priority, labels, due, createdAt: Date.now(), attachments: [] });
      save();
      focusComposer = true;
      render();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      composerCol = null;
      render();
    }
  };
  ta.onblur = () => setTimeout(() => {
    if (composerCol === col.id && !document.activeElement?.closest('.composer')) {
      composerCol = null;
      render();
    }
  }, 120);
  wrap.append(ta, hint);
  return wrap;
}

// ---------- Columnas ----------
function addColumn() {
  const col = { id: uid('c'), title: 'Nueva columna', color: COLORS[board.columns.length % COLORS.length], focus: false, done: false, tasks: [] };
  board.columns.push(col);
  save();
  render();
  boardEl.scrollTo({ left: boardEl.scrollWidth, behavior: REDUCED_MOTION ? 'auto' : 'smooth' });
  startRename(col);
}

function startRename(col) {
  const sec = boardEl.querySelector(`.column[data-id="${col.id}"]`);
  if (!sec) return;
  const head = $('.col-head', sec);
  const title = $('.col-title', sec);
  const input = h('input', 'col-title-input');
  input.value = col.title;
  head.draggable = false;
  title.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (commit && input.value.trim()) { col.title = input.value.trim(); save(); }
    render();
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
  };
  input.onblur = () => finish(true);
}

function moveCol(i, dir) {
  const prev = snapshot();
  const [c] = board.columns.splice(i, 1);
  board.columns.splice(i + dir, 0, c);
  save();
  render(prev);
}

function deleteColumn(col) {
  const prev = snapshot();
  const index = board.columns.indexOf(col);
  board.columns.splice(index, 1);
  save();
  render(prev);
  toast(`Columna «${col.title}» eliminada`, {
    action: 'Deshacer',
    onAction: () => { board.columns.splice(Math.min(index, board.columns.length), 0, col); save(); render(); },
  });
}

function columnMenu(col, anchor) {
  closeMenu();
  const m = h('div', 'menu');
  const item = (label, fn, cls) => {
    const b = h('button', cls, label);
    b.onclick = (e) => { e.stopPropagation(); closeMenu(); fn(); };
    m.append(b);
  };
  item('Renombrar', () => startRename(col));
  const sw = h('div', 'swatches');
  for (const c of COLORS) {
    const s = h('span', 'sw' + (c === col.color ? ' sel' : ''));
    s.style.background = c;
    s.onclick = () => { col.color = c; closeMenu(); save(); render(); };
    sw.append(s);
  }
  m.append(sw);
  item(col.focus ? 'Quitar de foco' : 'Poner en foco', () => { col.focus = !col.focus; save(); render(); });
  item(col.done ? '✓ Columna de terminadas' : 'Marcar como terminadas', () => {
    col.done = !col.done;
    save();
    render();
    toast(col.done
      ? `«${col.title}»: sus tareas no cuentan para vencimientos y se archivan solas`
      : `«${col.title}» ya no es de terminadas`);
  });
  if (col.tasks.length) {
    item(`Archivar ${col.tasks.length === 1 ? 'la tarea' : `las ${col.tasks.length} tareas`}`, () => archiveTasks(col.tasks.map((t) => t.id)));
  }
  const i = board.columns.indexOf(col);
  if (i > 0) item('Mover a la izquierda', () => moveCol(i, -1));
  if (i < board.columns.length - 1) item('Mover a la derecha', () => moveCol(i, 1));
  m.append(h('hr'));
  item('Eliminar columna', () => deleteColumn(col), 'danger');

  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = r.bottom + 6 + 'px';
  m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + 'px';
  openMenu = m;
}
function closeMenu() {
  if (!openMenu) return;
  const m = openMenu;
  openMenu = null;
  m.classList.add('out');
  setTimeout(() => m.remove(), 120);
}
document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target)) closeMenu();
});

// ---------- Drag & drop de tarjetas y columnas ----------
const ph = h('div', 'placeholder');
const colPh = h('div', 'col-placeholder');

function endDrag() {
  document.querySelectorAll('.dragging').forEach((x) => x.classList.remove('dragging'));
  ph.remove();
  colPh.remove();
  drag = null;
}

boardEl.addEventListener('dragover', (e) => {
  if (!drag) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  if (drag.type === 'task') {
    const colEl = e.target.closest('.column');
    if (!colEl) return;
    const list = $('.tasks', colEl);
    const cards = [...list.querySelectorAll('.card:not(.dragging)')];
    const next = cards.find((c) => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    if (next) { if (ph.nextElementSibling !== next) list.insertBefore(ph, next); }
    else if (ph.parentElement !== list || nextMatching(ph, '.card:not(.dragging)')) list.append(ph);
    $('.empty', list)?.remove();
  } else {
    const cols = [...boardEl.querySelectorAll('.column:not(.dragging)')];
    const next = cols.find((c) => { const r = c.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
    const ref = next || $('.add-col-tile', boardEl);
    if (nextMatching(colPh, '.column:not(.dragging), .add-col-tile') !== ref) boardEl.insertBefore(colPh, ref);
  }
});

boardEl.addEventListener('drop', (e) => {
  if (!drag) return;
  e.preventDefault();
  const prev = snapshot();
  const droppedId = drag.id;
  if (drag.type === 'task' && ph.parentElement) {
    prev.set('card:' + drag.id, ph.getBoundingClientRect());
    const target = board.columns.find((c) => c.id === ph.closest('.column').dataset.id);
    const nextCard = nextMatching(ph, '.card:not(.dragging)');
    const src = find(drag.id);
    if (src && target) {
      src.col.tasks.splice(src.index, 1);
      let idx = nextCard ? target.tasks.findIndex((t) => t.id === nextCard.dataset.id) : -1;
      if (idx < 0) idx = target.tasks.length;
      target.tasks.splice(idx, 0, src.task);
    }
  } else if (drag.type === 'col' && colPh.parentElement) {
    prev.set('col:' + drag.id, colPh.getBoundingClientRect());
    const nextCol = nextMatching(colPh, '.column:not(.dragging)');
    const i = board.columns.findIndex((c) => c.id === drag.id);
    const [c] = board.columns.splice(i, 1);
    let idx = nextCol ? board.columns.findIndex((x) => x.id === nextCol.dataset.id) : -1;
    if (idx < 0) idx = board.columns.length;
    board.columns.splice(idx, 0, c);
  }
  endDrag();
  save();
  render(prev);
  const el = boardEl.querySelector(`[data-id="${droppedId}"]`);
  if (el && !REDUCED_MOTION) {
    el.animate([{ transform: 'scale(1.025)' }, { transform: 'none' }], { duration: 240, easing: EASE });
  }
});

// ---------- Archivos: soltar sobre una tarjeta o sobre el modal ----------
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let fileOverCard = null;
function setFileOver(card) {
  if (fileOverCard === card) return;
  fileOverCard?.classList.remove('file-over');
  fileOverCard = card;
  card?.classList.add('file-over');
}
document.addEventListener('dragover', (e) => {
  if (drag || !hasFiles(e)) return;
  e.preventDefault();
  if (openId) {
    $('#modal').classList.add('dropping');
    e.dataTransfer.dropEffect = 'copy';
    return;
  }
  const card = e.target.closest?.('.card');
  setFileOver(card);
  e.dataTransfer.dropEffect = card ? 'copy' : 'none';
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) { setFileOver(null); $('#modal').classList.remove('dropping'); }
});
document.addEventListener('drop', (e) => {
  if (drag || !hasFiles(e)) return;
  e.preventDefault();
  $('#modal').classList.remove('dropping');
  const files = [...e.dataTransfer.files];
  if (openId) uploadFiles(openId, files);
  else if (fileOverCard) uploadFiles(fileOverCard.dataset.id, files);
  setFileOver(null);
});
document.addEventListener('paste', (e) => {
  if (!openId) return;
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  uploadFiles(openId, files.map((f) =>
    f.name && f.name !== 'image.png' ? f : new File([f], `captura-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`, { type: f.type })));
});

async function uploadFiles(taskId, files) {
  let added = 0;
  for (const file of files) {
    if (file.size > 100 * 1024 * 1024) { toast(`«${file.name}» supera los 100 MB`); continue; }
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const att = await invoke('add_attachment', data, {
        headers: {
          'x-task-id': encodeURIComponent(taskId),
          'x-file-name': encodeURIComponent(file.name || 'archivo'),
          'x-mime': encodeURIComponent(file.type || ''),
        },
      });
      const cur = find(taskId);
      if (!cur) return;
      (cur.task.attachments ||= []).push(att);
      added++;
      save();
      render();
      if (openId === taskId) renderAttachments(att.id);
    } catch (err) {
      toast('No se pudo adjuntar: ' + err);
    }
  }
  if (added && openId !== taskId) toast(added === 1 ? 'Archivo adjuntado' : `${added} archivos adjuntados`);
}

// ---------- Modal de tarea ----------
const backdrop = $('#modal-backdrop');
const mTitle = $('#m-title'), mDesc = $('#m-desc'), mView = $('#m-desc-view'), mPrio = $('#m-priority'),
  mDue = $('#m-due'), mLabels = $('#m-labels'), mCol = $('#m-col'), mRecur = $('#m-recur');
mRecur.replaceChildren(...RECUR_OPTIONS.map(([v, label]) => { const o = h('option', null, label); o.value = v; return o; }));

function autosize(el) { el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; }

function showLayer(el) {
  clearTimeout(el.hideTimer);
  el.classList.remove('hidden');
  void el.offsetWidth;
  el.classList.add('open');
}
function hideLayer(el) {
  el.classList.remove('open');
  el.hideTimer = setTimeout(() => el.classList.add('hidden'), REDUCED_MOTION ? 0 : 160);
}

function syncColumnPicker() {
  const f = find(openId);
  if (!f) return;
  mCol.replaceChildren(...board.columns.map((c) => { const o = h('option', null, c.title); o.value = c.id; return o; }));
  mCol.value = f.col.id;
  $('#m-col-dot').style.background = f.col.color;
}
function syncPrioIcon(p) {
  const ic = $('#m-prio-ic');
  ic.replaceChildren();
  if (+p) ic.append(prioIcon(+p));
  else ic.innerHTML = '<span class="prio-none">—</span>';
}

function syncRecur(task) {
  const key = recurKey(task.recur);
  // Una repetición hecha a mano en el JSON que no está en la lista: se muestra igual.
  if (key && !RECUR_OPTIONS.some(([v]) => v === key) && !mRecur.querySelector(`[value="${key}"]`)) {
    const o = h('option', null, recurLabel(task.recur));
    o.value = key;
    mRecur.append(o);
  }
  mRecur.value = key;
  $('#p-recur').classList.toggle('on', !!key);
}

function syncModalMeta() {
  const f = find(openId);
  if (!f) return;
  const { task } = f;
  const parts = ['Creada el ' + new Date(task.createdAt).toLocaleString('es-AR',
    { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })];
  const next = task.recur && (board.scheduled || []).find((s) => s.recur?.series === task.recur.series);
  if (next) parts.push(`Próxima repetición: ${new Date(next.due + 'T00:00:00').toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' })}`);
  else if (task.recur) parts.push('Al terminarla se programa la próxima');
  $('#m-meta').textContent = parts.join(' · ');
}

function openModal(id, { focusTitle = false } = {}) {
  const f = find(id);
  if (!f) return;
  closeMenu();
  if (openId && openId !== id) discardIfEmpty();
  openId = id;
  const { task } = f;
  mTitle.value = task.title;
  mDesc.value = task.description;
  mPrio.value = String(task.priority);
  syncPrioIcon(task.priority);
  mDue.value = task.due || '';
  mLabels.value = task.labels.join(', ');
  syncRecur(task);
  syncColumnPicker();
  syncModalMeta();
  stopEditDesc(false);
  renderAttachments();
  showLayer(backdrop);
  autosize(mTitle);
  $('.m-body').scrollTop = 0;
  if (focusTitle || !task.title) mTitle.focus();
}

function discardIfEmpty() {
  if (newTaskId !== openId) return;
  newTaskId = null;
  const f = find(openId);
  if (f && !f.task.title.trim() && !f.task.description.trim() && !f.task.attachments.length) {
    f.col.tasks.splice(f.index, 1);
    save();
    render();
  }
}

function closeModal(silent) {
  if (!openId) return;
  if (!silent) discardIfEmpty();
  if (!mDesc.classList.contains('hidden')) stopEditDesc(true);
  openId = null;
  newTaskId = null;
  hideLayer(backdrop);
  if (saveTimer) save();
}

function newTask(colId) {
  if (!board.columns.length) addColumnSilently();
  const col = board.columns.find((c) => c.id === colId) || board.columns[0];
  const t = { id: uid('t'), title: '', description: '', priority: 0, labels: [], due: null, createdAt: Date.now(), attachments: [] };
  col.tasks.push(t);
  render();
  newTaskId = t.id;
  openModal(t.id, { focusTitle: true });
}
function addColumnSilently() {
  board.columns.push({ id: uid('c'), title: 'Por hacer', color: COLORS[1], focus: false, done: false, tasks: [] });
}

function deleteTask(id) {
  const f = find(id);
  if (!f) return;
  const colId = f.col.id;
  const index = f.index;
  const task = f.task;
  if (openId === id) { newTaskId = null; closeModal(true); }
  const prev = snapshot();
  f.col.tasks.splice(f.index, 1);
  save();
  render(prev);
  if (!task.title.trim() && !task.description.trim()) return;
  toast(`«${task.title || 'Sin título'}» eliminada`, {
    action: 'Deshacer',
    onAction: () => {
      const col = board.columns.find((c) => c.id === colId) || board.columns[0];
      if (!col) return;
      col.tasks.splice(Math.min(index, col.tasks.length), 0, task);
      save();
      render();
    },
  });
}

const edit = (fn, debounce = 300) => () => {
  const f = find(openId);
  if (!f) return;
  fn(f.task);
  save(debounce);
  render();
};
mTitle.addEventListener('input', edit((t) => { t.title = mTitle.value.replace(/\n/g, ' '); autosize(mTitle); }));
mTitle.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); startEditDesc(); } });
mPrio.addEventListener('change', edit((t) => { t.priority = Number(mPrio.value); syncPrioIcon(t.priority); }, 0));
mDue.addEventListener('change', edit((t) => (t.due = mDue.value || null), 0));
mRecur.addEventListener('change', edit((t) => {
  if (!mRecur.value) {
    t.recur = null;
  } else {
    const [unit, every] = mRecur.value.split(':');
    const f = find(t.id);
    // Reaparece en la columna actual (o, si es de terminadas, en la primera que no lo sea).
    const home = f && !f.col.done ? f.col : board.columns.find((c) => !c.done) || f?.col;
    t.recur = { unit, every: +every, series: t.recur?.series || t.id, column: t.recur?.column || home?.id || '' };
    if (!t.due && unit !== 'day' && unit !== 'weekday') {
      t.due = isoDate();
      mDue.value = t.due;
    }
  }
  syncRecur(t);
  syncModalMeta();
}, 0));
mLabels.addEventListener('input', edit((t) => (t.labels = mLabels.value.split(',')
  .map((s) => s.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))));
mCol.addEventListener('change', () => {
  const f = find(openId);
  const to = board.columns.find((c) => c.id === mCol.value);
  if (!f || !to) return;
  const prev = snapshot();
  f.col.tasks.splice(f.index, 1);
  to.tasks.push(f.task);
  $('#m-col-dot').style.background = to.color;
  save();
  render(prev);
});
$('#m-delete').onclick = () => deleteTask(openId);
$('#m-archive').onclick = () => {
  const id = openId;
  newTaskId = null;
  closeModal(true);
  archiveTasks([id]);
};
$('#m-close').onclick = () => closeModal();
backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) closeModal(); });

// ----- Descripción: vista Markdown ↔ edición -----
function renderDescView() {
  const f = find(openId);
  const src = f ? f.task.description : '';
  mView.innerHTML = src.trim() ? renderMarkdown(src) : '<p class="md-empty">Agregá una descripción…</p>';
}
function startEditDesc() {
  mView.classList.add('hidden');
  mDesc.classList.remove('hidden');
  autosize(mDesc);
  mDesc.focus();
  mDesc.setSelectionRange(mDesc.value.length, mDesc.value.length);
}
function stopEditDesc(commit) {
  if (commit) {
    const f = find(openId);
    if (f && f.task.description !== mDesc.value) { f.task.description = mDesc.value; save(); render(); }
  }
  mDesc.classList.add('hidden');
  mView.classList.remove('hidden');
  renderDescView();
}
mView.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (a) {
    e.preventDefault();
    invoke('open_external', { url: a.getAttribute('href') }).catch((err) => toast(String(err)));
    return;
  }
  const cb = e.target.closest('input[type=checkbox]');
  if (cb) {
    const f = find(openId);
    if (!f) return;
    f.task.description = toggleChecklistLine(f.task.description, +cb.dataset.line);
    mDesc.value = f.task.description;
    save();
    render();
    requestAnimationFrame(renderDescView);
    return;
  }
  if (getSelection().toString()) return;
  startEditDesc();
});
mDesc.addEventListener('input', edit((t) => { t.description = mDesc.value; autosize(mDesc); }));
mDesc.addEventListener('blur', () => setTimeout(() => {
  if (openId && document.activeElement !== mDesc && !mDesc.classList.contains('hidden')) stopEditDesc(true);
}, 0));
mDesc.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || (e.key === 'Enter' && e.ctrlKey)) {
    e.preventDefault();
    e.stopPropagation();
    mDesc.blur();
    return;
  }
  if (e.ctrlKey && (e.key === 'b' || e.key === 'i')) {
    e.preventDefault();
    const mark = e.key === 'b' ? '**' : '*';
    const { selectionStart: s, selectionEnd: en, value } = mDesc;
    document.execCommand('insertText', false, mark + value.slice(s, en) + mark);
    if (s === en) mDesc.setSelectionRange(s + mark.length, s + mark.length);
    return;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    document.execCommand('insertText', false, '  ');
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    // Continuar listas / checklists automáticamente
    const { selectionStart: s, value } = mDesc;
    const lineStart = value.lastIndexOf('\n', s - 1) + 1;
    const line = value.slice(lineStart, s);
    const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/);
    if (!m) return;
    e.preventDefault();
    if (!m[4].trim()) {
      // Ítem vacío: termina la lista
      mDesc.setSelectionRange(lineStart, s);
      document.execCommand('insertText', false, '');
      return;
    }
    let bullet = m[2];
    if (/\d/.test(bullet)) bullet = parseInt(bullet, 10) + 1 + bullet.slice(-1);
    document.execCommand('insertText', false, `\n${m[1]}${bullet} ${m[3] ? '[ ] ' : ''}`);
  }
});

// ----- Adjuntos -----
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
function renderAttachments(highlightId) {
  const f = find(openId);
  const list = $('#m-atts');
  if (!f) return;
  const atts = f.task.attachments || [];
  $('#m-att-count').textContent = atts.length ? String(atts.length) : '';
  list.replaceChildren();
  if (!atts.length) {
    const empty = h('button', 'atts-empty');
    empty.innerHTML = icon('clip', 14) + '<span>Arrastrá archivos acá, pegá una imagen o hacé click para elegir</span>';
    empty.onclick = () => $('#file-input').click();
    list.append(empty);
    return;
  }
  const sep = filesDir.includes('\\') ? '\\' : '/';
  for (const a of atts) {
    const el = h('div', 'att');
    el.title = `${a.name} · ${fmtSize(a.size)}\nClick para abrir`;
    const thumb = h('div', 'att-thumb');
    const ext = (a.name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || 'file').toUpperCase();
    const extEl = () => h('span', 'att-ext', ext);
    if ((a.mime?.startsWith('image/') || IMG_EXT.test(a.name)) && filesDir) {
      const img = new Image();
      img.loading = 'lazy';
      img.src = convertFileSrc(`${filesDir}${sep}${f.task.id}${sep}${a.file}`);
      img.onerror = () => thumb.replaceChildren(extEl());
      thumb.append(img);
    } else thumb.append(extEl());
    const info = h('div', 'att-info');
    info.append(h('div', 'att-name', a.name), h('div', 'att-size', fmtSize(a.size)));
    const actions = h('div', 'att-actions');
    const reveal = h('button', 'icon-btn sm');
    reveal.innerHTML = icon('folder', 14);
    reveal.title = 'Mostrar en la carpeta';
    reveal.onclick = (e) => { e.stopPropagation(); openAttachment(f.task.id, a, true); };
    const rm = h('button', 'icon-btn sm danger');
    rm.innerHTML = icon('x', 14);
    rm.title = 'Quitar adjunto';
    rm.onclick = (e) => { e.stopPropagation(); removeAttachment(f.task.id, a.id); };
    actions.append(reveal, rm);
    el.append(thumb, info, actions);
    el.onclick = () => openAttachment(f.task.id, a, false);
    list.append(el);
    if (a.id === highlightId && !REDUCED_MOTION) {
      el.animate([{ opacity: 0, transform: 'scale(.94)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: EASE });
    }
  }
}
function openAttachment(taskId, a, reveal) {
  invoke('open_attachment', { taskId, file: a.file, reveal }).catch((err) => toast(String(err)));
}
function removeAttachment(taskId, attId) {
  const f = find(taskId);
  if (!f) return;
  const i = f.task.attachments.findIndex((a) => a.id === attId);
  const [a] = f.task.attachments.splice(i, 1);
  save();
  render();
  renderAttachments();
  toast(`«${a.name}» quitado`, {
    action: 'Deshacer',
    onAction: () => {
      const cur = find(taskId);
      if (!cur) return;
      cur.task.attachments.splice(Math.min(i, cur.task.attachments.length), 0, a);
      save();
      render();
      if (openId === taskId) renderAttachments(a.id);
    },
  });
}
$('#m-attach').onclick = () => $('#file-input').click();
$('#file-input').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (openId && files.length) uploadFiles(openId, files);
});

// ---------- Archivo ----------
async function archiveTasks(ids) {
  if (!ids.length) return;
  await flushSave();
  const prev = snapshot();
  try {
    const n = await invoke('archive_tasks', { ids });
    await load();
    render(prev);
    toast(n === 1 ? 'Tarea archivada' : `${n} tareas archivadas`, {
      action: 'Deshacer',
      onAction: async () => {
        for (const id of ids) await invoke('restore_archived', { id }).catch(() => {});
      },
    });
  } catch (err) {
    toast('No se pudo archivar: ' + err);
  }
}

const archiveLayer = $('#archive-backdrop');
const archiveSearch = $('#archive-search');
let archiveTab = 'archive';

function openArchive(tab = archiveTab) {
  archiveTab = tab;
  archiveSearch.value = '';
  renderArchive();
  showLayer(archiveLayer);
  archiveSearch.focus();
}
const closeArchive = () => hideLayer(archiveLayer);

function fmtDay(iso) {
  return new Date(iso + 'T00:00:00').toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short' });
}
function fmtStamp(ms) {
  return new Date(ms).toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric' });
}

function renderArchive() {
  const archived = [...(board.archive || [])].sort((a, b) => b.archivedAt - a.archivedAt);
  const scheduled = [...(board.scheduled || [])].sort((a, b) => (a.due || '').localeCompare(b.due || ''));
  for (const tab of archiveLayer.querySelectorAll('.tab')) {
    const isArchive = tab.dataset.tab === 'archive';
    tab.textContent = isArchive ? 'Archivadas' : 'Programadas';
    tab.append(h('span', 'count', String(isArchive ? archived.length : scheduled.length)));
    tab.classList.toggle('on', tab.dataset.tab === archiveTab);
    tab.setAttribute('aria-selected', tab.dataset.tab === archiveTab);
  }
  $('#archive-clear').classList.toggle('hidden', archiveTab !== 'archive' || !archived.length);

  const q = archiveSearch.value.trim();
  const list = $('#archive-list');
  list.replaceChildren();
  const colName = (id) => board.columns.find((c) => c.id === id)?.title;

  const rows = archiveTab === 'archive'
    ? archived.filter((a) => taskMatches(a.task, q, true)).map((a) => {
      const row = archiveRow(a.task, `${a.columnTitle || colName(a.column) || '—'} · archivada el ${fmtStamp(a.archivedAt)}`);
      rowAction(row, 'undo', 'Restaurar', () => invoke('restore_archived', { id: a.task.id }).then(() => toast(`«${a.task.title}» restaurada`)));
      rowAction(row, 'trash', 'Eliminar para siempre', () => invoke('delete_archived', { ids: [a.task.id] }), 'danger');
      return row;
    })
    : scheduled.filter((t) => taskMatches(t, q)).map((t) => {
      const row = archiveRow(t, `Aparece el ${fmtDay(t.due)} en ${colName(t.recur?.column) || 'la primera columna'} · ${recurLabel(t.recur).toLowerCase()}`);
      rowAction(row, 'arrowRight', 'Mostrar ahora', () => invoke('release_now', { id: t.id }).then(() => toast(`«${t.title}» agregada al tablero`)));
      rowAction(row, 'x', 'Cancelar: deja de repetirse', () => invoke('cancel_scheduled', { id: t.id }).then(() => toast(`«${t.title}» ya no se repite`)), 'danger');
      return row;
    });

  if (!rows.length) {
    const empty = h('div', 'archive-empty');
    empty.textContent = q ? 'Sin resultados'
      : archiveTab === 'archive'
        ? 'Todavía no hay tareas archivadas. Las de columnas de terminadas se archivan solas según la configuración.'
        : 'No hay repeticiones programadas. Elegí “Se repite” en una tarea: al terminarla, la próxima queda acá hasta su fecha.';
    list.append(empty);
  } else list.append(...rows);
}

function archiveRow(t, sub) {
  const row = h('div', 'arow');
  const main = h('div', 'arow-main');
  const title = h('div', 'arow-title');
  if (t.priority) title.append(prioIcon(t.priority));
  title.append(h('span', null, t.title || 'Sin título'));
  for (const l of t.labels.slice(0, 3)) {
    const c = h('span', 'chip');
    const d = h('span', 'ldot');
    d.style.background = labelColor(l);
    c.append(d, l);
    title.append(c);
  }
  main.append(title, h('div', 'arow-sub', sub));
  row.append(main, h('div', 'arow-actions'));
  return row;
}
function rowAction(row, ic, label, fn, cls = '') {
  const b = h('button', 'icon-btn sm ' + cls);
  b.innerHTML = icon(ic, 14);
  b.title = label;
  b.onclick = () => fn().catch((err) => toast(String(err)));
  $('.arow-actions', row).append(b);
}

archiveLayer.querySelectorAll('.tab').forEach((tab) => (tab.onclick = () => { archiveTab = tab.dataset.tab; renderArchive(); }));
archiveSearch.addEventListener('input', renderArchive);
$('#archive-btn').onclick = () => openArchive();
$('#archive-close').onclick = closeArchive;
archiveLayer.addEventListener('mousedown', (e) => { if (e.target === archiveLayer) closeArchive(); });
$('#archive-clear').onclick = () => {
  const items = [...(board.archive || [])];
  if (!items.length) return;
  invoke('delete_archived', { ids: items.map((a) => a.task.id) })
    .then(() => toast(`Archivo vaciado (${items.length})`))
    .catch((err) => toast(String(err)));
};

// ---------- Filtros ----------
function filterTokens() { return search.value.trim().split(/\s+/).filter(Boolean); }
function toggleFilterToken(token) {
  const tokens = filterTokens();
  const lower = token.toLowerCase();
  const i = tokens.findIndex((t) => t.toLowerCase() === lower);
  if (i >= 0) tokens.splice(i, 1);
  else tokens.push(token);
  search.value = tokens.join(' ');
  syncSearch();
}

function filterMenu(anchor, instant = false) {
  if (instant && openMenu) { openMenu.remove(); openMenu = null; } else closeMenu();
  const active = new Set(filterTokens().map((t) => t.toLowerCase()));
  const m = h('div', 'menu filter-menu');
  const section = (name) => m.append(h('div', 'menu-label', name));
  const item = (token, label, extra, count) => {
    const b = h('button', 'menu-check' + (active.has(token.toLowerCase()) ? ' on' : ''));
    const mark = h('span', 'menu-mark');
    mark.innerHTML = icon('check', 12);
    b.append(mark);
    if (extra) b.append(extra);
    b.append(h('span', 'grow', label));
    if (count != null) b.append(h('span', 'count', String(count)));
    b.onclick = (e) => { e.stopPropagation(); toggleFilterToken(token); filterMenu(anchor, true); };
    m.append(b);
  };
  const all = board.columns.flatMap((c) => c.tasks.map((t) => [t, c.done]));
  const countOf = (token) => all.filter(([t, done]) => taskMatches(t, token, done)).length;

  section('Vencimiento');
  for (const [k, f] of Object.entries(DUE_FILTERS)) item('@' + k, f.label, null, countOf('@' + k));
  item('@repite', 'Se repiten', null, countOf('@repite'));
  section('Prioridad');
  for (let p = 4; p >= 1; p--) item('!' + PRIO_TOKENS[p], PRIO_NAMES[p], prioIcon(p), countOf('!' + PRIO_TOKENS[p]));
  const labels = [...new Set(all.flatMap(([t]) => t.labels))].sort();
  if (labels.length) {
    section('Etiquetas');
    const box = h('div', 'menu-scroll');
    m.append(box);
    for (const l of labels) {
      const d = h('span', 'ldot');
      d.style.background = labelColor(l);
      item('#' + l, l, d, all.filter(([t]) => t.labels.includes(l)).length);
      box.append(m.lastChild);
    }
  }
  if (active.size) {
    m.append(h('hr'));
    const clear = h('button', null, 'Quitar filtros');
    clear.onclick = (e) => { e.stopPropagation(); search.value = ''; syncSearch(); closeMenu(); };
    m.append(clear);
  }

  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = r.bottom + 6 + 'px';
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.transformOrigin = 'top left';
  if (instant) m.style.animation = 'none';
  openMenu = m;
}
$('#filter-btn').onclick = (e) => {
  e.stopPropagation();
  if (openMenu?.classList.contains('filter-menu')) closeMenu();
  else filterMenu($('#filter-btn'));
};

// ---------- Configuración ----------
const settingsLayer = $('#settings-backdrop');
const sAutostart = $('#s-autostart'), sNotify = $('#s-notify'), sArchive = $('#s-archive');

function renderThemeSegmented() {
  const box = $('#s-theme');
  const pref = getThemePref();
  box.replaceChildren(...THEMES.map((t) => {
    const b = h('button', t === pref ? 'on' : '');
    b.innerHTML = icon(THEME_UI[t].icon, 14);
    b.append({ system: 'Sistema', light: 'Claro', dark: 'Oscuro' }[t]);
    b.onclick = () => { setThemePref(t); renderThemeSegmented(); };
    return b;
  }));
}
async function syncSettings() {
  const s = await invoke('get_settings');
  sAutostart.checked = s.autostart;
  sNotify.checked = s.notify;
  sArchive.value = String(s.archiveDays);
  if (!sArchive.value) { // valor que no está en la lista
    const o = h('option', null, `Después de ${s.archiveDays} días`);
    o.value = String(s.archiveDays);
    sArchive.append(o);
    sArchive.value = o.value;
  }
}
async function pushSettings() {
  try {
    await flushSave();
    await invoke('set_settings', {
      settings: { autostart: sAutostart.checked, notify: sNotify.checked, archiveDays: +sArchive.value },
    });
  } catch (err) {
    toast(String(err));
  }
  syncSettings();
}
for (const el of [sAutostart, sNotify, sArchive]) el.addEventListener('change', pushSettings);
const openSettings = () => { syncSettings(); renderThemeSegmented(); showLayer(settingsLayer); };
const closeSettings = () => hideLayer(settingsLayer);
$('#settings-btn').onclick = openSettings;
$('#settings-close').onclick = closeSettings;
settingsLayer.addEventListener('mousedown', (e) => { if (e.target === settingsLayer) closeSettings(); });
document.addEventListener('themechange', () => { if (settingsLayer.classList.contains('open')) renderThemeSegmented(); });

// ---------- Ayuda ----------
const helpLayer = $('#help-backdrop');
const openHelp = () => showLayer(helpLayer);
const closeHelp = () => hideLayer(helpLayer);
$('#help-btn').onclick = openHelp;
$('#help-close').onclick = closeHelp;
helpLayer.addEventListener('mousedown', (e) => { if (e.target === helpLayer) closeHelp(); });

// ---------- Topbar y teclado ----------
$('#new-task').onclick = () => newTask();
const search = $('#search');
const syncSearch = () => {
  filter = search.value.trim();
  search.parentElement.classList.toggle('has-value', !!filter);
  $('#filter-btn').classList.toggle('active', filterTokens().some((t) => /^[#!@]./.test(t)));
  render();
};
search.addEventListener('input', syncSearch);
$('#search-clear').onclick = (e) => { e.preventDefault(); search.value = ''; syncSearch(); search.focus(); };

document.addEventListener('keydown', (e) => {
  const active = document.activeElement;
  const typing = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
  if (e.key === 'Escape') {
    if (openMenu) return closeMenu();
    if (helpLayer.classList.contains('open')) return closeHelp();
    if (settingsLayer.classList.contains('open')) return closeSettings();
    if (archiveLayer.classList.contains('open')) {
      if (active === archiveSearch && archiveSearch.value) { archiveSearch.value = ''; renderArchive(); return; }
      return closeArchive();
    }
    if (openId) return closeModal();
    if (active === search && search.value) { search.value = ''; syncSearch(); return; }
    if (typing) active.blur();
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); search.focus(); search.select(); return; }
  const layerOpen = [helpLayer, settingsLayer, archiveLayer].some((l) => l.classList.contains('open'));
  if (typing || e.ctrlKey || e.metaKey || e.altKey || openId || layerOpen) return;
  if (e.key.toLowerCase() === 'n') { e.preventDefault(); newTask(); }
  else if (e.key === '/') { e.preventDefault(); search.focus(); }
  else if (e.key === '?') { e.preventDefault(); openHelp(); }
  else if (e.key.toLowerCase() === 't') { e.preventDefault(); cycleTheme(); }
  else if (e.key.toLowerCase() === 'f') { e.preventDefault(); filterMenu($('#filter-btn')); }
});

// ---------- Eventos desde Rust ----------
listen('board-updated', load);
listen('settings-updated', () => { if (settingsLayer.classList.contains('open')) syncSettings(); });
listen('open-task', (e) => {
  closeMenu();
  closeHelp();
  closeSettings();
  closeArchive();
  openModal(e.payload);
  const card = boardEl.querySelector(`.card[data-id="${e.payload}"]`);
  if (card) {
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1200);
  }
});

invoke('attachments_dir').then((d) => (filesDir = d));
load();
