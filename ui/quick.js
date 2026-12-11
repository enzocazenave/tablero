const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const q = document.getElementById('q');
const listEl = document.getElementById('list');
document.getElementById('p-ic').innerHTML = icon('search', 16);

let board = { columns: [] };
let items = [];   // { type: 'create' | 'header' | 'task', ... }
let sel = -1;     // índice en items (nunca un header)
let busy = false;

async function refresh(keepId) {
  board = await invoke('get_board');
  build(keepId);
}

function build(keepId) {
  const query = q.value.trim();
  items = [];
  if (query) {
    const note = /^nota:/i.test(query) ? query.slice(5).trim() : null;
    if (note) items.push({ type: 'create', note });
    else if (note === null) {
      const p = parseQuick(query);
      if (p.title) items.push({ type: 'create', parsed: p });
    }
  }
  // Columnas en foco primero, el resto en su orden.
  const cols = [...board.columns.filter((c) => c.focus), ...board.columns.filter((c) => !c.focus)];
  let total = 0;
  for (const col of cols) {
    const tasks = col.tasks.filter((t) => taskMatches(t, query, col.done));
    if (!tasks.length) continue;
    total += tasks.length;
    items.push({ type: 'header', col, count: tasks.length });
    for (const t of tasks) items.push({ type: 'task', task: t, col });
  }
  document.getElementById('p-count').textContent = total ? `${total} tarea${total === 1 ? '' : 's'}` : '';

  const keepIdx = keepId ? items.findIndex((it) => it.type === 'task' && it.task.id === keepId) : -1;
  sel = keepIdx >= 0 ? keepIdx : items.findIndex((it) => it.type !== 'header');
  renderList();
}

function renderList() {
  listEl.replaceChildren();
  if (!items.length) {
    const empty = h('div', 'p-empty');
    empty.innerHTML = q.value.trim()
      ? 'Sin resultados'
      : 'No hay tareas todavía.<br>Escribí un título y apretá <kbd>Enter</kbd> para crear una.';
    listEl.append(empty);
    return;
  }
  items.forEach((it, i) => {
    let el;
    if (it.type === 'header') {
      el = h('div', 'p-header');
      const dot = h('span', 'dot');
      dot.style.background = it.col.color;
      const p = (board.projects || []).length > 1 && board.projects.find((x) => x.id === it.col.project);
      el.append(dot, h('span', null, p ? `${p.name} · ${it.col.title}` : it.col.title));
      if (it.col.focus) { const s = h('span', 'p-star'); s.innerHTML = icon('star', 11); el.append(s); }
      el.append(h('span', 'p-hcount', String(it.count)));
    } else if (it.type === 'create' && it.note) {
      el = h('div', 'p-item p-create');
      const ic = h('span', 'p-item-ic');
      ic.innerHTML = icon('note', 14);
      const text = h('span', 'p-title');
      text.append('Guardar nota ', h('strong', null, `«${it.note}»`));
      const hint = h('span', 'p-hint');
      hint.innerHTML = '<kbd>Enter</kbd> guardar';
      el.append(ic, text, hint);
    } else if (it.type === 'create') {
      el = h('div', 'p-item p-create');
      const ic = h('span', 'p-item-ic');
      ic.innerHTML = icon('plus', 14);
      const text = h('span', 'p-title');
      text.append('Crear ', h('strong', null, `«${it.parsed.title}»`));
      el.append(ic, text);
      if (it.parsed.priority) el.append(prioIcon(it.parsed.priority));
      for (const l of it.parsed.labels) el.append(labelChip(l));
      if (it.parsed.due) {
        const c = h('span', 'chip');
        c.innerHTML = icon(it.parsed.time ? 'bell' : 'calendar', 11);
        c.append(dueText(it.parsed.due, it.parsed.time).text);
        el.append(c);
      }
      const hint = h('span', 'p-hint');
      hint.innerHTML = '<kbd>Enter</kbd> en la 1ª columna · <kbd>Shift</kbd>+<kbd>Enter</kbd> en foco';
      el.append(hint);
    } else {
      const t = it.task;
      el = h('div', 'p-item');
      const ic = h('span', 'p-item-ic');
      if (t.priority) ic.append(prioIcon(t.priority));
      el.append(ic, h('span', 'p-title', t.title || 'Sin título'));
      for (const l of t.labels.slice(0, 2)) el.append(labelChip(l));
      const cl = checklistStats(t.description);
      if (cl.total) el.append(h('span', 'p-meta', `${cl.done}/${cl.total}`));
      const go = h('span', 'p-go');
      go.innerHTML = icon('enter', 13);
      el.append(go);
    }
    if (it.type !== 'header') {
      el.dataset.i = i;
      el.classList.toggle('sel', i === sel);
      el.onmousemove = () => { if (sel !== i) { sel = i; markSel(); } };
      el.onclick = () => activate(i, false);
    }
    listEl.append(el);
  });
  markSel(true);
}

function labelChip(l) {
  const c = h('span', 'chip');
  const d = h('span', 'ldot');
  d.style.background = labelColor(l);
  c.append(d, l);
  return c;
}

function markSel(scroll) {
  listEl.querySelectorAll('.p-item').forEach((el) => el.classList.toggle('sel', +el.dataset.i === sel));
  if (scroll) listEl.querySelector('.p-item.sel')?.scrollIntoView({ block: 'nearest' });
}

function moveSel(dir) {
  let i = sel;
  do { i += dir; } while (i >= 0 && i < items.length && items[i].type === 'header');
  if (i >= 0 && i < items.length) { sel = i; markSel(true); }
}

async function activate(i, shift) {
  const it = items[i];
  if (!it || busy) return;
  busy = true;
  try {
    if (it.type === 'create') {
      await invoke('quick_add', { text: q.value.trim(), toFocus: shift });
      q.value = '';
      invoke('hide_window');
    } else if (it.type === 'task') {
      await invoke('open_task', { taskId: it.task.id });
    }
  } finally {
    busy = false;
  }
}

async function moveTask(dir) {
  const it = items[sel];
  if (!it || it.type !== 'task' || busy) return;
  busy = true;
  try {
    await invoke('move_task', { taskId: it.task.id, delta: dir });
    await refresh(it.task.id);
    const el = listEl.querySelector('.p-item.sel');
    if (el && !REDUCED_MOTION) {
      el.animate([{ transform: `translateX(${dir * 10}px)`, opacity: 0.4 }, { transform: 'none', opacity: 1 }],
        { duration: 220, easing: EASE });
    }
  } finally {
    busy = false;
  }
}

q.addEventListener('input', () => build());
q.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    // Shift+Enter siempre crea (si hay texto) en la columna en foco.
    if (e.shiftKey && items[0]?.type === 'create') activate(0, true);
    else activate(sel, false);
  } else if (e.ctrlKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    moveTask(e.key === 'ArrowRight' ? 1 : -1);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    if (q.value) { q.value = ''; build(); }
    else invoke('hide_window');
  }
});

listen('quick-open', async () => {
  q.value = '';
  await refresh();
  q.focus();
  document.body.classList.remove('enter');
  void document.body.offsetWidth;
  document.body.classList.add('enter');
});
listen('board-updated', () => refresh(items[sel]?.task?.id));
window.addEventListener('focus', () => q.focus());

refresh();
