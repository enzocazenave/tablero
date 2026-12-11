#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chrono::{Datelike, Duration as Days, Local, Months, NaiveDate, NaiveDateTime, NaiveTime, Weekday};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    image::Image,
    ipc::{InvokeBody, Request},
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent, Wry,
};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

mod bot;

const TRAY_ID: &str = "tray";
const TRAY_MAX_TASKS: usize = 12;
const TRAY_MAX_DUE: usize = 8;
const MAX_ATTACHMENT: usize = 100 * 1024 * 1024;
const DAY_MS: u64 = 86_400_000;

// ---------- Modelo ----------

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Attachment {
    id: String,
    /// Nombre original, para mostrar.
    name: String,
    /// Nombre del archivo guardado en attachments/<task_id>/.
    file: String,
    size: u64,
    mime: String,
    added_at: u64,
}

/// Repetición de una tarea. Al terminarla se programa la siguiente, que
/// aparece sola en `column` el día que vence.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Recur {
    /// "day" | "weekday" | "week" | "month"
    unit: String,
    every: u32,
    /// Identifica la serie, para no programar dos veces la misma repetición.
    series: String,
    /// Columna donde reaparece.
    column: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Task {
    id: String,
    title: String,
    description: String,
    /// 0 = sin prioridad, 1 baja, 2 media, 3 alta, 4 urgente
    priority: u8,
    labels: Vec<String>,
    due: Option<String>,
    /// Hora del recordatorio (HH:MM), el día de `due`.
    time: Option<String>,
    /// Último recordatorio enviado ("AAAA-MM-DD HH:MM"), para no repetirlo.
    reminded: Option<String>,
    created_at: u64,
    attachments: Vec<Attachment>,
    /// Cuándo entró a una columna de terminadas (lo pone el backend).
    done_at: Option<u64>,
    recur: Option<Recur>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Column {
    id: String,
    /// Proyecto al que pertenece.
    project: String,
    title: String,
    color: String,
    /// Las columnas "en foco" se muestran en la bandeja y primero en la paleta.
    focus: bool,
    /// Columna de terminadas: no cuenta para vencimientos y se archiva sola.
    done: bool,
    tasks: Vec<Task>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Project {
    id: String,
    name: String,
    color: String,
}

/// Algo del calendario que no es una tarea: un turno, una reunión, un cumpleaños.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(default, rename_all = "camelCase")]
struct Event {
    id: String,
    title: String,
    /// AAAA-MM-DD
    date: String,
    /// HH:MM. Sin hora, es de todo el día (y no avisa).
    time: Option<String>,
    /// HH:MM de fin, opcional.
    end: Option<String>,
    /// Proyecto (para el color), opcional.
    project: Option<String>,
    notes: String,
    /// Último aviso mandado ("AAAA-MM-DD HH:MM").
    reminded: Option<String>,
    created_at: u64,
}

/// Una nota suelta: ideas, links, listas que no son tareas.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(default, rename_all = "camelCase")]
struct Note {
    id: String,
    title: String,
    /// Markdown, como la descripción de las tareas.
    body: String,
    pinned: bool,
    created_at: u64,
    updated_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Archived {
    task: Task,
    /// Columna de la que salió (id y nombre, por si ya no existe).
    column: String,
    column_title: String,
    archived_at: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    /// Notificación diaria con lo vencido / para hoy.
    notify: bool,
    /// Días en "terminadas" antes de archivar (0 = nunca).
    archive_days: u32,
    /// Último día (AAAA-MM-DD) en que se mostró el resumen.
    last_digest: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { notify: true, archive_days: 7, last_digest: String::new() }
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Board {
    version: u32,
    /// Sube con cada cambio hecho del lado de Rust (ver `save_board`).
    rev: u64,
    /// En orden. Cada columna pertenece a uno.
    projects: Vec<Project>,
    columns: Vec<Column>,
    /// Eventos del calendario. Solo se cambian con `save_event` / `delete_event`
    /// (no viajan en `save_board`), así una ventana vieja no pisa lo que agregó el bot.
    events: Vec<Event>,
    /// Notas. Igual que los eventos: solo se cambian con `save_note` / `delete_note`.
    notes: Vec<Note>,
    /// Próximas repeticiones, ocultas hasta su fecha.
    scheduled: Vec<Task>,
    archive: Vec<Archived>,
    settings: Settings,
}

/// Tarea que Rust agregó a una columna. Si la ventana guarda un tablero viejo
/// (que no la incluye), se vuelve a insertar en vez de perderla.
struct Injection {
    rev: u64,
    column: String,
    task: Task,
}

struct Store {
    board: Board,
    injected: Vec<Injection>,
}

struct AppState {
    store: Mutex<Store>,
    path: PathBuf,
    files: PathBuf,
    data_dir: PathBuf,
    icon: Image<'static>,
    icon_alert: Image<'static>,
    /// Firma del último menú de la bandeja, para no rehacerlo si no cambió.
    tray_sig: Mutex<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn today() -> NaiveDate {
    Local::now().date_naive()
}

fn fmt_date(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn parse_date(s: &Option<String>) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s.as_deref()?, "%Y-%m-%d").ok()
}

fn new_id(prefix: &str) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    format!("{prefix}{:x}{:x}", now_ms(), COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn column(title: &str, color: &str, focus: bool, done: bool) -> Column {
    Column {
        id: new_id("c"),
        project: String::new(),
        title: title.into(),
        color: color.into(),
        focus,
        done,
        tasks: vec![],
    }
}

fn default_board() -> Board {
    let project = Project { id: new_id("p"), name: "Personal".into(), color: "#5e6ad2".into() };
    let mut columns = vec![
        column("Backlog", "#8b8d98", false, false),
        column("Por hacer", "#5e6ad2", false, false),
        column("En curso", "#f2994a", true, false),
        column("Hecho", "#4cb782", false, true),
    ];
    columns[1].tasks.push(Task {
        id: new_id("t"),
        title: "Probar el tablero".into(),
        description: "Arrastrá tarjetas entre columnas y hacé click para editarlas.\n\n\
- [x] Instalar\n- [ ] Crear mi primera columna\n- [ ] Marcar una columna en foco ★\n\n\
**Atajos globales**\n\n- `Ctrl+Alt+Espacio` → paleta rápida\n- `Ctrl+Alt+K` → mostrar/ocultar tablero"
            .into(),
        priority: 2,
        labels: vec!["demo".into()],
        created_at: now_ms(),
        ..Default::default()
    });
    for c in &mut columns {
        c.project = project.id.clone();
    }
    Board { version: BOARD_VERSION, projects: vec![project], columns, ..Default::default() }
}

/// Columnas nuevas para un proyecto (los proyectos se crean desde la ventana).
#[cfg(test)]
fn project_columns(project: &str) -> Vec<Column> {
    let mut cols = vec![
        column("Por hacer", "#5e6ad2", false, false),
        column("En curso", "#f2994a", false, false),
        column("Hecho", "#4cb782", false, true),
    ];
    for c in &mut cols {
        c.project = project.into();
    }
    cols
}

/// Que haya al menos un proyecto y que cada columna pertenezca a uno que exista.
fn ensure_projects(board: &mut Board) {
    if board.projects.is_empty() {
        board.projects.push(Project { id: new_id("p"), name: "Personal".into(), color: "#5e6ad2".into() });
    }
    let first = board.projects[0].id.clone();
    for c in &mut board.columns {
        if !board.projects.iter().any(|p| p.id == c.project) {
            c.project = first.clone();
        }
    }
}

/// Primera columna del primer proyecto (la "1ª columna" de la paleta).
fn first_column(board: &Board) -> Option<usize> {
    let p = board.projects.first().map(|p| p.id.as_str());
    board.columns.iter().position(|c| Some(c.project.as_str()) == p).or(if board.columns.is_empty() { None } else { Some(0) })
}

const BOARD_VERSION: u32 = 2;

/// v1: columna de terminadas. v2: proyectos (todo va a "Personal").
fn migrate(board: &mut Board) {
    if board.version < 1 {
        pick_done_column(board);
    }
    ensure_projects(board);
    board.version = BOARD_VERSION;
}

/// Tableros anteriores no tenían columna de terminadas: se elige una.
fn pick_done_column(board: &mut Board) {
    if board.columns.iter().any(|c| c.done) {
        return;
    }
    let is_done = |t: &str| {
        let t = t.to_lowercase();
        ["hecho", "done", "terminad", "complet", "listo", "finalizad"].iter().any(|w| t.contains(w))
    };
    let idx = board.columns.iter().position(|c| is_done(&c.title)).or(board.columns.len().checked_sub(1));
    if let Some(i) = idx {
        board.columns[i].done = true;
    }
}

/// Devuelve el tablero y si se leyó bien del disco.
fn load_board(path: &Path) -> (Board, bool) {
    let Ok(text) = fs::read_to_string(path) else {
        return (default_board(), false);
    };
    match serde_json::from_str::<Board>(&text) {
        Ok(mut board) => {
            migrate(&mut board);
            (board, true)
        }
        Err(_) => {
            // No pisar un archivo dañado: lo guardamos aparte.
            let _ = fs::copy(path, path.with_extension(format!("corrupt-{}.json", now_ms())));
            (default_board(), false)
        }
    }
}

/// Copia de seguridad por hora en backups/ (se guardan las últimas 72).
fn backup(path: &Path) {
    let Some(dir) = path.parent().map(|d| d.join("backups")) else { return };
    if !path.exists() || fs::create_dir_all(&dir).is_err() {
        return;
    }
    let hour = now_ms() / 3_600_000;
    let target = dir.join(format!("board-{hour}.json"));
    if target.exists() {
        return;
    }
    let _ = fs::copy(path, &target);
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut files: Vec<_> = entries.flatten().map(|e| e.path()).collect();
        files.sort();
        let excess = files.len().saturating_sub(72);
        for f in files.into_iter().take(excess) {
            let _ = fs::remove_file(f);
        }
    }
}

fn persist(path: &Path, board: &Board) -> Result<(), String> {
    backup(path);
    let json = serde_json::to_string_pretty(board).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Borra adjuntos que ya no pertenecen a ninguna tarea (se hace al iniciar,
/// así "Deshacer" funciona durante la sesión). Las archivadas conservan los suyos.
fn gc_attachments(files: &Path, board: &Board) {
    let Ok(entries) = fs::read_dir(files) else { return };
    let tasks: Vec<&Task> = board
        .columns
        .iter()
        .flat_map(|c| &c.tasks)
        .chain(board.archive.iter().map(|a| &a.task))
        .collect();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        match tasks.iter().find(|t| t.id == name) {
            None => {
                let _ = fs::remove_dir_all(entry.path());
            }
            Some(task) => {
                let Ok(inner) = fs::read_dir(entry.path()) else { continue };
                for f in inner.flatten() {
                    let fname = f.file_name().to_string_lossy().to_string();
                    if !task.attachments.iter().any(|a| a.file == fname) {
                        let _ = fs::remove_file(f.path());
                    }
                }
            }
        }
    }
}

// ---------- Repeticiones, archivo y vencimientos ----------

fn step(d: NaiveDate, r: &Recur) -> NaiveDate {
    let n = r.every.max(1);
    match r.unit.as_str() {
        "weekday" => {
            let mut x = d + Days::days(1);
            while matches!(x.weekday(), Weekday::Sat | Weekday::Sun) {
                x = x + Days::days(1);
            }
            x
        }
        "week" => d + Days::weeks(n as i64),
        "month" => d.checked_add_months(Months::new(n)).unwrap_or(d + Days::days(30)),
        _ => d + Days::days(n as i64),
    }
}

/// "- [x] algo" -> "- [ ] algo", para que la repetición arranque con la checklist limpia.
fn reset_checklists(desc: &str) -> String {
    desc.split('\n')
        .map(|line| {
            let body = line.trim_start().trim_start_matches('>').trim_start();
            let is_item = ["- [", "* [", "+ ["].iter().any(|p| body.starts_with(p));
            if is_item {
                line.replacen("[x]", "[ ]", 1).replacen("[X]", "[ ]", 1)
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn next_instance(t: &Task, r: &Recur, today: NaiveDate) -> Task {
    let mut next = step(parse_date(&t.due).unwrap_or(today), r);
    while next <= today {
        next = step(next, r);
    }
    Task {
        id: new_id("t"),
        title: t.title.clone(),
        description: reset_checklists(&t.description),
        priority: t.priority,
        labels: t.labels.clone(),
        due: Some(fmt_date(next)),
        time: t.time.clone(),
        reminded: None,
        created_at: now_ms(),
        attachments: vec![],
        done_at: None,
        recur: Some(r.clone()),
    }
}

/// Columna destino de una tarea que reaparece: la suya si sigue existiendo y
/// no es de terminadas; si no, la primera que no lo sea.
fn target_column(board: &Board, col_id: &str) -> usize {
    board
        .columns
        .iter()
        .position(|c| c.id == col_id && !c.done)
        .or_else(|| {
            let p = board.projects.first().map(|p| p.id.as_str());
            board.columns.iter().position(|c| !c.done && Some(c.project.as_str()) == p)
        })
        .or_else(|| board.columns.iter().position(|c| !c.done))
        .unwrap_or(0)
}

/// Marca cuándo entra/sale cada tarea de una columna de terminadas y programa
/// (o cancela) la siguiente repetición. Devuelve si cambió algo.
fn process(board: &mut Board, today: NaiveDate) -> bool {
    let mut changed = false;
    let mut spawn = vec![];
    let mut cancel = vec![];
    for col in &mut board.columns {
        for t in &mut col.tasks {
            if col.done && t.done_at.is_none() {
                t.done_at = Some(now_ms());
                changed = true;
                if let Some(r) = &t.recur {
                    spawn.push(next_instance(t, r, today));
                }
            } else if !col.done && t.done_at.is_some() {
                t.done_at = None;
                changed = true;
                if let Some(r) = &t.recur {
                    cancel.push(r.series.clone());
                }
            }
        }
    }
    board.scheduled.retain(|s| !s.recur.as_ref().is_some_and(|r| cancel.contains(&r.series)));
    for n in spawn {
        let series = &n.recur.as_ref().unwrap().series;
        if !board.scheduled.iter().any(|s| s.recur.as_ref().is_some_and(|r| &r.series == series)) {
            board.scheduled.push(n);
        }
    }
    changed
}

fn inject(store: &mut Store, task: Task, col_hint: &str) {
    let idx = target_column(&store.board, col_hint);
    if store.board.columns.is_empty() {
        ensure_projects(&mut store.board);
        let mut c = column("Por hacer", "#5e6ad2", false, false);
        c.project = store.board.projects[0].id.clone();
        store.board.columns.push(c);
    }
    let col = &mut store.board.columns[idx];
    store.injected.push(Injection { rev: store.board.rev + 1, column: col.id.clone(), task: task.clone() });
    let excess = store.injected.len().saturating_sub(50);
    store.injected.drain(..excess);
    col.tasks.push(task);
}

/// Saca las repeticiones cuya fecha llegó.
fn release_scheduled(store: &mut Store, today: NaiveDate) -> bool {
    let (ready, rest): (Vec<Task>, Vec<Task>) = std::mem::take(&mut store.board.scheduled)
        .into_iter()
        .partition(|t| parse_date(&t.due).map_or(true, |d| d <= today));
    store.board.scheduled = rest;
    let changed = !ready.is_empty();
    for t in ready {
        let col = t.recur.as_ref().map(|r| r.column.clone()).unwrap_or_default();
        inject(store, t, &col);
    }
    changed
}

fn archive_where(board: &mut Board, pred: impl Fn(&Column, &Task) -> bool) -> usize {
    let mut moved = vec![];
    for col in &mut board.columns {
        let (out, keep): (Vec<Task>, Vec<Task>) =
            std::mem::take(&mut col.tasks).into_iter().partition(|t| pred(col, t));
        col.tasks = keep;
        for task in out {
            moved.push(Archived { task, column: col.id.clone(), column_title: col.title.clone(), archived_at: now_ms() });
        }
    }
    let n = moved.len();
    board.archive.extend(moved);
    n
}

fn auto_archive(board: &mut Board) -> bool {
    let days = board.settings.archive_days;
    if days == 0 {
        return false;
    }
    let cutoff = now_ms().saturating_sub(days as u64 * DAY_MS);
    archive_where(board, |c, t| c.done && t.done_at.is_some_and(|d| d < cutoff)) > 0
}

/// (vencidas, para hoy) en columnas que no son de terminadas.
fn due_lists(board: &Board, today: NaiveDate) -> (Vec<&Task>, Vec<&Task>) {
    let mut late = vec![];
    let mut now = vec![];
    for t in board.columns.iter().filter(|c| !c.done).flat_map(|c| &c.tasks) {
        match parse_date(&t.due) {
            Some(d) if d < today => late.push(t),
            Some(d) if d == today => now.push(t),
            _ => {}
        }
    }
    (late, now)
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn due_summary(late: usize, now: usize) -> String {
    match (late, now) {
        (0, n) => plural(n, "para hoy", "para hoy"),
        (l, 0) => plural(l, "vencida", "vencidas"),
        (l, n) => format!("{} · {}", plural(l, "vencida", "vencidas"), plural(n, "para hoy", "para hoy")),
    }
}

fn parse_time(s: &Option<String>) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(s.as_deref()?, "%H:%M").ok()
}

/// Un recordatorio que hay que mandar ahora.
pub struct Reminder {
    time: String,
    title: String,
    /// "Proyecto · Columna"
    place: String,
}

/// Tareas de hoy cuya hora ya llegó y todavía no avisaron. Las marca como avisadas.
fn due_reminders(board: &mut Board, now: NaiveDateTime) -> Vec<Reminder> {
    // Además del campo guardado, se recuerda en memoria lo ya avisado: si la
    // ventana guarda una copia vieja de la tarea, no se vuelve a avisar.
    static SENT: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let mut sent = SENT.lock().unwrap();
    let today = fmt_date(now.date());
    let mut out = vec![];
    let projects = board.projects.clone();
    for col in board.columns.iter_mut().filter(|c| !c.done) {
        let project = projects.iter().find(|p| p.id == col.project).map(|p| p.name.as_str()).unwrap_or("");
        for t in &mut col.tasks {
            let (Some(due), Some(time)) = (&t.due, parse_time(&t.time)) else { continue };
            if *due != today || time > now.time() {
                continue;
            }
            let key = format!("{due} {}", time.format("%H:%M"));
            let mem = format!("{}|{key}", t.id);
            if t.reminded.as_deref() == Some(key.as_str()) || sent.contains(&mem) {
                continue;
            }
            t.reminded = Some(key);
            sent.push(mem);
            let place = if projects.len() > 1 { format!("{project} · {}", col.title) } else { col.title.clone() };
            out.push(Reminder { time: time.format("%H:%M").to_string(), title: t.title.clone(), place });
        }
    }
    for e in &mut board.events {
        let Some(time) = parse_time(&e.time) else { continue };
        if e.date != today || time > now.time() {
            continue;
        }
        let key = format!("{} {}", e.date, time.format("%H:%M"));
        let mem = format!("{}|{key}", e.id);
        if e.reminded.as_deref() == Some(key.as_str()) || sent.contains(&mem) {
            continue;
        }
        e.reminded = Some(key);
        sent.push(mem);
        let mut place = "Evento".to_string();
        if let Some(end) = &e.end {
            place.push_str(&format!(" hasta las {end}"));
        }
        if let Some(p) = e.project.as_ref().and_then(|id| projects.iter().find(|p| &p.id == id)) {
            place.push_str(&format!(" · {}", p.name));
        }
        out.push(Reminder { time: time.format("%H:%M").to_string(), title: e.title.clone(), place });
    }
    let excess = sent.len().saturating_sub(500);
    sent.drain(..excess);
    out
}

/// Se corre al iniciar y cada minuto: repeticiones, archivo, recordatorios y resumen diario.
fn tick(app: &AppHandle) {
    let state = app.state::<AppState>();
    let today = today();
    let mut digest = None;
    let mut reminders = vec![];
    let changed = {
        let mut store = state.store.lock().unwrap();
        let mut changed = release_scheduled(&mut store, today);
        let board = &mut store.board;
        changed |= auto_archive(board);
        changed |= process(board, today);
        reminders = due_reminders(board, Local::now().naive_local());
        changed |= !reminders.is_empty();
        let today_s = fmt_date(today);
        if board.settings.last_digest != today_s {
            if board.settings.notify {
                let (late, now) = due_lists(board, today);
                if !late.is_empty() || !now.is_empty() {
                    let titles: Vec<String> = late
                        .iter()
                        .map(|t| format!("⚠ {}", t.title))
                        .chain(now.iter().map(|t| format!("• {}", t.title)))
                        .collect();
                    let mut body = titles.iter().take(4).cloned().collect::<Vec<_>>().join("\n");
                    if titles.len() > 4 {
                        body.push_str(&format!("\n… y {} más", titles.len() - 4));
                    }
                    digest = Some((format!("Toto: {}", due_summary(late.len(), now.len())), body));
                }
            }
            board.settings.last_digest = today_s;
            changed = true;
        }
        if changed {
            board.rev += 1;
            let _ = persist(&state.path, board);
        }
        changed
    };
    if changed {
        let _ = app.emit("board-updated", ());
    }
    refresh_tray(app);
    if let Some((title, body)) = digest {
        notify(app, &title, &body);
    }
    for r in &reminders {
        notify(app, &format!("⏰ {} · {}", r.time, r.title), &r.place);
    }
    bot::remind(app, &reminders);
    bot::maybe_digest(app);
}

// ---------- Notificaciones (Windows) ----------

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// Registra la app para que Windows muestre sus notificaciones con nombre e
/// ícono propios aunque no esté instalada (exe suelto).
#[cfg(windows)]
fn register_notifications(app: &AppHandle, icon: &Path) {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE,
        REG_SZ,
    };
    let key = wide(&format!("Software\\Classes\\AppUserModelId\\{}", app.config().identifier));
    let icon = icon.to_string_lossy().into_owned();
    unsafe {
        let mut h: HKEY = std::ptr::null_mut();
        let ok = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            std::ptr::null(),
            &mut h,
            std::ptr::null_mut(),
        );
        if ok != 0 {
            return;
        }
        for (name, value) in [("DisplayName", "Toto"), ("IconUri", icon.as_str())] {
            let v = wide(value);
            RegSetValueExW(h, wide(name).as_ptr(), 0, REG_SZ, v.as_ptr() as *const u8, (v.len() * 2) as u32);
        }
        RegCloseKey(h);
    }
}

#[cfg(windows)]
fn notify(app: &AppHandle, title: &str, body: &str) {
    use tauri_winrt_notification::{IconCrop, Toast};
    let icon = app.state::<AppState>().data_dir.join("notify-icon.png");
    let handle = app.clone();
    let mut toast = Toast::new(&app.config().identifier).title(title).text1(body);
    if icon.exists() {
        toast = toast.icon(&icon, IconCrop::Square, "Toto");
    }
    let result = toast
        .on_activated(move |_| {
            show_main(&handle);
            Ok(())
        })
        .show();
    if let Err(e) = result {
        eprintln!("No se pudo mostrar la notificación: {e:?}");
    }
}

#[cfg(not(windows))]
fn notify(_app: &AppHandle, _title: &str, _body: &str) {}

/// El hilo del tick usa WinRT (notificaciones): necesita COM inicializado.
#[cfg(windows)]
fn init_com() {
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    unsafe {
        CoInitializeEx(std::ptr::null(), COINIT_MULTITHREADED as u32);
    }
}

#[cfg(not(windows))]
fn init_com() {}

// ---------- Texto rápido ----------

/// "@18:00", "@9:30", "@18hs", "@18h" -> "18:00". "@18" a secas no cuenta.
fn quick_time(w: &str) -> Option<String> {
    let w = w.strip_prefix('@')?.to_lowercase();
    let (h, m) = if let Some((h, m)) = w.split_once(':') {
        let m = m.strip_suffix("hs").or_else(|| m.strip_suffix('h')).unwrap_or(m);
        if m.len() != 2 {
            return None;
        }
        (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?)
    } else {
        let h = w.strip_suffix("hs").or_else(|| w.strip_suffix('h'))?;
        (h.parse::<u32>().ok()?, 0)
    };
    NaiveTime::from_hms_opt(h, m, 0).map(|t| t.format("%H:%M").to_string())
}

/// Texto rápido ya interpretado.
struct Quick {
    title: String,
    labels: Vec<String>,
    priority: u8,
    due: Option<String>,
    time: Option<String>,
}

/// "Llamar al contador #trabajo !alta @mañana @18:00"
fn parse_quick(text: &str) -> Quick {
    let mut words = vec![];
    let mut labels = vec![];
    let mut priority = 0;
    let mut due = None;
    let mut time = None;
    for w in text.split_whitespace() {
        if let Some(t) = quick_time(w) {
            time = Some(t);
            continue;
        }
        if let Some(l) = w.strip_prefix('#').filter(|l| !l.is_empty()) {
            labels.push(l.to_lowercase());
            continue;
        }
        let d = w.strip_prefix('@').and_then(|d| match d.to_lowercase().as_str() {
            "hoy" => Some(today()),
            "mañana" | "manana" => Some(today() + Days::days(1)),
            _ => None,
        });
        if let Some(d) = d {
            due = Some(fmt_date(d));
            continue;
        }
        let p = w.strip_prefix('!').and_then(|p| match p.to_lowercase().as_str() {
            "1" | "baja" | "low" => Some(1),
            "2" | "media" | "med" => Some(2),
            "3" | "alta" | "high" => Some(3),
            "4" | "urgente" | "urg" => Some(4),
            _ => None,
        });
        match p {
            Some(p) => priority = p,
            None => words.push(w),
        }
    }
    // Con hora y sin día: hoy, o mañana si esa hora ya pasó.
    if let (Some(t), None) = (&time, &due) {
        let now = Local::now().naive_local();
        let at = NaiveTime::parse_from_str(t, "%H:%M").ok();
        let d = if at.is_some_and(|at| at > now.time()) { now.date() } else { now.date() + Days::days(1) };
        due = Some(fmt_date(d));
    }
    Quick { title: words.join(" "), labels, priority, due, time }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn safe_segment(s: &str) -> bool {
    !s.is_empty() && !s.contains(['/', '\\', ':']) && !s.contains("..")
}

fn sanitize_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .collect();
    let cleaned: String = cleaned.trim().trim_matches('.').chars().take(120).collect();
    if cleaned.is_empty() {
        "archivo".into()
    } else {
        cleaned
    }
}

#[cfg(windows)]
fn shell_open(target: &str, reveal: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("explorer");
    if reveal {
        cmd.raw_arg(format!("/select,\"{target}\""));
    } else {
        cmd.arg(target);
    }
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn shell_open(target: &str, _reveal: bool) -> Result<(), String> {
    let bin = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(bin).arg(target).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---------- Comandos ----------

/// Aplica un cambio hecho desde Rust: guarda, sube la revisión y avisa a las ventanas.
fn mutate<R>(app: &AppHandle, f: impl FnOnce(&mut Store) -> Result<R, String>) -> Result<R, String> {
    let state = app.state::<AppState>();
    let out = {
        let mut store = state.store.lock().unwrap();
        let out = f(&mut store)?;
        process(&mut store.board, today());
        store.board.rev += 1;
        persist(&state.path, &store.board)?;
        out
    };
    refresh_tray(app);
    let _ = app.emit("board-updated", ());
    Ok(out)
}

#[tauri::command]
fn get_board(state: State<AppState>) -> Board {
    state.store.lock().unwrap().board.clone()
}

/// La ventana principal manda sus columnas junto con la revisión que conoce.
#[tauri::command]
fn save_board(
    app: AppHandle,
    state: State<AppState>,
    mut columns: Vec<Column>,
    projects: Option<Vec<Project>>,
    rev: u64,
) -> Result<(), String> {
    let changed = {
        let mut store = state.store.lock().unwrap();
        // Lo archivado no vuelve por un guardado viejo.
        let archived: HashSet<String> = store.board.archive.iter().map(|a| a.task.id.clone()).collect();
        for c in &mut columns {
            c.tasks.retain(|t| !archived.contains(&t.id));
        }
        // Tareas que Rust agregó después de lo que la ventana vio.
        let mut changed = false;
        for inj in store.injected.iter().filter(|i| i.rev > rev) {
            if columns.iter().flat_map(|c| &c.tasks).any(|t| t.id == inj.task.id) {
                continue;
            }
            let idx = columns.iter().position(|c| c.id == inj.column).unwrap_or(0);
            if let Some(c) = columns.get_mut(idx) {
                c.tasks.push(inj.task.clone());
                changed = true;
            }
        }
        store.board.columns = columns;
        if let Some(p) = projects.filter(|p| !p.is_empty()) {
            store.board.projects = p;
        }
        ensure_projects(&mut store.board);
        changed |= process(&mut store.board, today());
        if changed {
            store.board.rev += 1;
        }
        persist(&state.path, &store.board)?;
        changed
    };
    refresh_tray(&app);
    if changed {
        let _ = app.emit("board-updated", ());
    } else {
        let _ = app.emit_to("quick", "board-updated", ());
    }
    Ok(())
}

/// Valida y normaliza un evento (fecha, horas, título).
fn clean_event(mut e: Event) -> Result<Event, String> {
    e.title = e.title.trim().to_string();
    if e.title.is_empty() {
        return Err("Falta el título".into());
    }
    NaiveDate::parse_from_str(&e.date, "%Y-%m-%d").map_err(|_| format!("Fecha inválida: {}", e.date))?;
    let norm = |t: &Option<String>| -> Result<Option<String>, String> {
        match t.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            None => Ok(None),
            Some(t) => NaiveTime::parse_from_str(t, "%H:%M")
                .map(|t| Some(t.format("%H:%M").to_string()))
                .map_err(|_| format!("Hora inválida: {t}")),
        }
    };
    e.time = norm(&e.time)?;
    e.end = if e.time.is_some() { norm(&e.end)? } else { None };
    if e.id.is_empty() {
        e.id = new_id("e");
    }
    if e.created_at == 0 {
        e.created_at = now_ms();
    }
    Ok(e)
}

/// Crea o actualiza un evento; los eventos quedan ordenados por fecha y hora.
fn upsert_event(board: &mut Board, e: Event) {
    match board.events.iter_mut().find(|x| x.id == e.id) {
        Some(x) => *x = e,
        None => board.events.push(e),
    }
    board.events.sort_by(|a, b| (&a.date, a.time.as_deref().unwrap_or("")).cmp(&(&b.date, b.time.as_deref().unwrap_or(""))));
}

#[tauri::command]
fn save_event(app: AppHandle, event: Event) -> Result<Event, String> {
    let e = clean_event(event)?;
    mutate(&app, |store| {
        upsert_event(&mut store.board, e.clone());
        Ok(e)
    })
}

#[tauri::command]
fn delete_event(app: AppHandle, id: String) -> Result<(), String> {
    mutate(&app, |store| {
        store.board.events.retain(|e| e.id != id);
        Ok(())
    })
}

/// Crea o actualiza una nota. Las más recientes primero.
fn upsert_note(board: &mut Board, mut n: Note) -> Result<Note, String> {
    n.title = n.title.trim().to_string();
    if n.title.is_empty() && n.body.trim().is_empty() {
        return Err("La nota está vacía".into());
    }
    if n.id.is_empty() {
        n.id = new_id("n");
    }
    let now = now_ms();
    if n.created_at == 0 {
        n.created_at = now;
    }
    n.updated_at = now;
    board.notes.retain(|x| x.id != n.id);
    board.notes.insert(0, n.clone());
    Ok(n)
}

#[tauri::command]
fn save_note(app: AppHandle, note: Note) -> Result<Note, String> {
    mutate(&app, |store| upsert_note(&mut store.board, note))
}

#[tauri::command]
fn delete_note(app: AppHandle, id: String) -> Result<(), String> {
    mutate(&app, |store| {
        store.board.notes.retain(|n| n.id != id);
        Ok(())
    })
}

/// "nota: comprar pilas" → texto de la nota; si no empieza así, None.
fn note_text(text: &str) -> Option<&str> {
    let t = text.trim();
    let head = t.get(..5)?;
    head.eq_ignore_ascii_case("nota:").then(|| t[5..].trim())
}

#[tauri::command]
fn quick_add(app: AppHandle, text: String, to_focus: bool) -> Result<String, String> {
    if let Some(body) = note_text(&text) {
        let body = body.to_string();
        return mutate(&app, |store| upsert_note(&mut store.board, Note { body, ..Default::default() }).map(|n| n.id));
    }
    let Quick { title, labels, priority, due, time } = parse_quick(&text);
    if title.is_empty() {
        return Err("Falta el título".into());
    }
    mutate(&app, |store| {
        let task = Task { id: new_id("t"), title, priority, labels, due, time, created_at: now_ms(), ..Default::default() };
        let id = task.id.clone();
        let hint = if to_focus {
            store.board.columns.iter().find(|c| c.focus).map(|c| c.id.clone())
        } else {
            first_column(&store.board).map(|i| store.board.columns[i].id.clone())
        };
        // Si se pidió explícitamente una columna (aunque sea de terminadas), va ahí.
        match hint.and_then(|h| store.board.columns.iter().position(|c| c.id == h)) {
            Some(i) => {
                let col = &mut store.board.columns[i];
                store.injected.push(Injection { rev: store.board.rev + 1, column: col.id.clone(), task: task.clone() });
                col.tasks.push(task);
            }
            None => inject(store, task, ""),
        }
        Ok(id)
    })
}

#[tauri::command]
fn move_task(app: AppHandle, task_id: String, delta: i32) -> Result<(), String> {
    mutate(&app, |store| {
        let board = &mut store.board;
        let found = board.columns.iter().enumerate().find_map(|(ci, c)| {
            c.tasks.iter().position(|t| t.id == task_id).map(|ti| (ci, ti))
        });
        let Some((ci, ti)) = found else {
            return Err("La tarea ya no existe".into());
        };
        let target = ci as i32 + delta;
        if target >= 0 && target < board.columns.len() as i32 {
            let task = board.columns[ci].tasks.remove(ti);
            board.columns[target as usize].tasks.push(task);
        }
        Ok(())
    })
}

#[tauri::command]
fn archive_tasks(app: AppHandle, ids: Vec<String>) -> Result<usize, String> {
    mutate(&app, |store| Ok(archive_where(&mut store.board, |_, t| ids.contains(&t.id))))
}

#[tauri::command]
fn restore_archived(app: AppHandle, id: String) -> Result<(), String> {
    mutate(&app, |store| {
        let i = store.board.archive.iter().position(|a| a.task.id == id).ok_or("Ya no está en el archivo")?;
        let a = store.board.archive.remove(i);
        // Vuelve a su columna; si ya no existe, a una con el mismo nombre o a la primera.
        let col = store
            .board
            .columns
            .iter()
            .find(|c| c.id == a.column)
            .or_else(|| store.board.columns.iter().find(|c| c.title == a.column_title))
            .map(|c| c.id.clone())
            .unwrap_or_default();
        let mut task = a.task;
        task.done_at = None;
        match store.board.columns.iter().position(|c| c.id == col) {
            Some(ci) => {
                store.injected.push(Injection { rev: store.board.rev + 1, column: col, task: task.clone() });
                store.board.columns[ci].tasks.push(task);
            }
            None => inject(store, task, ""),
        }
        Ok(())
    })
}

#[tauri::command]
fn delete_archived(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    mutate(&app, |store| {
        store.board.archive.retain(|a| !ids.contains(&a.task.id));
        Ok(())
    })
}

/// Muestra ya una repetición programada.
#[tauri::command]
fn release_now(app: AppHandle, id: String) -> Result<(), String> {
    mutate(&app, |store| {
        let i = store.board.scheduled.iter().position(|t| t.id == id).ok_or("Ya no está programada")?;
        let t = store.board.scheduled.remove(i);
        let col = t.recur.as_ref().map(|r| r.column.clone()).unwrap_or_default();
        inject(store, t, &col);
        Ok(())
    })
}

/// Cancela una repetición programada (y la serie deja de repetirse).
#[tauri::command]
fn cancel_scheduled(app: AppHandle, id: String) -> Result<(), String> {
    mutate(&app, |store| {
        let Some(series) = store
            .board
            .scheduled
            .iter()
            .find(|t| t.id == id)
            .and_then(|t| t.recur.as_ref().map(|r| r.series.clone()))
        else {
            store.board.scheduled.retain(|t| t.id != id);
            return Ok(());
        };
        store.board.scheduled.retain(|t| t.id != id);
        // Que las copias que siguen en el tablero no vuelvan a programarla.
        for t in store.board.columns.iter_mut().flat_map(|c| c.tasks.iter_mut()) {
            if t.recur.as_ref().is_some_and(|r| r.series == series) {
                t.recur = None;
            }
        }
        Ok(())
    })
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    notify: bool,
    archive_days: u32,
    autostart: bool,
}

fn autostart_enabled(app: &AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn get_settings(app: AppHandle, state: State<AppState>) -> SettingsView {
    let s = state.store.lock().unwrap().board.settings.clone();
    SettingsView { notify: s.notify, archive_days: s.archive_days, autostart: autostart_enabled(&app) }
}

#[tauri::command]
fn set_settings(app: AppHandle, settings: SettingsView) -> Result<SettingsView, String> {
    if settings.autostart != autostart_enabled(&app) {
        let al = app.autolaunch();
        let r = if settings.autostart { al.enable() } else { al.disable() };
        r.map_err(|e| format!("No se pudo cambiar el inicio con Windows: {e}"))?;
    }
    mutate(&app, |store| {
        let s = &mut store.board.settings;
        s.notify = settings.notify;
        s.archive_days = settings.archive_days;
        Ok(())
    })?;
    tick(&app); // aplica el archivo automático con el nuevo plazo
    let _ = app.emit("settings-updated", ());
    Ok(get_settings(app.clone(), app.state::<AppState>()))
}

#[tauri::command]
fn open_task(app: AppHandle, task_id: String) {
    show_main(&app);
    let _ = app.emit_to("main", "open-task", task_id);
}

#[tauri::command]
fn hide_window(window: tauri::WebviewWindow) {
    let _ = window.hide();
}

#[tauri::command]
fn attachments_dir(state: State<AppState>) -> String {
    state.files.to_string_lossy().into_owned()
}

/// Recibe el archivo como cuerpo binario; metadatos en headers (URL-encoded).
#[tauri::command]
fn add_attachment(state: State<'_, AppState>, request: Request<'_>) -> Result<Attachment, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Se esperaba un archivo".into());
    };
    if data.len() > MAX_ATTACHMENT {
        return Err("El archivo supera los 100 MB".into());
    }
    let header = |k: &str| {
        request
            .headers()
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(percent_decode)
    };
    let task_id = header("x-task-id").ok_or("Tarea inválida")?;
    let name = header("x-file-name").unwrap_or_default();
    save_attachment(&state.files, &task_id, &name, data, &header("x-mime").unwrap_or_default())
}

/// Guarda un archivo en attachments/<task_id>/ y devuelve su adjunto.
fn save_attachment(files: &Path, task_id: &str, name: &str, data: &[u8], mime: &str) -> Result<Attachment, String> {
    if !safe_segment(task_id) {
        return Err("Tarea inválida".into());
    }
    let name = sanitize_name(name);
    let id = new_id("a");
    let file = format!("{id}-{name}");
    let dir = files.join(task_id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(dir.join(&file), data).map_err(|e| e.to_string())?;
    Ok(Attachment { id, name, file, size: data.len() as u64, mime: mime.into(), added_at: now_ms() })
}

#[tauri::command]
fn open_attachment(state: State<AppState>, task_id: String, file: String, reveal: bool) -> Result<(), String> {
    if !safe_segment(&task_id) || !safe_segment(&file) {
        return Err("Ruta inválida".into());
    }
    let path = state.files.join(&task_id).join(&file);
    if !path.exists() {
        return Err("El archivo ya no existe".into());
    }
    shell_open(&path.to_string_lossy(), reveal)
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let ok = ["http://", "https://", "mailto:"].iter().any(|p| url.to_lowercase().starts_with(p));
    if !ok || url.chars().any(|c| c.is_whitespace() || c == '"') {
        return Err("Link no permitido".into());
    }
    shell_open(&url, false)
}

// ---------- Ventanas ----------

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        force_foreground(&w);
        let _ = w.set_focus();
    }
}

#[cfg(windows)]
fn is_foreground(w: &tauri::WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    w.hwnd()
        .map(|h| unsafe { GetForegroundWindow() } == h.0 as _)
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn is_foreground(w: &tauri::WebviewWindow) -> bool {
    w.is_focused().unwrap_or(false)
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let visible = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
        if visible && is_foreground(&w) {
            let _ = w.hide();
        } else {
            show_main(app);
        }
    }
}

/// Momento (ms) en que se mostró la paleta: ignoramos el "blur" de los primeros instantes.
static QUICK_SHOWN_AT: AtomicU64 = AtomicU64::new(0);

fn toggle_quick(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("quick") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            QUICK_SHOWN_AT.store(now_ms(), Ordering::Relaxed);
            let _ = app.emit_to("quick", "quick-open", ());
            let _ = w.center();
            let _ = w.show();
            force_foreground(&w);
            let _ = w.set_focus();
        }
    }
}

/// Windows no deja que una app en segundo plano tome el foco. Este es el truco
/// habitual (PowerToys Run, Raycast…): enganchar temporalmente nuestra cola de
/// entrada a la de la ventana activa y recién ahí pedir el primer plano.
#[cfg(windows)]
fn force_foreground(w: &tauri::WebviewWindow) {
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
    };
    let Ok(hwnd) = w.hwnd() else { return };
    let hwnd = hwnd.0 as _;
    unsafe {
        let fg = GetForegroundWindow();
        let fg_thread = GetWindowThreadProcessId(fg, std::ptr::null_mut());
        let me = GetCurrentThreadId();
        let attached = fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, 1) != 0;
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        if attached {
            AttachThreadInput(me, fg_thread, 0);
        }
    }
}

#[cfg(not(windows))]
fn force_foreground(_w: &tauri::WebviewWindow) {}

// ---------- Bandeja ----------

fn menu_text(s: &str) -> String {
    let s = s.replace('&', "&&"); // '&' es mnemónico en menús de Windows
    if s.chars().count() > 48 {
        format!("{}…", s.chars().take(47).collect::<String>())
    } else {
        s
    }
}

fn prio_mark(p: u8) -> &'static str {
    match p {
        4 => "🔴 ",
        3 => "🟠 ",
        _ => "",
    }
}

/// Ícono de la bandeja con un punto rojo arriba a la derecha (hay vencimientos).
fn with_dot(img: &Image<'_>) -> Image<'static> {
    let (w, h) = (img.width(), img.height());
    let mut px = img.rgba().to_vec();
    let s = w as f32;
    let r = s * 0.24;
    let gap = s * 0.07;
    let (cx, cy) = (s - r - s * 0.01, r + s * 0.01);
    for y in 0..h {
        for x in 0..w {
            let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let i = ((y * w + x) * 4) as usize;
            // Recorte transparente alrededor del punto, para que se lea sobre el ícono.
            let cut = (r + gap + 0.5 - d).clamp(0.0, 1.0);
            px[i + 3] = (px[i + 3] as f32 * (1.0 - cut)) as u8;
            let a = (r + 0.5 - d).clamp(0.0, 1.0);
            if a > 0.0 {
                for (k, c) in [235u8, 87, 87].iter().enumerate() {
                    px[i + k] = (px[i + k] as f32 * (1.0 - a) + *c as f32 * a) as u8;
                }
                px[i + 3] = (px[i + 3] as f32).max(255.0 * a) as u8;
            }
        }
    }
    Image::new_owned(px, w, h)
}

fn build_menu(app: &AppHandle, board: &Board, autostart: bool) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(app, "show", "Mostrar tablero\tCtrl+Alt+K", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "quick", "Paleta rápida…\tCtrl+Alt+Espacio", true, None::<&str>)?)?;

    let (late, now) = due_lists(board, today());
    if !late.is_empty() || !now.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        let header = format!("⏰ {}", due_summary(late.len(), now.len()));
        menu.append(&MenuItem::with_id(app, "hdr:due", header, false, None::<&str>)?)?;
        let all: Vec<(&Task, bool)> = late.iter().map(|t| (*t, true)).chain(now.iter().map(|t| (*t, false))).collect();
        for (t, is_late) in all.iter().take(TRAY_MAX_DUE) {
            let mark = if *is_late { "⚠ " } else { prio_mark(t.priority) };
            let label = format!("   {mark}{}", menu_text(&t.title));
            menu.append(&MenuItem::with_id(app, format!("task:{}", t.id), label, true, None::<&str>)?)?;
        }
        if all.len() > TRAY_MAX_DUE {
            let more = format!("   … y {} más", all.len() - TRAY_MAX_DUE);
            menu.append(&MenuItem::with_id(app, "more:due", more, false, None::<&str>)?)?;
        }
    }

    for col in board.columns.iter().filter(|c| c.focus) {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        let name = match board.projects.iter().find(|p| p.id == col.project) {
            Some(p) if board.projects.len() > 1 => format!("{} · {}", p.name, col.title),
            _ => col.title.clone(),
        };
        let header = format!("★ {} ({})", menu_text(&name), col.tasks.len());
        menu.append(&MenuItem::with_id(app, format!("hdr:{}", col.id), header, false, None::<&str>)?)?;
        if col.tasks.is_empty() {
            menu.append(&MenuItem::with_id(app, format!("empty:{}", col.id), "   (vacía)", false, None::<&str>)?)?;
        }
        for t in col.tasks.iter().take(TRAY_MAX_TASKS) {
            let label = format!("   {}{}", prio_mark(t.priority), menu_text(&t.title));
            // Los ids de menú tienen que ser únicos: una tarea puede estar también en "vence hoy".
            menu.append(&MenuItem::with_id(app, format!("task:{}:{}", t.id, col.id), label, true, None::<&str>)?)?;
        }
        if col.tasks.len() > TRAY_MAX_TASKS {
            let more = format!("   … y {} más", col.tasks.len() - TRAY_MAX_TASKS);
            menu.append(&MenuItem::with_id(app, format!("more:{}", col.id), more, false, None::<&str>)?)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&CheckMenuItem::with_id(app, "autostart", "Iniciar con Windows", true, autostart, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?)?;
    Ok(menu)
}

fn refresh_tray(app: &AppHandle) {
    let state = app.state::<AppState>();
    let board = state.store.lock().unwrap().board.clone();
    let autostart = autostart_enabled(app);
    let (late, now) = due_lists(&board, today());
    let (n_late, n_now) = (late.len(), now.len());

    // Solo se rehace el menú si cambió algo de lo que muestra.
    let mut sig = format!("{autostart}|{}|", today());
    for t in late.iter().chain(now.iter()) {
        sig += &format!("{}:{}:{};", t.id, t.title, t.priority);
    }
    for p in &board.projects {
        sig += &format!("|{}", p.name);
    }
    for c in board.columns.iter().filter(|c| c.focus) {
        sig += &format!("|{}:{}:{}", c.id, c.title, c.tasks.len());
        for t in c.tasks.iter().take(TRAY_MAX_TASKS) {
            sig += &format!("{}:{}:{};", t.id, t.title, t.priority);
        }
    }
    {
        let mut last = state.tray_sig.lock().unwrap();
        if *last == sig {
            return;
        }
        *last = sig;
    }

    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    if let Ok(menu) = build_menu(app, &board, autostart) {
        let _ = tray.set_menu(Some(menu));
    }
    let alert = n_late + n_now > 0;
    let _ = tray.set_icon(Some(if alert { state.icon_alert.clone() } else { state.icon.clone() }));
    let focus: usize = board.columns.iter().filter(|c| c.focus).map(|c| c.tasks.len()).sum();
    let mut tip = format!("Toto — {focus} en foco");
    if alert {
        tip += &format!("\n{}", due_summary(n_late, n_now));
    }
    let _ = tray.set_tooltip(Some(tip));
}

// ---------- App ----------

fn main() {
    let quick_sc = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Space);
    let board_sc = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyK);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        // Nombre de la entrada de registro de "Iniciar con Windows": el de antes de llamarse Toto, para no duplicarla.
        .plugin(tauri_plugin_autostart::Builder::new().app_name("Tablero").arg("--hidden").build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, sc, ev| {
                    if ev.state() != ShortcutState::Pressed {
                        return;
                    }
                    if sc == &quick_sc {
                        toggle_quick(app);
                    } else if sc == &board_sc {
                        toggle_main(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_board,
            save_board,
            quick_add,
            save_event,
            save_note,
            delete_note,
            delete_event,
            move_task,
            archive_tasks,
            restore_archived,
            delete_archived,
            release_now,
            cancel_scheduled,
            get_settings,
            set_settings,
            open_task,
            hide_window,
            attachments_dir,
            add_attachment,
            open_attachment,
            open_external,
            bot::bot_status,
            bot::bot_set_token,
            bot::bot_set_key,
            bot::bot_unlink,
            bot::bot_set_digest
        ])
        .on_menu_event(|app, ev| {
            let id = ev.id().as_ref();
            match id {
                "show" => show_main(app),
                "quick" => toggle_quick(app),
                "quit" => app.exit(0),
                "autostart" => {
                    let al = app.autolaunch();
                    let _ = if autostart_enabled(app) { al.disable() } else { al.enable() };
                    refresh_tray(app);
                    let _ = app.emit("settings-updated", ());
                }
                _ => {
                    if let Some(rest) = id.strip_prefix("task:") {
                        let task_id = rest.split(':').next().unwrap_or(rest).to_string();
                        show_main(app);
                        let _ = app.emit_to("main", "open-task", task_id);
                    }
                }
            }
        })
        .on_window_event(|window, ev| match ev {
            // Cerrar = esconder en la bandeja. Para salir: menú de la bandeja → Salir.
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
            }
            WindowEvent::Focused(false) if window.label() == "quick" => {
                if now_ms().saturating_sub(QUICK_SHOWN_AT.load(Ordering::Relaxed)) > 400 {
                    let _ = window.hide();
                }
            }
            _ => {}
        })
        .setup(move |app| {
            let dir = app.path().app_data_dir()?;
            let files = dir.join("attachments");
            fs::create_dir_all(&files)?;
            let path = dir.join("board.json");
            let (mut board, loaded) = load_board(&path);
            if loaded {
                gc_attachments(&files, &board);
            }
            if process(&mut board, today()) || !path.exists() {
                let _ = persist(&path, &board);
            }
            app.asset_protocol_scope().allow_directory(&files, true)?;

            let icon = app.default_window_icon().cloned().expect("falta el ícono").to_owned();
            let icon_alert = with_dot(&icon);
            app.manage(AppState {
                store: Mutex::new(Store { board: board.clone(), injected: vec![] }),
                path,
                files,
                data_dir: dir.clone(),
                icon: icon.clone(),
                icon_alert,
                tray_sig: Mutex::new(String::new()),
            });
            app.manage(bot::Bot::load(&dir));

            #[cfg(windows)]
            {
                let icon_path = dir.join("notify-icon.png");
                let _ = fs::write(&icon_path, include_bytes!("../icons/icon.png"));
                register_notifications(app.handle(), &icon_path);
            }

            // Las ventanas se crean recién acá, con el estado ya cargado.
            // Con --hidden (inicio con Windows) arranca solo en la bandeja.
            let start_hidden = std::env::args().any(|a| a == "--hidden");
            for mut cfg in app.config().app.windows.clone() {
                if cfg.label == "main" && start_hidden {
                    cfg.visible = false;
                }
                tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?.build()?;
            }

            let menu = build_menu(app.handle(), &board, autostart_enabled(app.handle()))?;
            #[allow(deprecated)]
            TrayIconBuilder::with_id(TRAY_ID)
                .icon(icon)
                .tooltip("Toto")
                .menu(&menu)
                .menu_on_left_click(false)
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = ev
                    {
                        toggle_main(tray.app_handle());
                    }
                })
                .build(app)?;
            refresh_tray(app.handle());

            let gs = app.global_shortcut();
            for sc in [quick_sc, board_sc] {
                if let Err(e) = gs.register(sc) {
                    eprintln!("No se pudo registrar el atajo {sc:?}: {e}");
                }
            }

            // Bot de Telegram (si está configurado).
            bot::start(app.handle().clone());

            // Repeticiones, archivo automático y aviso diario.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                init_com();
                std::thread::sleep(Duration::from_secs(4));
                loop {
                    tick(&handle);
                    std::thread::sleep(Duration::from_secs(60));
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error al iniciar Toto");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn recur(unit: &str, every: u32) -> Recur {
        Recur { unit: unit.into(), every, series: "s1".into(), column: "c1".into() }
    }

    #[test]
    fn steps() {
        assert_eq!(step(d("2026-12-04"), &recur("weekday", 1)), d("2026-12-07")); // viernes → lunes
        assert_eq!(step(d("2026-12-07"), &recur("week", 2)), d("2026-12-21"));
        assert_eq!(step(d("2026-01-31"), &recur("month", 1)), d("2026-02-28"));
        assert_eq!(step(d("2026-12-31"), &recur("day", 1)), d("2027-01-01"));
    }

    #[test]
    fn next_is_always_in_the_future() {
        let r = recur("week", 1);
        // Vencía hace 3 semanas: la próxima es el lunes siguiente a hoy, no una del pasado.
        let t = Task { due: Some("2026-11-09".into()), recur: Some(r.clone()), ..Default::default() };
        let n = next_instance(&t, &r, d("2026-12-01"));
        assert_eq!(n.due.as_deref(), Some("2026-12-07"));
        // Terminada antes de vencer: se respeta el ritmo.
        let t = Task { due: Some("2026-12-07".into()), ..t };
        assert_eq!(next_instance(&t, &r, d("2026-12-01")).due.as_deref(), Some("2026-12-14"));
    }

    #[test]
    fn checklists_reset() {
        let src = "- [x] uno\n  - [X] dos\n> - [x] cita\ntexto [x] suelto";
        assert_eq!(reset_checklists(src), "- [ ] uno\n  - [ ] dos\n> - [ ] cita\ntexto [x] suelto");
    }

    #[test]
    fn quick_text() {
        let Quick { title, labels, priority: prio, due, .. } = parse_quick("Pagar luz #casa !alta @mañana");
        assert_eq!(title, "Pagar luz");
        assert_eq!(labels, vec!["casa"]);
        assert_eq!(prio, 3);
        assert_eq!(due, Some(fmt_date(today() + Days::days(1))));
    }

    fn board_with(task: Task) -> Board {
        let mut todo = column("Por hacer", "", false, false);
        todo.id = "c1".into();
        let mut done = column("Hecho", "", false, true);
        done.id = "c2".into();
        done.tasks.push(task);
        Board { version: 1, columns: vec![todo, done], ..Default::default() }
    }

    #[test]
    fn completing_a_recurring_task_schedules_one_copy() {
        let r = recur("week", 1);
        let t = Task { id: "t1".into(), due: Some("2026-12-01".into()), recur: Some(r), ..Default::default() };
        let mut b = board_with(t);
        assert!(process(&mut b, d("2026-12-01")));
        assert_eq!(b.scheduled.len(), 1);
        assert_eq!(b.scheduled[0].due.as_deref(), Some("2026-12-08"));
        // Procesar otra vez no duplica.
        assert!(!process(&mut b, d("2026-12-01")));
        assert_eq!(b.scheduled.len(), 1);
        // Sacarla de "Hecho" cancela la programada.
        let t = b.columns[1].tasks.pop().unwrap();
        b.columns[0].tasks.push(t);
        assert!(process(&mut b, d("2026-12-01")));
        assert!(b.scheduled.is_empty());
        assert!(b.columns[0].tasks[0].done_at.is_none());
    }

    #[test]
    fn scheduled_appears_on_its_day_in_its_column() {
        let r = recur("week", 1);
        let t = Task { id: "t1".into(), due: Some("2026-12-01".into()), recur: Some(r), ..Default::default() };
        let mut store = Store { board: board_with(t), injected: vec![] };
        process(&mut store.board, d("2026-12-01"));
        assert!(!release_scheduled(&mut store, d("2026-12-07")));
        assert!(release_scheduled(&mut store, d("2026-12-08")));
        assert_eq!(store.board.columns[0].tasks.len(), 1);
        assert_eq!(store.injected.len(), 1);
    }

    #[test]
    fn auto_archive_respects_days() {
        let t = Task { id: "t1".into(), done_at: Some(now_ms() - 8 * DAY_MS), ..Default::default() };
        let mut b = board_with(t);
        b.settings.archive_days = 0;
        assert!(!auto_archive(&mut b));
        b.settings.archive_days = 7;
        assert!(auto_archive(&mut b));
        assert_eq!(b.archive.len(), 1);
        assert_eq!(b.archive[0].column_title, "Hecho");
    }

    #[test]
    fn migration_picks_done_column() {
        let mut b = Board { columns: vec![column("Hacer", "", false, false), column("Terminado", "", false, false), column("Ideas", "", false, false)], ..Default::default() };
        migrate(&mut b);
        assert!(b.columns[1].done && !b.columns[2].done);
    }

    #[test]
    fn quick_time_syntax() {
        assert_eq!(quick_time("@18:00").as_deref(), Some("18:00"));
        assert_eq!(quick_time("@9:30").as_deref(), Some("09:30"));
        assert_eq!(quick_time("@18hs").as_deref(), Some("18:00"));
        assert_eq!(quick_time("@7h").as_deref(), Some("07:00"));
        assert_eq!(quick_time("@18"), None);
        assert_eq!(quick_time("@25:00"), None);
        assert_eq!(quick_time("@hoy"), None);
        let q = parse_quick("Llamar al contador @mañana @18:00");
        assert_eq!(q.title, "Llamar al contador");
        assert_eq!(q.time.as_deref(), Some("18:00"));
        assert_eq!(q.due, Some(fmt_date(today() + Days::days(1))));
        // Sin día: hoy o mañana, nunca vacío.
        assert!(parse_quick("Algo @23:59").due.is_some());
    }

    #[test]
    fn reminders_fire_once_when_their_time_comes() {
        let mut b = default_board();
        let at = |h, m| NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(h, m, 0).unwrap();
        b.columns[1].tasks.push(Task {
            id: "r1".into(),
            title: "Llamar".into(),
            due: Some("2026-12-10".into()),
            time: Some("18:00".into()),
            ..Default::default()
        });
        assert!(due_reminders(&mut b, at(17, 59)).is_empty());
        let r = due_reminders(&mut b, at(18, 0));
        assert_eq!(r.len(), 1);
        assert_eq!((r[0].time.as_str(), r[0].title.as_str()), ("18:00", "Llamar"));
        assert!(due_reminders(&mut b, at(18, 5)).is_empty());
        // Si cambia la hora, vuelve a avisar.
        b.columns[1].tasks.last_mut().unwrap().time = Some("19:00".into());
        assert_eq!(due_reminders(&mut b, at(19, 0)).len(), 1);
    }

    #[test]
    fn done_tasks_do_not_remind() {
        let mut b = default_board();
        b.columns[3].tasks.push(Task { id: "r2".into(), due: Some("2026-12-10".into()), time: Some("08:00".into()), ..Default::default() });
        let at = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(9, 0, 0).unwrap();
        assert!(due_reminders(&mut b, at).is_empty());
    }

    #[test]
    fn events_are_validated_and_remind_once() {
        let ev = |date: &str, time: &str, end: &str| Event {
            title: " Dentista ".into(),
            date: date.into(),
            time: Some(time.into()),
            end: Some(end.into()),
            ..Default::default()
        };
        let e = clean_event(ev("2026-12-10", "9:30", "10:15")).unwrap();
        assert_eq!((e.title.as_str(), e.time.as_deref(), e.end.as_deref()), ("Dentista", Some("09:30"), Some("10:15")));
        assert!(e.id.starts_with('e'));
        assert!(clean_event(ev("10/12", "09:00", "")).is_err());
        assert!(clean_event(ev("2026-12-10", "25:00", "")).is_err());
        // Todo el día: sin hora de fin.
        let all_day = clean_event(ev("2026-12-10", "", "11:00")).unwrap();
        assert_eq!((all_day.time.clone(), all_day.end.clone()), (None, None));

        let mut b = default_board();
        upsert_event(&mut b, e.clone());
        upsert_event(&mut b, all_day);
        let at = |h, m| NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(h, m, 0).unwrap();
        assert!(due_reminders(&mut b, at(9, 0)).is_empty());
        let r = due_reminders(&mut b, at(9, 30));
        assert_eq!(r.len(), 1);
        assert_eq!((r[0].title.as_str(), r[0].place.as_str()), ("Dentista", "Evento hasta las 10:15"));
        assert!(due_reminders(&mut b, at(9, 31)).is_empty());
        // Editar reemplaza en vez de duplicar.
        upsert_event(&mut b, Event { title: "Dentista (Pérez)".into(), ..e });
        assert_eq!(b.events.len(), 2);
        assert!(b.events.iter().any(|x| x.title == "Dentista (Pérez)"));
    }

    #[test]
    fn notes_from_the_palette_and_upserts() {
        assert_eq!(note_text("nota: comprar pilas"), Some("comprar pilas"));
        assert_eq!(note_text("  NOTA:ver peli"), Some("ver peli"));
        assert_eq!(note_text("notar algo"), None);
        assert_eq!(note_text("nota"), None);
        let mut b = default_board();
        assert!(upsert_note(&mut b, Note::default()).is_err());
        let a = upsert_note(&mut b, Note { body: "uno".into(), ..Default::default() }).unwrap();
        upsert_note(&mut b, Note { title: "Súper".into(), ..Default::default() }).unwrap();
        upsert_note(&mut b, Note { body: "uno editada".into(), ..a.clone() }).unwrap();
        assert_eq!(b.notes.len(), 2);
        assert_eq!((b.notes[0].id.as_str(), b.notes[0].body.as_str()), (a.id.as_str(), "uno editada"));
        assert_eq!(b.notes[0].created_at, a.created_at);
    }

    #[test]
    fn old_boards_move_into_a_personal_project() {
        let mut b = Board { version: 1, columns: vec![column("Hacer", "", false, false), column("Hecho", "", false, true)], ..Default::default() };
        migrate(&mut b);
        assert_eq!(b.version, BOARD_VERSION);
        assert_eq!(b.projects.len(), 1);
        assert_eq!(b.projects[0].name, "Personal");
        assert!(b.columns.iter().all(|c| c.project == b.projects[0].id));
        assert_eq!(first_column(&b), Some(0));
    }
}
