window.addEventListener('error', (e) => toast('⚠ ' + e.message));
window.addEventListener('unhandledrejection', (e) => toast('⚠ ' + e.reason));

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const COLORS = ['#8b8d98', '#5e6ad2', '#26b5ce', '#4cb782', '#f2c94c', '#f2994a', '#eb5757', '#bb87fc'];

let board = { columns: [], projects: [] };
let view = localStorage.getItem('tablero.view') || ''; // 'today' o el id de un proyecto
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
const todayEl = document.getElementById('today');
const calEl = document.getElementById('calendar');
const notesEl = document.getElementById('notes');
const sidebarEl = document.getElementById('sidebar');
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
    saving = invoke('save_board', { columns: board.columns, projects: board.projects, rev: board.rev || 0 })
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
  board.projects ||= [];
  board.events ||= [];
  board.notes ||= [];
  if (isProjectView() && !board.projects.some((p) => p.id === view)) view = board.projects[0]?.id || '';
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
const dueInfo = dueText;

// ---------- Proyectos ----------
const projectOf = (id) => board.projects.find((p) => p.id === id);
const projCols = (pid = view) => board.columns.filter((c) => c.project === pid);
/** Columnas que se ven: las del proyecto activo, o todas en "Hoy". */
const scopeCols = () => (isProjectView() ? projCols() : board.columns);
const isProjectView = () => !['today', 'calendar', 'notes'].includes(view);
function setView(v) {
  if (v === view) return;
  if (composerCol) composerCol = null;
  if (view === 'notes') leaveNote();
  view = v;
  localStorage.setItem('tablero.view', v);
  firstRender = true;
  render(new Map());
  boardEl.scrollLeft = 0;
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
  renderSidebar();
  boardEl.classList.toggle('hidden', !isProjectView());
  todayEl.classList.toggle('hidden', view !== 'today');
  calEl.classList.toggle('hidden', view !== 'calendar');
  notesEl.classList.toggle('hidden', view !== 'notes');
  search.placeholder = { notes: 'Buscar notas', calendar: 'Buscar en el calendario' }[view] || 'Buscar tareas';
  if (view === 'notes') { renderNotes(); firstRender = false; return; }
  if (view === 'today') { renderToday(); firstRender = false; return; }
  if (view === 'calendar') { renderCalendar(); firstRender = false; return; }
  const scrolls = {};
  boardEl.querySelectorAll('.column').forEach((c) => (scrolls[c.dataset.id] = $('.tasks', c).scrollTop));
  const left = boardEl.scrollLeft;

  const tile = h('button', 'add-col-tile');
  tile.innerHTML = icon('plus', 14) + '<span>Nueva columna</span>';
  tile.onclick = addColumn;
  boardEl.replaceChildren(...projCols().map(renderColumn), tile);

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
  const due = dueInfo(t.due, t.time);
  if (due) {
    const c = h('span', 'chip ' + due.cls);
    c.innerHTML = icon(t.time ? 'bell' : 'calendar', 11);
    c.append(due.text);
    const token = due.diff < 0 ? DUE_TOKEN.late : due.diff === 0 ? DUE_TOKEN.today : null;
    if (token) { c.dataset.filter = token; c.classList.add('clickable'); }
    if (t.time) c.title = `Te avisa a las ${t.time}`;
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
  ta.placeholder = 'Título de la tarea…  #etiqueta  !alta  @mañana  @18:00';
  const hint = h('div', 'composer-hint');
  hint.innerHTML = '<kbd>Enter</kbd> agregar · <kbd>Esc</kbd> cerrar';
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const { title, labels, priority, due, time } = parseQuick(ta.value);
      if (!title) return;
      col.tasks.push({ id: uid('t'), title, description: '', priority, labels, due, time, createdAt: Date.now(), attachments: [] });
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
  const col = { id: uid('c'), title: 'Nueva columna', color: COLORS[projCols().length % COLORS.length], focus: false, done: false, project: view, tasks: [] };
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

/** Intercambia la columna con su vecina dentro del mismo proyecto. */
function moveCol(col, dir) {
  const cols = projCols(col.project);
  const other = cols[cols.indexOf(col) + dir];
  if (!other) return;
  const prev = snapshot();
  const a = board.columns.indexOf(col), b = board.columns.indexOf(other);
  [board.columns[a], board.columns[b]] = [other, col];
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
  const cols = projCols(col.project);
  const i = cols.indexOf(col);
  if (i > 0) item('Mover a la izquierda', () => moveCol(col, -1));
  if (i < cols.length - 1) item('Mover a la derecha', () => moveCol(col, 1));
  const others = board.projects.filter((p) => p.id !== col.project);
  if (others.length) {
    m.append(h('hr'), h('div', 'menu-label', 'Mover columna a'));
    for (const p of others) {
      const b = h('button', 'menu-project');
      const d = h('span', 'dot');
      d.style.background = p.color;
      b.append(d, h('span', null, p.name));
      b.onclick = (e) => {
        e.stopPropagation();
        closeMenu();
        // Al final de las columnas del otro proyecto
        board.columns.splice(board.columns.indexOf(col), 1);
        const last = projCols(p.id).at(-1);
        col.project = p.id;
        board.columns.splice(last ? board.columns.indexOf(last) + 1 : board.columns.length, 0, col);
        save();
        render();
        toast(`«${col.title}» ahora está en ${p.name}`);
      };
      m.append(b);
    }
  }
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
  document.querySelectorAll('.drop-over').forEach((x) => x.classList.remove('drop-over'));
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
  mDue = $('#m-due'), mTime = $('#m-time'), mLabels = $('#m-labels'), mCol = $('#m-col'), mProj = $('#m-proj'), mRecur = $('#m-recur');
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
  const multi = board.projects.length > 1;
  $('#m-proj-pick').classList.toggle('hidden', !multi);
  $('#m-proj-sep').classList.toggle('hidden', !multi);
  if (multi) {
    mProj.replaceChildren(...board.projects.map((p) => { const o = h('option', null, p.name); o.value = p.id; return o; }));
    mProj.value = f.col.project;
    $('#m-proj-dot').style.background = projectOf(f.col.project)?.color || '';
  }
  mCol.replaceChildren(...projCols(f.col.project).map((c) => { const o = h('option', null, c.title); o.value = c.id; return o; }));
  mCol.value = f.col.id;
  $('#m-col-dot').style.background = f.col.color;
}

/** Mueve una tarea al final de otra columna (de cualquier proyecto). */
function moveTaskTo(id, colId) {
  const f = find(id);
  const to = board.columns.find((c) => c.id === colId);
  if (!f || !to || f.col === to) return;
  const prev = snapshot();
  f.col.tasks.splice(f.index, 1);
  to.tasks.push(f.task);
  // Si se repite, las próximas aparecen donde está ahora.
  if (f.task.recur && !to.done) f.task.recur.column = to.id;
  save();
  render(prev);
  if (openId === id) syncColumnPicker();
}

/** A otro proyecto: a la columna que se llama igual, o a la primera que no sea de terminadas. */
function moveTaskToProject(id, pid) {
  const f = find(id);
  if (!f || f.col.project === pid) return;
  if (!projCols(pid).length) addColumnSilently(pid);
  const cols = projCols(pid);
  const same = cols.find((c) => c.title.toLowerCase() === f.col.title.toLowerCase() && c.done === f.col.done);
  const to = same || cols.find((c) => !c.done) || cols[0];
  moveTaskTo(id, to.id);
  const p = projectOf(pid);
  if (openId !== id) toast(`«${f.task.title || 'Sin título'}» → ${p.name} · ${to.title}`, { action: 'Ver', onAction: () => { setView(pid); openModal(id); } });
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
  mTime.value = task.time || '';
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

/** En un proyecto: a su primera columna. En "Hoy": al primer proyecto, para hoy. */
function newTask(colId) {
  const pid = isProjectView() ? view : board.projects[0]?.id;
  if (!projCols(pid).length) addColumnSilently(pid);
  const cols = projCols(pid);
  const col = board.columns.find((c) => c.id === colId)
    || (!isProjectView() ? cols.find((c) => !c.done) : null) || cols[0];
  const t = { id: uid('t'), title: '', description: '', priority: 0, labels: [], due: view === 'today' ? isoDate() : null, createdAt: Date.now(), attachments: [] };
  col.tasks.push(t);
  render();
  newTaskId = t.id;
  openModal(t.id, { focusTitle: true });
}
function addColumnSilently(pid) {
  board.columns.push({ id: uid('c'), title: 'Por hacer', color: COLORS[1], focus: false, done: false, project: pid, tasks: [] });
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
mDue.addEventListener('change', edit((t) => {
  t.due = mDue.value || null;
  if (!t.due) { t.time = null; mTime.value = ''; }
}, 0));
mTime.addEventListener('change', edit((t) => {
  t.time = mTime.value || null;
  if (t.time && !t.due) { t.due = isoDate(t.time > nowHM() ? 0 : 1); mDue.value = t.due; }
}, 0));
mRecur.addEventListener('change', edit((t) => {
  if (!mRecur.value) {
    t.recur = null;
  } else {
    const [unit, every] = mRecur.value.split(':');
    const f = find(t.id);
    // Reaparece en la columna actual (o, si es de terminadas, en la primera que no lo sea).
    const home = f && !f.col.done ? f.col : (f && projCols(f.col.project).find((c) => !c.done)) || f?.col;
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
mCol.addEventListener('change', () => moveTaskTo(openId, mCol.value));
mProj.addEventListener('change', () => moveTaskToProject(openId, mProj.value));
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

// ---------- Barra lateral: Hoy y proyectos ----------
let renamingProject = null;
const openCount = (pid) => projCols(pid).filter((c) => !c.done).reduce((n, c) => n + c.tasks.length, 0);

/** Lo pendiente de todos los proyectos, agrupado para la vista "Hoy". */
function todayBuckets(q = filter) {
  const today = isoDate(), week = isoDate(7);
  const late = [], now = [], soon = [], doing = [];
  for (const col of board.columns) {
    if (col.done) continue;
    for (const t of col.tasks) {
      if (!taskMatches(t, q, false)) continue;
      const e = { t, col };
      if (t.due && t.due < today) late.push(e);
      else if (t.due === today) now.push(e);
      else if (t.due && t.due <= week) soon.push(e);
      else if (col.focus) doing.push(e);
    }
  }
  // Con hora primero (en orden), después por prioridad.
  const byWhen = (a, b) => (a.t.due || '').localeCompare(b.t.due || '')
    || (a.t.time || '99').localeCompare(b.t.time || '99') || b.t.priority - a.t.priority;
  late.sort(byWhen); now.sort(byWhen); soon.sort(byWhen);
  doing.sort((a, b) => b.t.priority - a.t.priority);
  return { late, now, soon, doing };
}

function renderSidebar() {
  const b = todayBuckets('');
  const hoy = sideItem(view === 'today');
  hoy.innerHTML = icon('today', 15);
  hoy.append(h('span', 'side-name', 'Hoy'));
  const n = b.late.length + b.now.length;
  if (n) {
    const c = h('span', 'side-count' + (b.late.length ? ' late' : ''), String(n));
    c.title = [b.late.length && `${b.late.length} vencida${b.late.length === 1 ? '' : 's'}`,
      b.now.length && `${b.now.length} para hoy`].filter(Boolean).join(' · ');
    hoy.append(c);
  }
  hoy.title = 'Hoy  (H)';
  hoy.onclick = () => setView('today');

  const head = h('div', 'side-head');
  const add = h('button', 'icon-btn sm');
  add.innerHTML = icon('plus', 14);
  add.title = 'Nuevo proyecto';
  add.onclick = addProject;
  head.append(h('span', null, 'Proyectos'), add);

  const list = h('div', 'side-list');
  board.projects.forEach((p, i) => {
    const el = sideItem(view === p.id);
    const d = h('span', 'dot');
    d.style.background = p.color;
    el.append(d);
    if (renamingProject === p.id) {
      const input = h('input', 'side-input');
      input.value = p.name;
      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        renamingProject = null;
        if (commit && input.value.trim() && input.value.trim() !== p.name) { p.name = input.value.trim(); save(); }
        render();
      };
      input.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
      };
      input.onblur = () => finish(true);
      input.onclick = (e) => e.stopPropagation();
      el.append(input);
      requestAnimationFrame(() => { input.focus(); input.select(); });
    } else {
      el.append(h('span', 'side-name', p.name));
      const c = openCount(p.id);
      if (c) el.append(h('span', 'side-count', String(c)));
      const more = h('button', 'icon-btn sm side-more');
      more.innerHTML = icon('more', 14);
      more.title = 'Opciones del proyecto';
      more.onclick = (e) => { e.stopPropagation(); projectMenu(p, more); };
      el.append(more);
      el.title = i < 9 ? `${p.name}  (${i + 1})` : p.name;
    }
    el.onclick = () => setView(p.id);
    el.ondblclick = () => startProjectRename(p);
    el.oncontextmenu = (e) => { e.preventDefault(); projectMenu(p, el); };
    // Soltar una tarjeta acá la pasa a este proyecto.
    el.addEventListener('dragover', (e) => {
      if (drag?.type !== 'task' || find(drag.id)?.col.project === p.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-over'));
    el.addEventListener('drop', (e) => {
      if (drag?.type !== 'task') return;
      e.preventDefault();
      const id = drag.id;
      endDrag();
      moveTaskToProject(id, p.id);
    });
    list.append(el);
  });
  const cal = sideItem(view === 'calendar');
  cal.innerHTML = icon('calendar', 15);
  cal.append(h('span', 'side-name', 'Calendario'));
  const evToday = board.events?.filter((e) => e.date === isoDate()).length;
  if (evToday) { const c = h('span', 'side-count', String(evToday)); c.title = evToday === 1 ? '1 evento hoy' : evToday + ' eventos hoy'; cal.append(c); }
  cal.title = 'Calendario  (C)';
  cal.onclick = () => setView('calendar');
  const notes = sideItem(view === 'notes');
  notes.innerHTML = icon('note', 15);
  notes.append(h('span', 'side-name', 'Notas'));
  if (board.notes?.length) notes.append(h('span', 'side-count', String(board.notes.length)));
  notes.title = 'Notas  (O)';
  notes.onclick = () => setView('notes');
  sidebarEl.replaceChildren(hoy, cal, notes, head, list);
}
function sideItem(active) {
  const el = h('div', 'side-item' + (active ? ' active' : ''));
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.onkeydown = (e) => { if (e.key === 'Enter' && e.target === el) el.click(); };
  return el;
}
function startProjectRename(p) {
  renamingProject = p.id;
  renderSidebar();
}

function addProject() {
  const p = { id: uid('p'), name: 'Nuevo proyecto', color: COLORS[(board.projects.length + 1) % COLORS.length] };
  board.projects.push(p);
  const col = (title, color, done = false) => ({ id: uid('c'), title, color, focus: false, done, project: p.id, tasks: [] });
  board.columns.push(col('Por hacer', COLORS[1]), col('En curso', COLORS[4]), col('Hecho', COLORS[3], true));
  save();
  renamingProject = p.id;
  setView(p.id);
  render();
}

function projectMenu(p, anchor) {
  closeMenu();
  const m = h('div', 'menu');
  const item = (label, fn, cls) => {
    const b = h('button', cls, label);
    b.onclick = (e) => { e.stopPropagation(); closeMenu(); fn(); };
    m.append(b);
  };
  item('Renombrar', () => startProjectRename(p));
  const sw = h('div', 'swatches');
  for (const c of COLORS) {
    const s = h('span', 'sw' + (c === p.color ? ' sel' : ''));
    s.style.background = c;
    s.onclick = () => { p.color = c; closeMenu(); save(); render(); };
    sw.append(s);
  }
  m.append(sw);
  const i = board.projects.indexOf(p);
  const move = (dir) => {
    board.projects.splice(i, 1);
    board.projects.splice(i + dir, 0, p);
    save();
    render();
  };
  if (i > 0) item('Mover arriba', () => move(-1));
  if (i < board.projects.length - 1) item('Mover abajo', () => move(1));
  if (board.projects.length > 1) {
    m.append(h('hr'));
    item('Eliminar proyecto', () => deleteProject(p), 'danger');
  }
  document.body.append(m);
  const r = (anchor.offsetParent ? anchor : anchor.closest('.side-item') || anchor).getBoundingClientRect();
  m.style.top = Math.min(r.bottom + 6, innerHeight - m.offsetHeight - 8) + 'px';
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.transformOrigin = 'top left';
  openMenu = m;
}

function deleteProject(p) {
  const pi = board.projects.indexOf(p);
  const cols = board.columns.map((c, i) => [c, i]).filter(([c]) => c.project === p.id);
  const n = cols.reduce((s, [c]) => s + c.tasks.length, 0);
  board.projects.splice(pi, 1);
  board.columns = board.columns.filter((c) => c.project !== p.id);
  save();
  if (view === p.id) setView(board.projects[Math.max(0, pi - 1)].id);
  render();
  toast(`Proyecto «${p.name}» eliminado${n ? ` con ${n === 1 ? 'su tarea' : `sus ${n} tareas`}` : ''}`, {
    action: 'Deshacer',
    duration: 8000,
    onAction: () => {
      board.projects.splice(Math.min(pi, board.projects.length), 0, p);
      for (const [c, i] of cols) board.columns.splice(Math.min(i, board.columns.length), 0, c);
      save();
      setView(p.id);
      render();
    },
  });
}

// ---------- Vista "Hoy" ----------
function renderToday() {
  const b = todayBuckets();
  const multi = board.projects.length > 1;
  const wrap = h('div', 'today-inner');
  const head = h('div', 'today-head');
  const date = new Date().toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' });
  head.append(h('h1', null, 'Hoy'), h('span', 'today-date', date));
  wrap.append(head);
  const section = (name, list, cls, showDate) => {
    if (!list.length) return;
    const s = h('section', 'today-sec' + (cls ? ' ' + cls : ''));
    const sh = h('div', 'today-sec-head');
    sh.append(h('span', null, name), h('span', 'count', String(list.length)));
    s.append(sh, ...list.map((e) => todayRow(e, showDate, multi)));
    wrap.append(s);
  };
  const evs = (board.events || []).filter((e) => e.date === isoDate() && (!filter || `${e.title} ${e.notes}`.toLowerCase().includes(filter.toLowerCase())))
    .sort((a, b) => (a.time || '').localeCompare(b.time || ''));
  if (evs.length) {
    const s = h('section', 'today-sec');
    const sh = h('div', 'today-sec-head');
    sh.append(h('span', null, 'Agenda'), h('span', 'count', String(evs.length)));
    s.append(sh, ...evs.map((e) => {
      const r = h('div', 'today-ev');
      r.style.setProperty('--c', eventColor(e));
      r.append(h('span', 'bar'), h('span', 'when', eventWhen(e)), h('span', 'what', e.title));
      if (e.notes) r.append(h('span', 'notes', e.notes));
      r.onclick = (ev) => { ev.stopPropagation(); eventEditor(e, r); };
      return r;
    }));
    wrap.append(s);
  }
  section('Vencidas', b.late, 'late', true);
  section('Para hoy', b.now, 'now', false);
  section('Próximos 7 días', b.soon, '', true);
  section('En curso', b.doing, '', true);
  if (!wrap.querySelector('.today-sec')) {
    const e = h('div', 'today-empty');
    e.innerHTML = icon('checkCircle', 28);
    e.append(h('strong', null, filter ? 'Nada coincide con la búsqueda' : 'Nada pendiente para hoy'),
      h('span', null, filter ? 'Probá con otra palabra o quitá los filtros.'
        : 'Lo que vence en los próximos días y lo de las columnas en foco aparece acá.'));
    wrap.append(e);
  }
  todayEl.replaceChildren(wrap);
}

function todayRow({ t, col }, showDate, multi) {
  const row = h('div', 'today-row');
  row.dataset.id = t.id;
  const cb = h('button', 'today-check');
  cb.title = 'Terminar';
  cb.innerHTML = icon('check', 12);
  cb.onclick = (e) => { e.stopPropagation(); completeTask(t.id, row); };

  const body = h('div', 'today-body');
  const title = h('div', 'today-title');
  if (t.priority) title.append(prioIcon(t.priority));
  title.append(h('span', null, t.title || 'Sin título'));
  const meta = h('div', 'card-meta');
  const due = dueInfo(t.due, t.time);
  if (due && (showDate || t.time)) {
    const c = h('span', 'chip ' + due.cls);
    c.innerHTML = icon(t.time ? 'bell' : 'calendar', 11);
    c.append(showDate ? due.text : t.time);
    meta.append(c);
  }
  if (t.recur) {
    const c = h('span', 'chip');
    c.innerHTML = icon('repeat', 11);
    c.append(recurLabel(t.recur));
    meta.append(c);
  }
  const cl = checklistStats(t.description);
  if (cl.total) {
    const c = h('span', 'chip progress' + (cl.done === cl.total ? ' done' : ''));
    c.style.setProperty('--p', cl.done / cl.total);
    c.append(h('span', 'ring'), `${cl.done}/${cl.total}`);
    meta.append(c);
  }
  for (const l of t.labels) {
    const c = h('span', 'chip');
    const d = h('span', 'ldot');
    d.style.background = labelColor(l);
    c.append(d, l);
    meta.append(c);
  }
  body.append(title);
  if (meta.childElementCount) body.append(meta);

  const where = h('span', 'today-where');
  const p = multi && projectOf(col.project);
  if (p) {
    const d = h('span', 'dot');
    d.style.background = p.color;
    where.append(d, `${p.name} · ${col.title}`);
  } else where.append(col.title);
  where.title = 'Ir al proyecto';
  where.onclick = (e) => { e.stopPropagation(); setView(col.project); };

  row.append(cb, body, where);
  row.onclick = () => openModal(t.id);
  return row;
}

/** Pasa la tarea a la columna de terminadas de su proyecto. */
function completeTask(id, row) {
  const f = find(id);
  if (!f) return;
  const done = projCols(f.col.project).find((c) => c.done);
  if (!done) { toast('Este proyecto no tiene columna de terminadas (menú de una columna → Marcar como terminadas)'); return; }
  const from = f.col, index = f.index;
  row?.classList.add('completing');
  setTimeout(() => {
    const cur = find(id);
    if (!cur) return;
    cur.col.tasks.splice(cur.index, 1);
    done.tasks.push(cur.task);
    save();
    render();
    toast(`«${cur.task.title || 'Sin título'}» terminada`, {
      action: 'Deshacer',
      onAction: () => {
        const c = find(id);
        if (!c || !board.columns.includes(from)) return;
        c.col.tasks.splice(c.index, 1);
        from.tasks.splice(Math.min(index, from.tasks.length), 0, c.task);
        save();
        render();
      },
    });
  }, REDUCED_MOTION ? 0 : 280);
}

// ---------- Calendario ----------
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const WEEKDAYS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
let calMonth = (() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); })();
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const eventColor = (e) => projectOf(e.project)?.color || 'var(--accent)';
const eventWhen = (e) => (e.time ? (e.end ? `${e.time}–${e.end}` : e.time) : 'Todo el día');

function shiftMonth(n) {
  calMonth = n ? new Date(calMonth.getFullYear(), calMonth.getMonth() + n, 1)
    : (() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); })();
  closeMenu();
  renderCalendar();
}

/** Eventos y tareas con vencimiento, por día (AAAA-MM-DD). Respeta la búsqueda. */
function calendarItems() {
  const byDay = new Map();
  const add = (day, it) => { if (!byDay.has(day)) byDay.set(day, []); byDay.get(day).push(it); };
  const q = filter.toLowerCase().split(/\s+/).filter((w) => w && !/^[#!@]/.test(w));
  for (const e of board.events || []) {
    if (q.every((w) => `${e.title} ${e.notes}`.toLowerCase().includes(w))) add(e.date, { kind: 'event', e });
  }
  for (const col of board.columns) {
    for (const t of col.tasks) if (t.due && taskMatches(t, filter, col.done)) add(t.due, { kind: 'task', t, col });
  }
  // Todo el día primero, después por hora; las tareas sin hora al final.
  const key = (it) => (it.kind === 'event' ? it.e.time || '' : it.t.time || '~');
  for (const list of byDay.values()) list.sort((a, b) => key(a).localeCompare(key(b)));
  return byDay;
}

function renderCalendar() {
  const items = calendarItems();
  const y = calMonth.getFullYear(), m = calMonth.getMonth();
  const start = new Date(y, m, 1 - ((calMonth.getDay() + 6) % 7)); // lunes
  const days = new Date(y, m + 1, 0).getDate();
  const rows = Math.ceil(((calMonth.getDay() + 6) % 7 + days) / 7);
  const today = isoDate();

  const head = h('div', 'cal-head');
  const title = h('h1', null);
  title.append(MONTHS[m][0].toUpperCase() + MONTHS[m].slice(1), h('span', 'cal-year', ' ' + y));
  const nav = h('div', 'cal-nav');
  const btn = (cls, html, tip, fn) => { const b = h('button', cls); b.innerHTML = html; b.title = tip; b.onclick = fn; return b; };
  nav.append(
    btn('icon-btn', icon('chevronLeft'), 'Mes anterior  (←)', () => shiftMonth(-1)),
    btn('btn ghost sm', 'Hoy', 'Volver a este mes', () => shiftMonth(0)),
    btn('icon-btn', icon('chevronRight'), 'Mes siguiente  (→)', () => shiftMonth(1)),
  );
  const add = btn('btn primary sm', `<span class="btn-ic">${icon('plus', 14)}</span>Evento`, 'Nuevo evento', (e) => {
    e.stopPropagation();
    const d = new Date();
    eventEditor({ date: y === d.getFullYear() && m === d.getMonth() ? today : ymd(calMonth) }, add);
  });
  head.append(title, nav, h('span', 'spacer'), add);

  const grid = h('div', 'cal-grid');
  grid.style.gridTemplateRows = `auto repeat(${rows}, minmax(0, 1fr))`;
  for (const w of WEEKDAYS) grid.append(h('div', 'cal-wd', w));
  const max = rows === 6 ? 3 : 4;
  for (let i = 0; i < rows * 7; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const ds = ymd(d);
    const cell = h('div', 'cal-cell');
    cell.dataset.date = ds;
    if (d.getMonth() !== m) cell.classList.add('other');
    if (ds === today) cell.classList.add('today');
    if (ds < today) cell.classList.add('past');
    if (i % 7 >= 5) cell.classList.add('weekend');
    const num = h('div', 'cal-num', String(d.getDate()));
    cell.append(num);
    const list = items.get(ds) || [];
    const shown = list.length > max ? list.slice(0, max - 1) : list;
    for (const it of shown) cell.append(calPill(it));
    if (list.length > shown.length) {
      const more = h('button', 'cal-more', `+${list.length - shown.length} más`);
      more.onclick = (e) => { e.stopPropagation(); dayPopover(ds, more); };
      cell.append(more);
    }
    cell.title = 'Doble click para agregar un evento';
    cell.ondblclick = (e) => { if (e.target.closest('.cal-pill, .cal-more')) return; eventEditor({ date: ds }, cell); };
    grid.append(cell);
  }
  calEl.replaceChildren(head, grid);
}

function calPill(it) {
  const p = h('div', 'cal-pill');
  p.draggable = true;
  if (it.kind === 'event') {
    const { e } = it;
    p.classList.add('event', e.time ? 'timed' : 'allday');
    p.style.setProperty('--c', eventColor(e));
    if (e.time) p.append(h('span', 'cal-time', e.time));
    p.append(h('span', 'cal-text', e.title));
    p.title = `${e.title}\n${eventWhen(e)}${e.notes ? '\n' + e.notes : ''}`;
    p.onclick = (ev) => { ev.stopPropagation(); eventEditor(e, p); };
    p.ondragstart = (ev) => { drag = { type: 'event', id: e.id }; ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', e.id); };
  } else {
    const { t, col } = it;
    p.classList.add('task');
    if (col.done) p.classList.add('done');
    else if (t.due < isoDate()) p.classList.add('late');
    p.style.setProperty('--c', projectOf(col.project)?.color || col.color);
    const box = h('span', 'cal-box');
    if (col.done) box.innerHTML = icon('check', 9);
    p.append(box);
    if (t.time) p.append(h('span', 'cal-time', t.time));
    p.append(h('span', 'cal-text', t.title || 'Sin título'));
    const proj = board.projects.length > 1 ? projectOf(col.project)?.name + ' · ' : '';
    p.title = `${t.title}\nTarea · ${proj}${col.title}`;
    p.onclick = (ev) => { ev.stopPropagation(); closeMenu(); openModal(t.id); };
    p.ondragstart = (ev) => { drag = { type: 'task', id: t.id }; ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', t.id); };
  }
  p.ondragend = endDrag;
  return p;
}

// Arrastrar a otro día: cambia la fecha del evento o el vencimiento de la tarea.
calEl.addEventListener('dragover', (e) => {
  if (!drag || (drag.type !== 'event' && drag.type !== 'task')) return;
  const cell = e.target.closest('.cal-cell');
  calEl.querySelectorAll('.drop-over').forEach((c) => c !== cell && c.classList.remove('drop-over'));
  if (!cell) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  cell.classList.add('drop-over');
});
calEl.addEventListener('drop', async (e) => {
  const cell = e.target.closest('.cal-cell');
  if (!drag || !cell) return;
  e.preventDefault();
  const { type, id } = drag;
  const date = cell.dataset.date;
  endDrag();
  if (type === 'task') {
    const f = find(id);
    if (!f || f.task.due === date) return;
    f.task.due = date;
    save();
    render();
  } else {
    const ev = board.events.find((x) => x.id === id);
    if (!ev || ev.date === date) return;
    ev.date = date;
    render();
    invoke('save_event', { event: ev }).catch((err) => toast('No se pudo mover: ' + err));
  }
});

/** Todo lo de un día, cuando no entra en la celda. */
function dayPopover(ds, anchor) {
  closeMenu();
  const m = h('div', 'menu cal-day');
  const d = new Date(ds + 'T00:00:00');
  const head = h('div', 'cal-day-head', d.toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' }));
  m.append(head, ...(calendarItems().get(ds) || []).map(calPill));
  const add = h('button', 'cal-day-add');
  add.innerHTML = icon('plus', 12) + '<span>Evento</span>';
  add.onclick = (e) => { e.stopPropagation(); eventEditor({ date: ds }, anchor); };
  m.append(add);
  placePopover(m, anchor);
}

function placePopover(m, anchor) {
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  let top = r.bottom + 6;
  if (top + m.offsetHeight > innerHeight - 8) top = Math.max(8, r.top - m.offsetHeight - 6);
  m.style.top = top + 'px';
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.transformOrigin = 'top left';
  openMenu = m;
}

/** Crear o editar un evento. `e` sin id = nuevo. */
function eventEditor(e, anchor) {
  closeMenu();
  const isNew = !e.id;
  const m = h('div', 'menu ev-pop');
  m.onmousedown = (ev) => ev.stopPropagation();
  const title = h('input', 'ev-title');
  title.placeholder = 'Título del evento';
  title.value = e.title || '';
  const date = h('input'); date.type = 'date'; date.value = e.date || isoDate();
  const time = h('input'); time.type = 'time'; time.value = e.time || '';
  const end = h('input'); end.type = 'time'; end.value = e.end || '';
  const proj = h('select');
  proj.append(Object.assign(h('option', null, 'Sin proyecto'), { value: '' }),
    ...board.projects.map((p) => Object.assign(h('option', null, p.name), { value: p.id })));
  proj.value = e.project || '';
  const notes = h('textarea', 'ev-notes');
  notes.rows = 2;
  notes.placeholder = 'Notas';
  notes.value = e.notes || '';

  const row = (ic, ...els) => { const r = h('label', 'ev-row'); const i = h('span', 'prop-ic'); i.innerHTML = icon(ic, 14); r.append(i, ...els); return r; };
  const endWrap = h('span', 'ev-end');
  endWrap.append('hasta', end);
  const syncEnd = () => endWrap.classList.toggle('hidden', !time.value);
  time.oninput = syncEnd;
  syncEnd();

  const foot = h('div', 'ev-foot');
  if (!isNew) {
    const del = h('button', 'btn ghost sm danger-text', 'Eliminar');
    del.onclick = () => { closeMenu(); deleteEvent(e); };
    foot.append(del);
  }
  const hint = h('span', 'ev-hint');
  hint.innerHTML = '<kbd>Enter</kbd> guardar';
  const ok = h('button', 'btn primary sm', isNew ? 'Agregar' : 'Guardar');
  foot.append(h('span', 'spacer'), hint, ok);

  const submit = async () => {
    if (!title.value.trim()) { title.focus(); title.classList.add('shake'); setTimeout(() => title.classList.remove('shake'), 300); return; }
    const ev = { ...e, title: title.value, date: date.value, time: time.value || null, end: (time.value && end.value) || null, project: proj.value || null, notes: notes.value };
    try {
      const saved = await invoke('save_event', { event: ev });
      closeMenu();
      if (isNew) toast(`«${saved.title}» agregado al calendario`);
    } catch (err) { toast(String(err)); }
  };
  ok.onclick = submit;
  m.onkeydown = (ev) => {
    if (ev.key === 'Enter' && (ev.target !== notes || ev.ctrlKey)) { ev.preventDefault(); submit(); }
    if (ev.key === 'Escape') { ev.stopPropagation(); closeMenu(); }
  };
  m.append(title, row('calendar', date, time, endWrap), row('folder', proj), notes, foot);
  placePopover(m, anchor);
  requestAnimationFrame(() => { title.focus(); if (!isNew) title.select(); });
}

async function deleteEvent(e) {
  try {
    await invoke('delete_event', { id: e.id });
    toast(`«${e.title}» eliminado`, {
      action: 'Deshacer',
      onAction: () => invoke('save_event', { event: e }).catch((err) => toast(String(err))),
    });
  } catch (err) { toast(String(err)); }
}

// ---------- Notas ----------
let noteId = null;        // nota abierta
let notePending = null;   // nota nueva que todavía no se guardó (vacía)
let noteTimer = null;

const noteById = (id) => board.notes.find((n) => n.id === id) || (notePending?.id === id ? notePending : null);
const mdPlain = (l) => l.replace(/^\s*(#+\s*|>\s*|([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?)/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').trim();
function noteLabel(n) {
  return n.title.trim() || n.body.split('\n').map(mdPlain).find(Boolean) || 'Nota vacía';
}
function noteSnippet(n) {
  const lines = n.body.split('\n').map(mdPlain).filter(Boolean);
  if (!n.title.trim()) lines.shift();
  return lines.join(' · ').slice(0, 110);
}
function relTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (ymd(d) === isoDate()) return d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
  if (ymd(d) === isoDate(-1)) return 'Ayer';
  return d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
}
function visibleNotes() {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const list = [...board.notes];
  if (notePending && !list.some((n) => n.id === notePending.id)) list.unshift(notePending);
  return list
    .filter((n) => n === notePending || words.every((w) => `${n.title} ${n.body}`.toLowerCase().includes(w)))
    .sort((a, b) => b.pinned - a.pinned);
}

function renderNotes() {
  const list = visibleNotes();
  if (!noteById(noteId)) noteId = list[0]?.id || null;

  const pane = h('div', 'notes-list');
  const head = h('div', 'notes-head');
  const add = h('button', 'icon-btn sm');
  add.innerHTML = icon('plus', 14);
  add.title = 'Nueva nota  (N)';
  add.onclick = newNote;
  head.append(h('h1', null, 'Notas'), h('span', 'count', String(board.notes.length)), h('span', 'spacer'), add);
  pane.append(head);
  const items = h('div', 'notes-items');
  for (const n of list) {
    const it = h('div', 'note-item' + (n.id === noteId ? ' active' : ''));
    it.tabIndex = 0;
    const top = h('div', 'note-item-top');
    if (n.pinned) { const p = h('span', 'note-pin'); p.innerHTML = icon('pin', 11); top.append(p); }
    top.append(h('span', 'note-item-title', noteLabel(n)), h('span', 'note-item-date', relTime(n.updatedAt)));
    it.append(top);
    const snip = noteSnippet(n);
    if (snip) it.append(h('div', 'note-item-snip', snip));
    it.onclick = () => openNote(n.id);
    it.onkeydown = (e) => { if (e.key === 'Enter') openNote(n.id); };
    items.append(it);
  }
  if (!list.length && filter) items.append(h('div', 'notes-none', 'Ninguna nota coincide con la búsqueda.'));
  pane.append(items);

  const oldPane = notesEl.querySelector('.notes-list');
  let ed = notesEl.querySelector('.note-editor');
  // Si se está escribiendo en esta nota, el editor queda como está (no se pierde el foco).
  const keep = ed && ed.dataset.id === (noteId || '') && ed.contains(document.activeElement);
  if (!keep) {
    const fresh = renderNoteEditor();
    if (ed) ed.replaceWith(fresh); else notesEl.append(fresh);
  }
  if (oldPane) oldPane.replaceWith(pane); else notesEl.prepend(pane);
}

function renderNoteEditor() {
  const n = noteById(noteId);
  const ed = h('div', 'note-editor');
  ed.dataset.id = n?.id || '';
  if (!n) {
    const e = h('div', 'notes-empty');
    e.innerHTML = icon('note', 28);
    const b = h('button', 'btn primary sm', 'Nueva nota');
    b.onclick = newNote;
    e.append(h('strong', null, 'Sin notas todavía'),
      h('span', null, 'Ideas sueltas, links, la lista del súper… También podés mandarle «nota: …» a Toto por Telegram o escribirlo en la paleta.'), b);
    ed.append(e);
    return ed;
  }
  const bar = h('div', 'note-bar');
  const meta = h('span', 'note-meta', n.updatedAt ? `Editada ${relTime(n.updatedAt).match(/:/) ? 'hoy a las ' : ''}${relTime(n.updatedAt).toLowerCase()}` : 'Nueva');
  const tool = (ic, tip, fn, cls = '') => { const b = h('button', 'icon-btn ' + cls); b.innerHTML = icon(ic); b.title = tip; b.onclick = fn; return b; };
  bar.append(meta, h('span', 'spacer'),
    tool('pin', n.pinned ? 'Desfijar' : 'Fijar arriba', () => { n.pinned = !n.pinned; saveNoteNow(n); render(); }, n.pinned ? 'on' : ''),
    tool('arrowRight', 'Convertir en tarea', () => noteToTask(n)),
    tool('trash', 'Eliminar nota', () => deleteNote(n), 'danger'));

  const title = h('input', 'note-title');
  title.placeholder = 'Título';
  title.value = n.title;
  title.spellcheck = false;
  const view = h('div', 'md note-view');
  const body = h('textarea', 'note-body');
  body.placeholder = 'Escribí en Markdown…  - [ ] lista tildable, **negrita**, links';
  body.value = n.body;

  const showView = () => {
    view.innerHTML = n.body.trim() ? renderMarkdown(n.body) : '<p class="md-empty">Escribí algo…</p>';
    view.classList.remove('hidden');
    body.classList.add('hidden');
  };
  const edit = () => {
    view.classList.add('hidden');
    body.classList.remove('hidden');
    autosize(body);
    body.focus();
  };
  title.oninput = () => { n.title = title.value; touchNote(n); };
  title.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); edit(); } if (e.key === 'Escape') title.blur(); };
  body.oninput = () => { n.body = body.value; autosize(body); touchNote(n); };
  body.onkeydown = (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); body.blur(); return; }
    if (e.key === 'Enter' && !e.shiftKey) {
      // Seguir la lista / checklist en la línea siguiente.
      const { selectionStart: s, value } = body;
      const line = value.slice(value.lastIndexOf('\n', s - 1) + 1, s);
      const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/);
      if (!m) return;
      e.preventDefault();
      if (!m[4].trim()) { body.setSelectionRange(s - line.length, s); document.execCommand('insertText', false, ''); return; }
      let bullet = m[2];
      if (/\d/.test(bullet)) bullet = parseInt(bullet, 10) + 1 + bullet.slice(-1);
      document.execCommand('insertText', false, `\n${m[1]}${bullet} ${m[3] ? '[ ] ' : ''}`);
    }
  };
  body.onblur = () => setTimeout(() => { if (document.activeElement !== body && n.body.trim()) showView(); }, 0);
  view.onclick = (e) => {
    const a = e.target.closest('a');
    if (a) { e.preventDefault(); invoke('open_external', { url: a.getAttribute('href') }).catch((err) => toast(String(err))); return; }
    const cb = e.target.closest('input[type=checkbox]');
    if (cb) {
      n.body = toggleChecklistLine(n.body, +cb.dataset.line);
      body.value = n.body;
      saveNoteNow(n);
      showView();
      return;
    }
    if (getSelection().toString()) return;
    edit();
  };
  const scroll = h('div', 'note-scroll');
  scroll.append(title, view, body);
  ed.append(bar, scroll);
  if (n.body.trim()) showView();
  else { view.classList.add('hidden'); requestAnimationFrame(() => autosize(body)); }
  return ed;
}

function touchNote(n) {
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => saveNoteNow(n), 500);
  // La lista de la izquierda se actualiza sin tocar el editor.
  renderNotes();
}
function saveNoteNow(n) {
  clearTimeout(noteTimer);
  noteTimer = null;
  if (!n.title.trim() && !n.body.trim()) return Promise.resolve();
  return invoke('save_note', { note: n })
    .then((saved) => { if (notePending?.id === saved.id) notePending = null; })
    .catch((err) => toast('No se pudo guardar la nota: ' + err));
}
/** Guarda lo pendiente de la nota abierta y descarta la nueva si quedó vacía. */
function leaveNote() {
  const n = noteById(noteId);
  if (n && noteTimer) saveNoteNow(n);
  if (notePending && notePending.id === noteId && !notePending.title.trim() && !notePending.body.trim()) notePending = null;
}
function openNote(id) {
  if (id === noteId) return;
  leaveNote();
  noteId = id;
  notesEl.querySelector('.note-editor')?.remove();
  renderNotes();
}
function newNote() {
  leaveNote();
  notePending = { id: uid('n'), title: '', body: '', pinned: false, createdAt: 0, updatedAt: 0 };
  noteId = notePending.id;
  if (view !== 'notes') setView('notes');
  notesEl.querySelector('.note-editor')?.remove();
  render();
  requestAnimationFrame(() => notesEl.querySelector('.note-title')?.focus());
}

async function deleteNote(n) {
  clearTimeout(noteTimer);
  noteTimer = null;
  if (notePending?.id === n.id) { notePending = null; render(); return; }
  try {
    await invoke('delete_note', { id: n.id });
    toast(`Nota «${noteLabel(n)}» eliminada`, {
      action: 'Deshacer',
      onAction: () => { noteId = n.id; invoke('save_note', { note: n }).catch((err) => toast(String(err))); },
    });
  } catch (err) { toast(String(err)); }
}

/** La nota pasa a ser una tarea del primer proyecto (y la nota se borra). */
async function noteToTask(n) {
  await flushSave();
  const pid = board.projects[0]?.id;
  if (!projCols(pid).length) addColumnSilently(pid);
  const col = projCols(pid).find((c) => !c.done) || projCols(pid)[0];
  let desc = n.body;
  if (!n.title.trim()) {
    const lines = desc.split('\n');
    const i = lines.findIndex((l) => mdPlain(l));
    if (i >= 0) lines.splice(i, 1);
    desc = lines.join('\n').trim();
  }
  const t = { id: uid('t'), title: noteLabel(n), description: desc, priority: 0, labels: [], due: null, createdAt: Date.now(), attachments: [] };
  col.tasks.push(t);
  save();
  await flushSave();
  if (notePending?.id === n.id) notePending = null;
  else await invoke('delete_note', { id: n.id }).catch(() => {});
  toast(`Ahora es una tarea en ${board.projects.length > 1 ? projectOf(pid).name + ' · ' : ''}${col.title}`, {
    action: 'Abrir',
    onAction: () => openModal(t.id),
  });
}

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
  const all = scopeCols().flatMap((c) => c.tasks.map((t) => [t, c.done]));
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
const openSettings = () => { syncSettings(); syncBot(); renderThemeSegmented(); showLayer(settingsLayer); };
const closeSettings = () => hideLayer(settingsLayer);
$('#settings-btn').onclick = openSettings;
$('#settings-close').onclick = closeSettings;
settingsLayer.addEventListener('mousedown', (e) => { if (e.target === settingsLayer) closeSettings(); });
document.addEventListener('themechange', () => { if (settingsLayer.classList.contains('open')) renderThemeSegmented(); });

// ---------- Telegram ----------
const botBox = $('#bot-box');
let botStatus = null;

function botRow(name, desc, right) {
  const row = h('div', 'setting');
  const info = h('div');
  info.append(h('div', 'setting-name', name));
  const d = h('div', 'setting-desc');
  d.innerHTML = desc;
  info.append(d);
  row.append(info);
  if (right) row.append(right);
  return { row, info };
}
function botButton(label, cls, onClick) {
  const b = h('button', 'btn sm ' + (cls || ''), label);
  b.onclick = async () => {
    b.disabled = true;
    try { await onClick(); } catch (err) { toast(String(err)); }
    b.disabled = false;
  };
  return b;
}
// Campo + botón. Enter también envía.
function botForm(placeholder, button, onSubmit) {
  const form = h('div', 'setting-form');
  const input = h('input', 'text-input');
  input.type = 'password';
  input.placeholder = placeholder;
  input.spellcheck = false;
  input.autocomplete = 'off';
  const btn = botButton(button, 'primary', () => onSubmit(input.value));
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); btn.click(); } };
  form.append(input, btn);
  return form;
}
async function botCall(cmd, args) {
  botStatus = await invoke(cmd, args);
  renderBot();
}

function renderBot() {
  const st = botStatus;
  if (!st) return;
  const rows = [];

  // 1. Conectar el bot
  if (!st.hasToken) {
    const { row, info } = botRow('Conectar un bot',
      'Hablale a Toto desde el teléfono: anotá tareas y eventos, preguntale qué tenés para hoy y recibí un resumen cada mañana.');
    const steps = h('ol', 'setting-steps');
    steps.innerHTML = '<li>En Telegram, abrí <b>@BotFather</b> y mandale <code>/newbot</code>.</li>'
      + '<li>Elegí un nombre y un usuario para tu bot.</li>'
      + '<li>Copiá el token que te da y pegalo acá.</li>';
    info.append(steps, botForm('Token del bot (123456789:AA…)', 'Conectar', (v) => botCall('bot_set_token', { token: v })));
    rows.push(row);
  } else if (!st.paired) {
    const name = st.botName ? '@' + esc(st.botName) : 'tu bot';
    const err = st.tokenError ? `<div class="setting-error">No se pudo conectar: ${esc(st.tokenError)}</div>` : '';
    const { row, info } = botRow('Vincular tu cuenta',
      `Abrí ${name} en Telegram y mandale este código:${err}`);
    info.append(h('div', 'pair-code', st.pairCode));
    const actions = h('div', 'setting-actions');
    if (st.botName) {
      actions.append(botButton('Abrir en Telegram', 'primary',
        () => invoke('open_external', { url: `https://t.me/${st.botName}?start=${st.pairCode}` })));
    }
    actions.append(botButton('Cambiar bot', 'ghost', () => botCall('bot_set_token', { token: '' })));
    row.append(actions);
    rows.push(row);
  } else {
    const who = st.chatName ? esc(st.chatName) : 'tu cuenta';
    const bot = st.botName ? ' · @' + esc(st.botName) : '';
    const { row } = botRow('Bot de Telegram',
      `<span class="status-ok">●</span> Vinculado con <b>${who}</b>${bot}`,
      botButton('Desvincular', 'ghost danger-text', async () => {
        await botCall('bot_unlink');
        toast('Desvinculado. Para volver a usarlo, mandale el código nuevo al bot.');
      }));
    rows.push(row);
  }

  if (st.hasToken) {
    // 2. Clave de Claude
    if (st.hasKey) {
      rows.push(botRow('Claude',
        '<span class="status-ok">●</span> Entiende lo que le escribís como lo dirías normalmente y maneja tus tareas, eventos y notas.',
        botButton('Quitar clave', 'ghost', () => botCall('bot_set_key', { key: '' }))).row);
    } else {
      const { row, info } = botRow('Claude (opcional)',
        'Con una clave de la API de Claude, el bot entiende mensajes como <b>"pagar la luz el viernes, es urgente"</b> y puede ordenar tus tareas. '
        + 'Sin clave, cada mensaje se agrega como tarea con la sintaxis rápida: <code>#etiqueta</code> <code>!alta</code> <code>@mañana</code>.');
      info.append(botForm('Clave de la API (sk-ant-…)', 'Guardar', (v) => botCall('bot_set_key', { key: v })));
      rows.push(row);
    }

    // 3. Resumen de la mañana
    const sel = h('select', 'setting-select');
    sel.innerHTML = '<option value="">Apagado</option>'
      + [6, 7, 8, 9, 10, 11].map((n) => `<option value="${n}">A las ${n} h</option>`).join('');
    sel.value = st.digestHour == null ? '' : String(st.digestHour);
    sel.onchange = () => botCall('bot_set_digest', { hour: sel.value === '' ? null : +sel.value }).catch((e) => toast(String(e)));
    rows.push(botRow('Resumen de la mañana',
      'Un mensaje con lo vencido, lo de hoy y lo que está en curso. Si la compu está apagada a esa hora, llega cuando la prendés.', sel).row);
  }
  botBox.replaceChildren(...rows);
}
async function syncBot() {
  try { botStatus = await invoke('bot_status'); renderBot(); } catch (err) { toast(String(err)); }
}
listen('bot-updated', () => { if (settingsLayer.classList.contains('open')) syncBot(); });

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
  if (e.key.toLowerCase() === 'n') { e.preventDefault(); if (view === 'notes') newNote(); else newTask(); }
  else if (e.key === '/') { e.preventDefault(); search.focus(); }
  else if (e.key === '?') { e.preventDefault(); openHelp(); }
  else if (e.key.toLowerCase() === 't') { e.preventDefault(); cycleTheme(); }
  else if (e.key.toLowerCase() === 'f') { e.preventDefault(); filterMenu($('#filter-btn')); }
  else if (e.key.toLowerCase() === 'h') { e.preventDefault(); setView('today'); }
  else if (e.key.toLowerCase() === 'c') { e.preventDefault(); setView('calendar'); }
  else if (e.key.toLowerCase() === 'o') { e.preventDefault(); setView('notes'); }
  else if (view === 'calendar' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); shiftMonth(e.key === 'ArrowLeft' ? -1 : 1); }
  else if (/^[1-9]$/.test(e.key) && board.projects[+e.key - 1]) { e.preventDefault(); setView(board.projects[+e.key - 1].id); }
});

// ---------- Eventos desde Rust ----------
listen('board-updated', load);
listen('settings-updated', () => { if (settingsLayer.classList.contains('open')) syncSettings(); });
listen('open-task', (e) => {
  closeMenu();
  closeHelp();
  closeSettings();
  closeArchive();
  const f = find(e.payload);
  if (f && isProjectView() && f.col.project !== view) setView(f.col.project);
  openModal(e.payload);
  const card = document.querySelector(`.card[data-id="${e.payload}"], .today-row[data-id="${e.payload}"]`);
  if (card) {
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1200);
  }
});

invoke('attachments_dir').then((d) => (filesDir = d));
load();
