//! Bot de Telegram: hablarle a Toto desde el teléfono.
//!
//! Corre adentro de la app (sin servidor): un hilo le pregunta a Telegram por
//! mensajes nuevos (long polling). Si hay una clave de Claude, un agente con
//! herramientas lee y modifica el tablero; si no, cada mensaje se agrega como
//! tarea con la sintaxis rápida (#etiqueta !prioridad @mañana).
//!
//! Solo responde al chat vinculado con el código que muestra Configuración.

use super::*;
use base64::Engine as _;
use chrono::Timelike;
use serde_json::{json, Value};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::Read as _;

const MODEL: &str = "claude-opus-5-5";
const API_VERSION: &str = "2026-10-21";
/// Pasado este tiempo sin mensajes, la charla con Claude empieza de cero.
const CONVO_IDLE_MS: u64 = 30 * 60 * 1000;
/// Tope de mensajes de una charla; al llegar, se empieza de cero.
const CONVO_MAX_MESSAGES: usize = 60;
const MAX_TOOL_ROUNDS: usize = 12;
const MAX_PHOTO: u64 = 20 * 1024 * 1024;
/// Intentos fallidos de vinculación antes de cambiar el código.
const MAX_PAIR_TRIES: u32 = 5;

// ---------- Configuración guardada ----------

#[derive(Serialize, Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
struct BotConfig {
    telegram_token: String,
    anthropic_key: String,
    /// Chat vinculado: el único al que el bot le contesta.
    chat_id: Option<i64>,
    chat_name: String,
    /// Hora del resumen de la mañana (None = apagado).
    digest_hour: Option<u8>,
    last_digest: String,
    /// Próximo update de Telegram a pedir. Se guarda para no procesar dos
    /// veces un mensaje si la app se cierra justo después de contestarlo.
    update_offset: i64,
}

impl Default for BotConfig {
    fn default() -> Self {
        BotConfig {
            telegram_token: String::new(),
            anthropic_key: String::new(),
            chat_id: None,
            chat_name: String::new(),
            digest_hour: Some(8),
            last_digest: String::new(),
            update_offset: 0,
        }
    }
}

#[derive(Default)]
struct Convo {
    messages: Vec<Value>,
    last: u64,
    /// Última foto recibida, por si Claude la adjunta a una tarea.
    photo: Option<Vec<u8>>,
}

pub struct Bot {
    cfg: Mutex<BotConfig>,
    path: PathBuf,
    /// @usuario del bot, o el error al validar el token.
    me: Mutex<Result<String, String>>,
    pair: Mutex<(String, u32)>,
    convo: Mutex<Convo>,
}

fn random_code() -> String {
    let mut h = RandomState::new().build_hasher();
    h.write_u64(now_ms());
    format!("{:06}", h.finish() % 1_000_000)
}

impl Bot {
    pub fn load(data_dir: &Path) -> Bot {
        let path = data_dir.join("bot.json");
        let cfg = fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Bot {
            cfg: Mutex::new(cfg),
            path,
            me: Mutex::new(Err(String::new())),
            pair: Mutex::new((random_code(), 0)),
            convo: Mutex::new(Convo::default()),
        }
    }

    fn cfg(&self) -> BotConfig {
        self.cfg.lock().unwrap().clone()
    }

    fn update(&self, f: impl FnOnce(&mut BotConfig)) {
        let mut cfg = self.cfg.lock().unwrap();
        f(&mut cfg);
        if let Ok(text) = serde_json::to_string_pretty(&*cfg) {
            let tmp = self.path.with_extension("json.tmp");
            if fs::write(&tmp, text).is_ok() {
                let _ = fs::rename(&tmp, &self.path);
            }
        }
    }
}

// ---------- HTTP ----------

/// Llama a la API de Telegram. Los errores nunca incluyen el token.
fn tg(token: &str, method: &str, body: &Value, timeout: u64) -> Result<Value, String> {
    let url = format!("https://api.telegram.org/bot{token}/{method}");
    let resp = ureq::post(&url).timeout(std::time::Duration::from_secs(timeout)).send_json(body);
    let v: Value = match resp {
        Ok(r) => r.into_json().map_err(|e| e.to_string())?,
        Err(ureq::Error::Status(_, r)) => r.into_json().map_err(|e| e.to_string())?,
        Err(e) => return Err(e.to_string().replace(token, "***")),
    };
    if v["ok"].as_bool() == Some(true) {
        Ok(v["result"].clone())
    } else {
        Err(v["description"].as_str().unwrap_or("Error de Telegram").to_string())
    }
}

fn tg_download(token: &str, file_id: &str) -> Result<Vec<u8>, String> {
    let file = tg(token, "getFile", &json!({ "file_id": file_id }), 20)?;
    let path = file["file_path"].as_str().ok_or("Telegram no devolvió el archivo")?;
    let url = format!("https://api.telegram.org/file/bot{token}/{path}");
    let resp = ureq::get(&url)
        .timeout(std::time::Duration::from_secs(60))
        .call()
        .map_err(|e| e.to_string().replace(token, "***"))?;
    let mut bytes = vec![];
    resp.into_reader().take(MAX_PHOTO).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
}

/// Manda texto al chat, en partes si supera el límite de Telegram.
fn send(token: &str, chat: i64, text: &str) {
    let chars: Vec<char> = text.chars().collect();
    for part in chars.chunks(4000) {
        let part: String = part.iter().collect();
        if let Err(e) = tg(token, "sendMessage", &json!({ "chat_id": chat, "text": part }), 20) {
            eprintln!("Telegram: no se pudo mandar el mensaje: {e}");
        }
    }
}

fn claude(key: &str, body: &Value) -> Result<Value, String> {
    let resp = ureq::post("https://api.anthropic.com/v1/messages")
        .timeout(std::time::Duration::from_secs(180))
        .set("x-api-key", key)
        .set("anthropic-version", API_VERSION)
        .set("anthropic-beta", "server-side-fallback-2026-07-01")
        .send_json(body);
    match resp {
        Ok(r) => r.into_json().map_err(|e| e.to_string()),
        Err(ureq::Error::Status(code, r)) => {
            let v: Value = r.into_json().unwrap_or_default();
            let msg = v["error"]["message"].as_str().unwrap_or("error desconocido");
            Err(format!("Claude respondió {code}: {msg}"))
        }
        Err(e) => Err(format!("No se pudo hablar con Claude: {e}")),
    }
}

/// Valida una clave de Claude sin gastar tokens.
fn check_key(key: &str) -> Result<(), String> {
    match ureq::get("https://api.anthropic.com/v1/models?limit=1")
        .timeout(std::time::Duration::from_secs(20))
        .set("x-api-key", key)
        .set("anthropic-version", API_VERSION)
        .call()
    {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(401, _)) => Err("La clave no es válida".into()),
        Err(ureq::Error::Status(code, _)) => Err(format!("Claude respondió {code}")),
        Err(e) => Err(format!("No se pudo verificar la clave: {e}")),
    }
}

// ---------- Escucha de mensajes ----------

pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let bot = app.state::<Bot>();
        let mut checked_token = String::new();
        loop {
            let cfg = bot.cfg();
            let token = cfg.telegram_token;
            if token.is_empty() {
                std::thread::sleep(Duration::from_secs(3));
                continue;
            }
            if checked_token != token {
                *bot.me.lock().unwrap() = tg(&token, "getMe", &json!({}), 20)
                    .map(|me| me["username"].as_str().unwrap_or_default().to_string());
                checked_token = token.clone();
                let _ = app.emit("bot-updated", ());
            }
            let body = json!({ "offset": cfg.update_offset, "timeout": 25, "allowed_updates": ["message"] });
            match tg(&token, "getUpdates", &body, 40) {
                Ok(updates) => {
                    for u in updates.as_array().into_iter().flatten() {
                        let next = u["update_id"].as_i64().unwrap_or(0) + 1;
                        bot.update(|c| c.update_offset = next);
                        if u["message"].is_object() {
                            handle(&app, &token, &u["message"]);
                        }
                    }
                }
                Err(e) => {
                    eprintln!("Telegram: {e}");
                    std::thread::sleep(Duration::from_secs(10));
                }
            }
        }
    });
}

const HELP: &str = "Escribime como le hablarías a alguien:\n\
• \"Pagar la luz el viernes, es urgente\"\n\
• \"¿Qué tengo para hoy?\"\n\
• \"Pasá lo del informe a hecho\"\n\
• Una foto con un texto, y la guardo en una tarea\n\n\
Comandos:\n\
/hoy  lo vencido y lo de hoy\n\
/nueva texto  crea una tarea sin pasar por Claude\n\
/reset  empiezo la charla de cero";

fn handle(app: &AppHandle, token: &str, msg: &Value) {
    let bot = app.state::<Bot>();
    let Some(chat) = msg["chat"]["id"].as_i64() else { return };
    let text = msg["text"].as_str().or(msg["caption"].as_str()).unwrap_or("").trim().to_string();
    let cfg = bot.cfg();

    match cfg.chat_id {
        None => return try_pair(app, token, chat, msg, &text),
        Some(owner) if owner != chat => {
            send(token, chat, "Este bot es privado.");
            return;
        }
        Some(_) => {}
    }

    let cmd = text.split_whitespace().next().unwrap_or("").split('@').next().unwrap_or("").to_lowercase();
    let arg = text.split_once(char::is_whitespace).map(|(_, a)| a.trim()).unwrap_or("");
    match cmd.as_str() {
        "/start" | "/ayuda" | "/help" => return send(token, chat, HELP),
        "/hoy" => return send(token, chat, &today_text(app, false)),
        "/reset" => {
            *bot.convo.lock().unwrap() = Convo::default();
            return send(token, chat, "Listo, empiezo de cero.");
        }
        "/nueva" => return send(token, chat, &quick_task(app, arg, None)),
        _ => {}
    }

    if ["voice", "audio", "video_note", "video"].iter().any(|k| msg[k].is_object()) {
        return send(token, chat, "Todavía no entiendo audios ni videos. ¿Me lo escribís?");
    }
    if msg["document"].is_object() || msg["sticker"].is_object() {
        return send(token, chat, "Por ahora entiendo texto y fotos.");
    }

    let photo = match msg["photo"].as_array().and_then(|p| p.last()) {
        Some(p) => match tg_download(token, p["file_id"].as_str().unwrap_or_default()) {
            Ok(bytes) => Some(bytes),
            Err(e) => return send(token, chat, &format!("No pude bajar la foto: {e}")),
        },
        None => None,
    };
    if text.is_empty() && photo.is_none() {
        return;
    }

    if cfg.anthropic_key.is_empty() {
        let title = if text.is_empty() { "Foto" } else { &text };
        return send(token, chat, &quick_task(app, title, photo));
    }

    let _ = tg(token, "sendChatAction", &json!({ "chat_id": chat, "action": "typing" }), 10);
    let reply = match agent_turn(app, &cfg, &text, photo) {
        Ok(r) => r,
        Err(e) => {
            *bot.convo.lock().unwrap() = Convo::default();
            format!("Uy, algo falló: {e}\n\nSi era una tarea, la podés crear igual con /nueva {text}")
        }
    };
    send(token, chat, &reply);
}

fn try_pair(app: &AppHandle, token: &str, chat: i64, msg: &Value, text: &str) {
    let bot = app.state::<Bot>();
    let code = text.trim_start_matches("/start").trim();
    let mut pair = bot.pair.lock().unwrap();
    if !code.is_empty() && code == pair.0 {
        let name = msg["chat"]["first_name"].as_str().or(msg["chat"]["username"].as_str()).unwrap_or("vos");
        bot.update(|c| {
            c.chat_id = Some(chat);
            c.chat_name = name.to_string();
        });
        *pair = (random_code(), 0);
        drop(pair);
        let _ = app.emit("bot-updated", ());
        send(token, chat, &format!("¡Listo, {name}! Ya estamos vinculados. 🎉\n\n{HELP}"));
        return;
    }
    if !code.is_empty() {
        pair.1 += 1;
        if pair.1 >= MAX_PAIR_TRIES {
            *pair = (random_code(), 0);
            drop(pair);
            let _ = app.emit("bot-updated", ());
        }
    }
    send(token, chat, "Hola 👋 Este bot es de Toto. Para vincularlo, mandame el código que aparece en Toto → Configuración → Telegram.");
}

/// Crea una tarea con la sintaxis rápida, sin Claude.
fn quick_task(app: &AppHandle, text: &str, photo: Option<Vec<u8>>) -> String {
    let Quick { title, labels, priority, due, time } = parse_quick(text);
    if title.is_empty() {
        return "Escribime el título de la tarea. Ej: /nueva Pagar la luz @mañana !alta".into();
    }
    let files = app.state::<AppState>().files.clone();
    let result = mutate(app, |store| {
        let mut task = Task { id: new_id("t"), title, priority, labels, due, time, created_at: now_ms(), ..Default::default() };
        if let Some(bytes) = &photo {
            task.attachments.push(save_attachment(&files, &task.id, "foto.jpg", bytes, "image/jpeg")?);
        }
        let ci = target_column(&store.board, "");
        let col_title = store.board.columns.get(ci).map(|c| c.title.clone()).unwrap_or_default();
        let title = task.title.clone();
        let when = match (&task.due, &task.time) {
            (Some(d), Some(t)) => format!(" Te aviso el {} a las {t}.", short_date(d)),
            _ => String::new(),
        };
        add_task(store, task, ci);
        Ok(format!("✅ Agregué «{title}» a {col_title}.{when}"))
    });
    result.unwrap_or_else(|e| format!("No pude crear la tarea: {e}"))
}

// ---------- Resumen ----------

fn weekday_es(d: NaiveDate) -> &'static str {
    ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"][d.weekday().num_days_from_monday() as usize]
}

fn today_text(app: &AppHandle, morning: bool) -> String {
    let state = app.state::<AppState>();
    let store = state.store.lock().unwrap();
    let board = &store.board;
    let today = today();
    let (late, now) = due_lists(board, today);
    let doing: Vec<&Task> = board.columns.iter().filter(|c| c.focus && !c.done).flat_map(|c| &c.tasks).collect();
    let mut out = if morning {
        format!("☀️ Buen día. Hoy es {} {}.", weekday_es(today), today.format("%d/%m"))
    } else {
        format!("📋 {} {}", weekday_es(today), today.format("%d/%m"))
    };
    let many = board.projects.len() > 1;
    let project_of = |t: &Task| -> String {
        let col = board.columns.iter().find(|c| c.tasks.iter().any(|x| x.id == t.id));
        let p = col.and_then(|c| board.projects.iter().find(|p| p.id == c.project));
        match p {
            Some(p) if many => format!(" · {}", p.name),
            _ => String::new(),
        }
    };
    let mut now = now;
    now.sort_by(|a, b| a.time.as_deref().unwrap_or("99").cmp(b.time.as_deref().unwrap_or("99")));
    let list = |title: &str, tasks: &[&Task], out: &mut String| {
        if tasks.is_empty() {
            return;
        }
        out.push_str(&format!("\n\n{title}"));
        for t in tasks.iter().take(10) {
            let time = t.time.as_deref().map(|h| format!("{h} ")).unwrap_or_default();
            out.push_str(&format!("\n• {time}{}{}", t.title, project_of(t)));
        }
        if tasks.len() > 10 {
            out.push_str(&format!("\n… y {} más", tasks.len() - 10));
        }
    };
    let today_s = fmt_date(today);
    let events: Vec<&Event> = board.events.iter().filter(|e| e.date == today_s).collect();
    if !events.is_empty() {
        out.push_str("\n\n🗓️ Agenda");
        for e in &events {
            let when = match (&e.time, &e.end) {
                (Some(t), Some(end)) => format!("{t}–{end} "),
                (Some(t), None) => format!("{t} "),
                _ => String::new(),
            };
            out.push_str(&format!("\n• {when}{}", e.title));
        }
    }
    list("⚠️ Vencidas", &late, &mut out);
    list("📅 Para hoy", &now, &mut out);
    list("🔨 En curso", &doing, &mut out);
    if late.is_empty() && now.is_empty() && events.is_empty() {
        out.push_str("\n\nNo tenés nada vencido ni para hoy.");
    }
    out
}

/// Se llama desde el tick de cada minuto: manda el resumen a la hora elegida.
pub fn maybe_digest(app: &AppHandle) {
    let bot = app.state::<Bot>();
    let cfg = bot.cfg();
    let (Some(chat), Some(hour)) = (cfg.chat_id, cfg.digest_hour) else { return };
    let today_s = fmt_date(today());
    if cfg.telegram_token.is_empty() || cfg.last_digest == today_s || Local::now().hour() < hour as u32 {
        return;
    }
    let text = today_text(app, true);
    if tg(&cfg.telegram_token, "sendMessage", &json!({ "chat_id": chat, "text": text }), 20).is_ok() {
        bot.update(|c| c.last_digest = today_s);
    }
}

fn short_date(d: &str) -> String {
    match NaiveDate::parse_from_str(d, "%Y-%m-%d") {
        Ok(x) if x == today() => "hoy".into(),
        Ok(x) if x == today() + Days::days(1) => "mañana".into(),
        Ok(x) => format!("{} {}", weekday_es(x), x.format("%d/%m")),
        Err(_) => d.into(),
    }
}

/// Manda a Telegram los recordatorios que llegaron a su hora.
pub fn remind(app: &AppHandle, items: &[Reminder]) {
    if items.is_empty() {
        return;
    }
    let cfg = app.state::<Bot>().cfg();
    let Some(chat) = cfg.chat_id else { return };
    if cfg.telegram_token.is_empty() {
        return;
    }
    let text = items
        .iter()
        .map(|r| format!("⏰ {} · {}
{}", r.time, r.title, r.place))
        .collect::<Vec<_>>()
        .join("\n\n");
    send(&cfg.telegram_token, chat, &text);
}

// ---------- Agente ----------

fn system_prompt(name: &str) -> String {
    format!(
        "Te llamás Toto. Sos el asistente personal de {name} y vivís en Toto, su app de escritorio para organizarse: tareas en tableros \
kanban por proyecto y un calendario. Te escribe por Telegram, casi siempre desde el teléfono, para anotar cosas al \
pasar, preguntar qué tiene pendiente o qué tiene en la agenda, y ordenar sus tareas.

Cómo trabajar:
- Si el pedido es claro, hacelo directamente con las herramientas, sin pedir confirmación. Después contá en una línea qué hiciste.
- Si no está claro de qué tarea habla, o hay varias que coinciden, preguntá antes de cambiar algo.
- Para editar, mover o archivar necesitás el id: buscalo con ver_tablero. Nunca inventes ids.
- Terminar una tarea es moverla a la columna de terminadas. Archivá solo si te lo piden.
- Al crear, escribí un título corto y accionable. Poné etiquetas, prioridad o fecha solo si las menciona o son obvias. Si no dice columna, va a la primera.
- Cada mensaje trae la fecha y hora en que lo mandó. Calculá las fechas relativas (\"mañana\", \"el viernes\", \"en dos semanas\") desde ahí y pasalas como AAAA-MM-DD. \"El viernes\" es el próximo viernes.
- Si pide que le avises o le recuerdes algo a una hora, poné vence y hora: a esa hora le llega un aviso por acá y en la compu. Sin hora, la tarea vence en el día y no hay aviso puntual.
- Las tareas están organizadas en proyectos, cada uno con sus columnas. Si no dice proyecto, va al primero. Cuando una columna se llama igual en varios proyectos, indicá cuál con \"proyecto\" o con \"Proyecto/Columna\".
- Tarea o evento: una tarea es algo para hacer (\"comprar\", \"llamar\", \"mandar\"). Un evento es algo que pasa en un día y hora: un turno, una reunión, un cumpleaños, un vuelo. Los eventos van con crear_evento y no a una columna. Para \"qué tengo hoy / el jueves / esta semana\", usá ver_agenda.
- Notas: ideas sueltas, links y listas (súper, pelis, regalos) van como notas, no como tareas. \"Agregá leche a la lista del súper\" es sumar una línea a esa nota con editar_nota y agregar; si la lista no existe, creala. Si una nota pasa a ser algo para hacer, creá la tarea.
- Si te manda una foto, mirala. Si tiene que ver con una tarea, adjuntala con adjuntar_foto.

Cómo responder:
- En español rioplatense, breve y directo, como un mensaje de chat.
- Texto plano: Telegram muestra los asteriscos y numerales tal cual, así que nada de Markdown. Para listas usá \"•\".
- Cuando listes tareas, mostrá solo el título y lo importante (fecha, hora, prioridad, proyecto si hay varios). Nunca muestres los ids."
    )
}

fn tools() -> Value {
    let recur = json!({
        "type": "string",
        "enum": ["no", "diaria", "habiles", "semanal", "quincenal", "mensual"],
        "description": "Cada cuánto se repite. Al terminarla, la próxima aparece sola el día que vence."
    });
    let hour = json!({
        "type": "string",
        "description": "HH:MM, o vacío para quitarla. A esa hora del día de vencimiento le llega un aviso a Telegram y a la compu. Si no hay fecha, se usa hoy."
    });
    json!([
        {
            "name": "ver_tablero",
            "description": "Muestra las columnas del tablero con sus tareas (id, título, vencimiento, prioridad, etiquetas, progreso de checklist, repetición) y las repeticiones programadas. Usala para responder qué hay pendiente y para encontrar el id de una tarea.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "proyecto": { "type": "string", "description": "Nombre o id de un proyecto, para ver solo ese. Por defecto, todos." },
                    "incluir_terminadas": { "type": "boolean", "description": "Listar también las tareas de las columnas de terminadas. Por defecto solo se cuentan." }
                }
            }
        },
        {
            "name": "ver_tarea",
            "description": "Muestra una tarea completa, con su descripción y adjuntos.",
            "input_schema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"]
            }
        },
        {
            "name": "crear_tarea",
            "description": "Crea una tarea.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "titulo": { "type": "string" },
                    "proyecto": { "type": "string", "description": "Nombre o id del proyecto. Si no se indica, el primero." },
                    "columna": { "type": "string", "description": "Nombre o id de la columna dentro del proyecto. Si no se indica, la primera." },
                    "descripcion": { "type": "string", "description": "Markdown. Para checklists usá líneas \"- [ ] ítem\"." },
                    "prioridad": { "type": "integer", "enum": [0, 1, 2, 3, 4], "description": "0 sin prioridad, 1 baja, 2 media, 3 alta, 4 urgente." },
                    "etiquetas": { "type": "array", "items": { "type": "string" } },
                    "vence": { "type": "string", "description": "AAAA-MM-DD" },
                    "hora": hour,
                    "repetir": recur,
                    "adjuntar_foto": { "type": "boolean", "description": "Adjuntar la última foto que mandó el usuario." }
                },
                "required": ["titulo"]
            }
        },
        {
            "name": "editar_tarea",
            "description": "Cambia campos de una tarea. Solo se modifica lo que mandes.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "titulo": { "type": "string" },
                    "descripcion": { "type": "string", "description": "Reemplaza la descripción entera. Leela antes con ver_tarea si querés conservar algo." },
                    "prioridad": { "type": "integer", "enum": [0, 1, 2, 3, 4] },
                    "etiquetas": { "type": "array", "items": { "type": "string" }, "description": "Reemplaza todas las etiquetas." },
                    "vence": { "type": "string", "description": "AAAA-MM-DD, o vacío para quitar la fecha (y la hora)." },
                    "hora": hour,
                    "repetir": recur,
                    "adjuntar_foto": { "type": "boolean", "description": "Adjuntar la última foto que mandó el usuario." }
                },
                "required": ["id"]
            }
        },
        {
            "name": "mover_tarea",
            "description": "Mueve una tarea a otra columna. Para terminarla, movela a la columna de terminadas.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "columna": { "type": "string", "description": "Nombre o id de la columna. Se busca en el proyecto de la tarea; para pasarla a otro, usá \"Proyecto/Columna\"." }
                },
                "required": ["id", "columna"]
            }
        },
        {
            "name": "marcar_item",
            "description": "Tilda o destilda un ítem de la checklist de una tarea.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "item": { "type": "string", "description": "Texto del ítem, o parte de él." },
                    "hecho": { "type": "boolean" }
                },
                "required": ["id", "item", "hecho"]
            }
        },
        {
            "name": "ver_agenda",
            "description": "Muestra el calendario día por día: los eventos (con id) y las tareas pendientes que vencen en ese rango. Usala para \"qué tengo el jueves\", \"mi semana\" o para encontrar el id de un evento.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "desde": { "type": "string", "description": "AAAA-MM-DD. Por defecto, hoy." },
                    "hasta": { "type": "string", "description": "AAAA-MM-DD, inclusive. Por defecto, 7 días después de desde." }
                }
            }
        },
        {
            "name": "crear_evento",
            "description": "Agrega un evento al calendario: algo que pasa en un día (turno, reunión, cumpleaños, viaje) y no es una tarea para hacer. Si tiene hora, le llega un aviso a esa hora.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "titulo": { "type": "string" },
                    "fecha": { "type": "string", "description": "AAAA-MM-DD" },
                    "hora": { "type": "string", "description": "HH:MM de inicio. Sin hora, es de todo el día." },
                    "hasta": { "type": "string", "description": "HH:MM de fin, opcional." },
                    "proyecto": { "type": "string", "description": "Nombre o id de un proyecto, opcional (le da el color)." },
                    "notas": { "type": "string" }
                },
                "required": ["titulo", "fecha"]
            }
        },
        {
            "name": "editar_evento",
            "description": "Cambia campos de un evento. Solo se modifica lo que mandes; mandá vacío para quitar hora, hasta, proyecto o notas.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "titulo": { "type": "string" },
                    "fecha": { "type": "string", "description": "AAAA-MM-DD" },
                    "hora": { "type": "string" },
                    "hasta": { "type": "string" },
                    "proyecto": { "type": "string" },
                    "notas": { "type": "string" }
                },
                "required": ["id"]
            }
        },
        {
            "name": "borrar_evento",
            "description": "Borra un evento del calendario.",
            "input_schema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"]
            }
        },
        {
            "name": "ver_notas",
            "description": "Lista las notas (id, título y el comienzo del texto), o el texto completo de una si mandás id. Usala para responder qué tiene anotado y para encontrar el id de una nota.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "buscar": { "type": "string", "description": "Palabras a buscar en el título o el texto. Por defecto, todas." },
                    "id": { "type": "string", "description": "Para leer una nota entera." }
                }
            }
        },
        {
            "name": "crear_nota",
            "description": "Guarda una nota: una idea, un link, una lista (súper, pelis, regalos) o cualquier cosa para acordarse que no es una tarea con fecha.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "titulo": { "type": "string", "description": "Corto. Opcional para notas de una línea." },
                    "texto": { "type": "string", "description": "Markdown. Para listas tildables usá líneas \"- [ ] ítem\"." },
                    "fijar": { "type": "boolean", "description": "Dejarla arriba de todo." }
                }
            }
        },
        {
            "name": "editar_nota",
            "description": "Cambia una nota. Para sumar algo a una lista existente usá agregar, que no toca lo que ya está.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "titulo": { "type": "string" },
                    "texto": { "type": "string", "description": "Reemplaza el texto entero. Leelo antes con ver_notas si querés conservar algo." },
                    "agregar": { "type": "string", "description": "Líneas que se suman al final del texto." },
                    "fijar": { "type": "boolean" }
                },
                "required": ["id"]
            }
        },
        {
            "name": "borrar_nota",
            "description": "Borra una nota.",
            "input_schema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"]
            }
        },
        {
            "name": "archivar_tarea",
            "description": "Saca la tarea del tablero y la guarda en el archivo (se puede restaurar desde la app).",
            "input_schema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"]
            }
        }
    ])
}

fn stamp() -> String {
    let now = Local::now();
    format!("[{} {}, {}]", weekday_es(now.date_naive()), now.format("%d/%m/%Y"), now.format("%H:%M"))
}

fn agent_turn(app: &AppHandle, cfg: &BotConfig, text: &str, photo: Option<Vec<u8>>) -> Result<String, String> {
    let bot = app.state::<Bot>();
    let mut convo = bot.convo.lock().unwrap();
    // Empezar de cero en vez de recortar: el historial con Claude solo se agrega, nunca se edita.
    if now_ms().saturating_sub(convo.last) > CONVO_IDLE_MS || convo.messages.len() > CONVO_MAX_MESSAGES {
        *convo = Convo::default();
    }
    convo.last = now_ms();

    let mut content = vec![];
    if let Some(bytes) = &photo {
        content.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/jpeg",
                "data": base64::engine::general_purpose::STANDARD.encode(bytes)
            }
        }));
        convo.photo = photo;
    }
    let body_text = if text.is_empty() { "(foto sin texto)" } else { text };
    content.push(json!({ "type": "text", "text": format!("{} {body_text}", stamp()) }));
    convo.messages.push(json!({ "role": "user", "content": content }));

    let system = system_prompt(if cfg.chat_name.is_empty() { "el usuario" } else { &cfg.chat_name });
    let tools = tools();
    for _ in 0..MAX_TOOL_ROUNDS {
        let body = json!({
            "model": MODEL,
            "max_tokens": 16000,
            "system": system,
            "tools": tools,
            "messages": convo.messages,
            "output_config": { "effort": "medium" },
            "fallbacks": "default",
            "cache_control": { "type": "ephemeral" }
        });
        let resp = claude(&cfg.anthropic_key, &body)?;
        let blocks = resp["content"].as_array().cloned().unwrap_or_default();
        // Se devuelve tal cual, con los bloques de razonamiento incluidos.
        convo.messages.push(json!({ "role": "assistant", "content": blocks }));
        let said = || {
            blocks
                .iter()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string()
        };
        match resp["stop_reason"].as_str().unwrap_or("") {
            "tool_use" => {
                let results: Vec<Value> = blocks
                    .iter()
                    .filter(|b| b["type"] == "tool_use")
                    .map(|b| {
                        let name = b["name"].as_str().unwrap_or("");
                        let out = run_tool(app, name, &b["input"], convo.photo.as_deref());
                        let (text, is_error) = match out {
                            Ok(t) => (t, false),
                            Err(e) => (e, true),
                        };
                        json!({ "type": "tool_result", "tool_use_id": b["id"], "content": text, "is_error": is_error })
                    })
                    .collect();
                convo.messages.push(json!({ "role": "user", "content": results }));
            }
            "pause_turn" => continue,
            "refusal" => return Ok("Con eso no te puedo ayudar.".into()),
            _ => {
                let text = said();
                return Ok(if text.is_empty() { "Listo.".into() } else { text });
            }
        }
    }
    Ok("Me trabé haciendo muchos pasos seguidos. ¿Me lo pedís de nuevo, más concreto?".into())
}

// ---------- Herramientas ----------

fn s<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input[key].as_str()
}

fn find_project(board: &Board, query: &str) -> Result<usize, String> {
    let q = query.trim().to_lowercase();
    board
        .projects
        .iter()
        .position(|p| p.id == query.trim())
        .or_else(|| board.projects.iter().position(|p| p.name.to_lowercase() == q))
        .or_else(|| board.projects.iter().position(|p| !q.is_empty() && p.name.to_lowercase().contains(&q)))
        .ok_or_else(|| {
            let names: Vec<&str> = board.projects.iter().map(|p| p.name.as_str()).collect();
            format!("No hay un proyecto «{query}». Proyectos: {}", names.join(", "))
        })
}

fn column_label(board: &Board, c: &Column) -> String {
    match board.projects.iter().find(|p| p.id == c.project) {
        Some(p) if board.projects.len() > 1 => format!("{}/{}", p.name, c.title),
        _ => c.title.clone(),
    }
}

/// Busca una columna por id, por "Proyecto/Columna" o por nombre dentro de `project`
/// (o en todos, si no se indica y no hay ambigüedad).
fn find_column(board: &Board, query: &str, project: Option<&str>) -> Result<usize, String> {
    let query = query.trim();
    if let Some(i) = board.columns.iter().position(|c| c.id == query) {
        return Ok(i);
    }
    if let Some((p, c)) = query.split_once('/') {
        let pi = find_project(board, p)?;
        return find_column(board, c, Some(&board.projects[pi].id.clone()));
    }
    let q = query.to_lowercase();
    let scope: Vec<usize> =
        (0..board.columns.len()).filter(|&i| project.map_or(true, |p| board.columns[i].project == p)).collect();
    let exact: Vec<usize> = scope.iter().copied().filter(|&i| board.columns[i].title.to_lowercase() == q).collect();
    let hits = if exact.is_empty() {
        scope.iter().copied().filter(|&i| !q.is_empty() && board.columns[i].title.to_lowercase().contains(&q)).collect()
    } else {
        exact
    };
    match hits.as_slice() {
        [i] => Ok(*i),
        [] => {
            let names: Vec<String> = scope.iter().map(|&i| column_label(board, &board.columns[i])).collect();
            Err(format!("No hay una columna «{query}». Columnas: {}", names.join(", ")))
        }
        many => {
            let names: Vec<String> = many.iter().map(|&i| column_label(board, &board.columns[i])).collect();
            Err(format!("«{query}» existe en varios proyectos: {}. Indicá cuál.", names.join(", ")))
        }
    }
}

/// Primera columna que no es de terminadas del proyecto.
fn project_start(board: &Board, project: &str) -> Option<usize> {
    board
        .columns
        .iter()
        .position(|c| c.project == project && !c.done)
        .or_else(|| board.columns.iter().position(|c| c.project == project))
}

fn find_task(board: &Board, id: &str) -> Result<(usize, usize), String> {
    board
        .columns
        .iter()
        .enumerate()
        .find_map(|(ci, c)| c.tasks.iter().position(|t| t.id == id).map(|ti| (ci, ti)))
        .ok_or_else(|| format!("No existe una tarea con id {id}. Buscala con ver_tablero."))
}

fn parse_recur(v: &str, series: &str, column: &str) -> Option<Recur> {
    let (unit, every) = match v {
        "diaria" => ("day", 1),
        "habiles" => ("weekday", 1),
        "semanal" => ("week", 1),
        "quincenal" => ("week", 2),
        "mensual" => ("month", 1),
        _ => return None,
    };
    Some(Recur { unit: unit.into(), every, series: series.into(), column: column.into() })
}

fn recur_es(r: &Recur) -> &'static str {
    match (r.unit.as_str(), r.every) {
        ("day", 1) => "diaria",
        ("weekday", _) => "días hábiles",
        ("week", 1) => "semanal",
        ("week", 2) => "quincenal",
        ("month", _) => "mensual",
        _ => "se repite",
    }
}

fn checklist(desc: &str) -> (usize, usize) {
    let mut done = 0;
    let mut total = 0;
    for l in desc.lines() {
        let l = l.trim_start().trim_start_matches(['-', '*', '+']).trim_start();
        if l.starts_with("[ ]") {
            total += 1;
        } else if l.starts_with("[x]") || l.starts_with("[X]") {
            total += 1;
            done += 1;
        }
    }
    (done, total)
}

const PRIO: [&str; 5] = ["", "baja", "media", "alta", "urgente"];

fn task_line(t: &Task) -> String {
    let mut parts = vec![format!("[{}] {}", t.id, t.title)];
    if let Some(d) = &t.due {
        match &t.time {
            Some(h) => parts.push(format!("vence {d} {h} (con aviso)")),
            None => parts.push(format!("vence {d}")),
        }
    }
    if t.priority > 0 {
        parts.push(format!("prioridad {}", PRIO[t.priority.min(4) as usize]));
    }
    if !t.labels.is_empty() {
        parts.push(t.labels.iter().map(|l| format!("#{l}")).collect::<Vec<_>>().join(" "));
    }
    let (done, total) = checklist(&t.description);
    if total > 0 {
        parts.push(format!("checklist {done}/{total}"));
    }
    if let Some(r) = &t.recur {
        parts.push(format!("se repite: {}", recur_es(r)));
    }
    if !t.attachments.is_empty() {
        parts.push(format!("{} adjuntos", t.attachments.len()));
    }
    parts.join(" · ")
}

fn view_board(board: &Board, all: bool, only: Option<&str>) -> String {
    let mut out = String::new();
    for p in board.projects.iter().filter(|p| only.map_or(true, |o| o == p.id)) {
        out.push_str(&format!("# Proyecto {} [{}]\n", p.name, p.id));
        view_columns(board, &p.id, all, &mut out);
    }
    if only.is_none() && !board.scheduled.is_empty() {
        out.push_str("# Repeticiones programadas (aparecen solas el día que vencen)\n");
        for t in &board.scheduled {
            out.push_str(&format!("- {}\n", task_line(t)));
        }
    }
    out
}

fn view_columns(board: &Board, project: &str, all: bool, out: &mut String) {
    for c in board.columns.iter().filter(|c| c.project == project) {
        let mut tags = vec![];
        if c.done {
            tags.push("terminadas");
        }
        if c.focus {
            tags.push("en foco");
        }
        let tags = if tags.is_empty() { String::new() } else { format!(" ({})", tags.join(", ")) };
        out.push_str(&format!("## {}{tags} [{}] · {} tareas\n", c.title, c.id, c.tasks.len()));
        if c.done && !all {
            continue;
        }
        for t in c.tasks.iter().take(80) {
            out.push_str(&format!("- {}\n", task_line(t)));
        }
        if c.tasks.len() > 80 {
            out.push_str(&format!("- … y {} más\n", c.tasks.len() - 80));
        }
    }
}

fn add_task(store: &mut Store, task: Task, ci: usize) {
    if store.board.columns.is_empty() {
        ensure_projects(&mut store.board);
        let mut c = column("Por hacer", "#5e6ad2", false, false);
        c.project = store.board.projects[0].id.clone();
        store.board.columns.push(c);
    }
    let ci = ci.min(store.board.columns.len() - 1);
    let col = &mut store.board.columns[ci];
    store.injected.push(Injection { rev: store.board.rev + 1, column: col.id.clone(), task: task.clone() });
    col.tasks.push(task);
}

fn run_tool(app: &AppHandle, name: &str, input: &Value, photo: Option<&[u8]>) -> Result<String, String> {
    let state = app.state::<AppState>();
    let files = state.files.clone();
    let attach = |task_id: &str| -> Result<Option<Attachment>, String> {
        if input["adjuntar_foto"].as_bool() != Some(true) {
            return Ok(None);
        }
        let bytes = photo.ok_or("No hay ninguna foto para adjuntar")?;
        save_attachment(&files, task_id, "foto.jpg", bytes, "image/jpeg").map(Some)
    };
    match name {
        "ver_tablero" => {
            let store = state.store.lock().unwrap();
            let only = match s(input, "proyecto").filter(|p| !p.is_empty()) {
                Some(p) => Some(store.board.projects[find_project(&store.board, p)?].id.clone()),
                None => None,
            };
            Ok(view_board(&store.board, input["incluir_terminadas"].as_bool().unwrap_or(false), only.as_deref()))
        }
        "ver_tarea" => {
            let store = state.store.lock().unwrap();
            let id = s(input, "id").unwrap_or("");
            let (ci, ti) = find_task(&store.board, id)?;
            let t = &store.board.columns[ci].tasks[ti];
            let mut out = format!("{}\nColumna: {}\n", task_line(t), column_label(&store.board, &store.board.columns[ci]));
            if !t.description.is_empty() {
                out.push_str(&format!("Descripción:\n{}\n", t.description));
            }
            for a in &t.attachments {
                out.push_str(&format!("Adjunto: {}\n", a.name));
            }
            Ok(out)
        }
        "crear_tarea" => {
            let title = s(input, "titulo").map(str::trim).filter(|t| !t.is_empty()).ok_or("Falta el título")?;
            let mut task = Task {
                id: new_id("t"),
                title: title.into(),
                description: s(input, "descripcion").unwrap_or("").into(),
                priority: input["prioridad"].as_u64().unwrap_or(0).min(4) as u8,
                labels: labels(input),
                due: s(input, "vence").filter(|d| !d.is_empty()).map(String::from),
                time: s(input, "hora").filter(|h| !h.is_empty()).map(String::from),
                created_at: now_ms(),
                ..Default::default()
            };
            if let Some(d) = &task.due {
                NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| format!("Fecha inválida: {d}"))?;
            }
            if task.time.is_some() {
                task.time = Some(check_time(task.time.as_deref().unwrap_or(""))?);
                task.due.get_or_insert_with(|| fmt_date(today()));
            }
            if let Some(a) = attach(&task.id)? {
                task.attachments.push(a);
            }
            mutate(app, |store| {
                let project = match s(input, "proyecto").filter(|p| !p.is_empty()) {
                    Some(p) => Some(store.board.projects[find_project(&store.board, p)?].id.clone()),
                    None => None,
                };
                let ci = match (s(input, "columna").filter(|c| !c.is_empty()), &project) {
                    (Some(c), p) => find_column(&store.board, c, p.as_deref())?,
                    (None, Some(p)) => project_start(&store.board, p).ok_or("Ese proyecto no tiene columnas")?,
                    (None, None) => target_column(&store.board, ""),
                };
                if let Some(r) = s(input, "repetir") {
                    let col = store.board.columns.get(ci).map(|c| c.id.clone()).unwrap_or_default();
                    task.recur = parse_recur(r, &task.id, &col);
                    if task.recur.is_some() && task.due.is_none() {
                        task.due = Some(fmt_date(today()));
                    }
                }
                let col_title = store.board.columns.get(ci).map(|c| column_label(&store.board, c)).unwrap_or_default();
                let line = task_line(&task);
                add_task(store, task, ci);
                Ok(format!("Creada en {col_title}: {line}"))
            })
        }
        "editar_tarea" => {
            let id = s(input, "id").unwrap_or("").to_string();
            let att = attach(&id)?;
            mutate(app, |store| {
                let (ci, ti) = find_task(&store.board, &id)?;
                let col_id = store.board.columns[ci].id.clone();
                let t = &mut store.board.columns[ci].tasks[ti];
                if let Some(v) = s(input, "titulo").map(str::trim).filter(|v| !v.is_empty()) {
                    t.title = v.into();
                }
                if let Some(v) = s(input, "descripcion") {
                    t.description = v.into();
                }
                if let Some(p) = input["prioridad"].as_u64() {
                    t.priority = p.min(4) as u8;
                }
                if input["etiquetas"].is_array() {
                    t.labels = labels(input);
                }
                if let Some(d) = s(input, "vence") {
                    if d.is_empty() {
                        t.due = None;
                        t.time = None;
                    } else {
                        NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| format!("Fecha inválida: {d}"))?;
                        t.due = Some(d.into());
                    }
                }
                if let Some(h) = s(input, "hora") {
                    if h.is_empty() {
                        t.time = None;
                    } else {
                        t.time = Some(check_time(h)?);
                        t.due.get_or_insert_with(|| fmt_date(today()));
                    }
                }
                if let Some(r) = s(input, "repetir") {
                    t.recur = parse_recur(r, &t.id, &col_id);
                    if t.recur.is_some() && t.due.is_none() {
                        t.due = Some(fmt_date(today()));
                    }
                }
                if let Some(a) = att {
                    t.attachments.push(a);
                }
                Ok(format!("Actualizada: {}", task_line(t)))
            })
        }
        "mover_tarea" => {
            let id = s(input, "id").unwrap_or("");
            mutate(app, |store| {
                let (ci, ti) = find_task(&store.board, id)?;
                let own = store.board.columns[ci].project.clone();
                let to = find_column(&store.board, s(input, "columna").unwrap_or(""), Some(&own))?;
                let title = column_label(&store.board, &store.board.columns[to]);
                if to != ci {
                    let task = store.board.columns[ci].tasks.remove(ti);
                    store.board.columns[to].tasks.push(task);
                }
                Ok(format!("Movida a {title}."))
            })
        }
        "marcar_item" => {
            let id = s(input, "id").unwrap_or("");
            let item = s(input, "item").unwrap_or("").trim().to_lowercase();
            let done = input["hecho"].as_bool().unwrap_or(true);
            mutate(app, |store| {
                let (ci, ti) = find_task(&store.board, id)?;
                let t = &mut store.board.columns[ci].tasks[ti];
                let mut hit = false;
                let lines: Vec<String> = t
                    .description
                    .lines()
                    .map(|l| {
                        let lower = l.to_lowercase();
                        let is_item = lower.contains("[ ]") || lower.contains("[x]");
                        if !hit && is_item && !item.is_empty() && lower.contains(&item) {
                            hit = true;
                            let (from, to) = if done { ("[ ]", "[x]") } else { ("[x]", "[ ]") };
                            return l.replacen(from, to, 1).replacen(&from.to_uppercase(), to, 1);
                        }
                        l.to_string()
                    })
                    .collect();
                if !hit {
                    return Err(format!("No encontré «{item}» en la checklist."));
                }
                t.description = lines.join("\n");
                let (d, total) = checklist(&t.description);
                Ok(format!("Checklist: {d}/{total}."))
            })
        }
        "archivar_tarea" => {
            let id = s(input, "id").unwrap_or("").to_string();
            mutate(app, |store| match archive_where(&mut store.board, |_, t| t.id == id) {
                0 => Err(format!("No existe una tarea con id {id}.")),
                _ => Ok("Archivada.".into()),
            })
        }
        "ver_notas" => {
            let store = state.store.lock().unwrap();
            if let Some(id) = s(input, "id").filter(|i| !i.is_empty()) {
                let n = store.board.notes.iter().find(|n| n.id == id).ok_or(format!("No existe una nota con id {id}."))?;
                return Ok(format!("{}\n{}", if n.title.is_empty() { "(sin título)" } else { &n.title }, n.body));
            }
            let words: Vec<String> = s(input, "buscar").unwrap_or("").to_lowercase().split_whitespace().map(String::from).collect();
            let mut notes: Vec<&Note> = store.board.notes.iter()
                .filter(|n| { let hay = format!("{} {}", n.title, n.body).to_lowercase(); words.iter().all(|w| hay.contains(w)) })
                .collect();
            notes.sort_by_key(|n| !n.pinned);
            if notes.is_empty() {
                return Ok(if words.is_empty() { "No hay notas.".into() } else { "Ninguna nota coincide.".into() });
            }
            Ok(notes.iter().take(40).map(|n| {
                let first: String = n.body.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" / ").chars().take(120).collect();
                let pin = if n.pinned { " (fijada)" } else { "" };
                format!("• {}{pin}: {first} [{}]", if n.title.is_empty() { "(sin título)" } else { &n.title }, n.id)
            }).collect::<Vec<_>>().join("\n"))
        }
        "crear_nota" => mutate(app, |store| {
            let n = upsert_note(&mut store.board, Note {
                title: s(input, "titulo").unwrap_or("").into(),
                body: s(input, "texto").unwrap_or("").into(),
                pinned: input["fijar"].as_bool().unwrap_or(false),
                ..Default::default()
            })?;
            Ok(format!("Nota guardada{}.", if n.title.is_empty() { String::new() } else { format!(": {}", n.title) }))
        }),
        "editar_nota" => {
            let id = s(input, "id").unwrap_or("");
            mutate(app, |store| {
                let mut n = store.board.notes.iter().find(|n| n.id == id).cloned().ok_or(format!("No existe una nota con id {id}."))?;
                if let Some(v) = s(input, "titulo") { n.title = v.into(); }
                if let Some(v) = s(input, "texto") { n.body = v.into(); }
                if let Some(v) = s(input, "agregar").map(str::trim).filter(|v| !v.is_empty()) {
                    if !n.body.is_empty() && !n.body.ends_with('\n') { n.body.push('\n'); }
                    n.body.push_str(v);
                }
                if let Some(p) = input["fijar"].as_bool() { n.pinned = p; }
                upsert_note(&mut store.board, n)?;
                Ok("Nota actualizada.".into())
            })
        }
        "borrar_nota" => {
            let id = s(input, "id").unwrap_or("");
            mutate(app, |store| {
                let before = store.board.notes.len();
                store.board.notes.retain(|n| n.id != id);
                if store.board.notes.len() == before { return Err(format!("No existe una nota con id {id}.")); }
                Ok("Nota borrada.".into())
            })
        }
        "ver_agenda" => {
            let date = |key: &str| -> Result<Option<NaiveDate>, String> {
                match s(input, key).filter(|d| !d.is_empty()) {
                    None => Ok(None),
                    Some(d) => NaiveDate::parse_from_str(d, "%Y-%m-%d").map(Some).map_err(|_| format!("Fecha inválida: {d}")),
                }
            };
            let from = date("desde")?.unwrap_or_else(today);
            let to = date("hasta")?.unwrap_or(from + Days::days(7));
            if to < from || (to - from).num_days() > 62 {
                return Err("El rango tiene que ir hacia adelante y ser de hasta dos meses.".into());
            }
            let store = state.store.lock().unwrap();
            Ok(agenda(&store.board, from, to))
        }
        "crear_evento" => {
            mutate(app, |store| {
                let project = match s(input, "proyecto").filter(|p| !p.is_empty()) {
                    Some(p) => Some(store.board.projects[find_project(&store.board, p)?].id.clone()),
                    None => None,
                };
                let e = clean_event(Event {
                    title: s(input, "titulo").unwrap_or("").into(),
                    date: s(input, "fecha").unwrap_or("").into(),
                    time: s(input, "hora").map(String::from),
                    end: s(input, "hasta").map(String::from),
                    project,
                    notes: s(input, "notas").unwrap_or("").into(),
                    ..Default::default()
                })?;
                let line = event_line(&e);
                upsert_event(&mut store.board, e);
                Ok(format!("Evento agregado: {line}"))
            })
        }
        "editar_evento" => {
            let id = s(input, "id").unwrap_or("");
            mutate(app, |store| {
                let mut e = store.board.events.iter().find(|e| e.id == id).cloned().ok_or(format!("No existe un evento con id {id}."))?;
                if let Some(v) = s(input, "titulo") {
                    e.title = v.into();
                }
                if let Some(v) = s(input, "fecha") {
                    e.date = v.into();
                }
                if let Some(v) = s(input, "hora") {
                    e.time = Some(v.into());
                }
                if let Some(v) = s(input, "hasta") {
                    e.end = Some(v.into());
                }
                if let Some(v) = s(input, "notas") {
                    e.notes = v.into();
                }
                if let Some(p) = s(input, "proyecto") {
                    e.project = if p.is_empty() { None } else { Some(store.board.projects[find_project(&store.board, p)?].id.clone()) };
                }
                let e = clean_event(e)?;
                let line = event_line(&e);
                upsert_event(&mut store.board, e);
                Ok(format!("Evento actualizado: {line}"))
            })
        }
        "borrar_evento" => {
            let id = s(input, "id").unwrap_or("");
            mutate(app, |store| {
                let before = store.board.events.len();
                store.board.events.retain(|e| e.id != id);
                if store.board.events.len() == before {
                    return Err(format!("No existe un evento con id {id}."));
                }
                Ok("Evento borrado.".into())
            })
        }
        _ => Err(format!("Herramienta desconocida: {name}")),
    }
}

/// "18:00–19:00 Dentista" / "Cumple de Juli (todo el día)"
fn event_line(e: &Event) -> String {
    let when = match (&e.time, &e.end) {
        (Some(t), Some(end)) => format!("{t}–{end} "),
        (Some(t), None) => format!("{t} "),
        _ => String::new(),
    };
    let all_day = if e.time.is_none() { " (todo el día)" } else { "" };
    format!("{} {}{}{all_day}", short_date(&e.date), when, e.title)
}

/// Calendario de `from` a `to` (inclusive): eventos y tareas pendientes por día.
fn agenda(board: &Board, from: NaiveDate, to: NaiveDate) -> String {
    let many = board.projects.len() > 1;
    let mut out = String::new();
    let mut d = from;
    while d <= to {
        let ds = fmt_date(d);
        let mut lines: Vec<(String, String)> = vec![];
        for e in board.events.iter().filter(|e| e.date == ds) {
            let when = match (&e.time, &e.end) {
                (Some(t), Some(end)) => format!("{t}–{end}"),
                (Some(t), None) => t.clone(),
                _ => "todo el día".into(),
            };
            let notes = if e.notes.is_empty() { String::new() } else { format!(" — {}", e.notes) };
            lines.push((e.time.clone().unwrap_or_default(), format!("• {when} {}{notes} [evento {}]", e.title, e.id)));
        }
        for c in board.columns.iter().filter(|c| !c.done) {
            let p = board.projects.iter().find(|p| p.id == c.project).filter(|_| many);
            for t in c.tasks.iter().filter(|t| t.due.as_deref() == Some(ds.as_str())) {
                let time = t.time.as_deref().map(|h| format!("{h} ")).unwrap_or_default();
                let place = p.map(|p| format!(" · {}", p.name)).unwrap_or_default();
                lines.push((t.time.clone().unwrap_or_else(|| "99".into()), format!("• {time}tarea: {}{place} [{}]", t.title, t.id)));
            }
        }
        if !lines.is_empty() {
            lines.sort_by(|a, b| a.0.cmp(&b.0));
            out.push_str(&format!("{} {}\n", weekday_es(d), d.format("%d/%m")));
            for (_, l) in lines {
                out.push_str(&l);
                out.push('\n');
            }
            out.push('\n');
        }
        d += Days::days(1);
    }
    if out.is_empty() {
        format!("No hay eventos ni tareas con fecha entre el {} y el {}.", from.format("%d/%m"), to.format("%d/%m"))
    } else {
        out.trim_end().to_string()
    }
}

fn check_time(h: &str) -> Result<String, String> {
    NaiveTime::parse_from_str(h.trim(), "%H:%M")
        .map(|t| t.format("%H:%M").to_string())
        .map_err(|_| format!("Hora inválida: {h}. Usá HH:MM."))
}

fn labels(input: &Value) -> Vec<String> {
    input["etiquetas"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| l.as_str())
        .map(|l| l.trim().trim_start_matches('#').to_lowercase())
        .filter(|l| !l.is_empty())
        .collect()
}

// ---------- Comandos para la ventana ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotStatus {
    has_token: bool,
    bot_name: Option<String>,
    token_error: Option<String>,
    paired: bool,
    chat_name: String,
    pair_code: String,
    has_key: bool,
    digest_hour: Option<u8>,
}

fn status(app: &AppHandle) -> BotStatus {
    let bot = app.state::<Bot>();
    let cfg = bot.cfg();
    let me = bot.me.lock().unwrap().clone();
    let pair_code = bot.pair.lock().unwrap().0.clone();
    BotStatus {
        has_token: !cfg.telegram_token.is_empty(),
        bot_name: me.clone().ok().filter(|n| !n.is_empty()),
        token_error: me.err().filter(|e| !e.is_empty()),
        paired: cfg.chat_id.is_some(),
        chat_name: cfg.chat_name,
        pair_code,
        has_key: !cfg.anthropic_key.is_empty(),
        digest_hour: cfg.digest_hour,
    }
}

#[tauri::command]
pub fn bot_status(app: AppHandle) -> BotStatus {
    status(&app)
}

#[tauri::command(async)]
pub fn bot_set_token(app: AppHandle, token: String) -> Result<BotStatus, String> {
    let token = token.trim().to_string();
    let bot = app.state::<Bot>();
    if !token.is_empty() {
        let me = tg(&token, "getMe", &json!({}), 20).map_err(|e| {
            if e.contains("Unauthorized") || e.contains("Not Found") {
                "Ese token no es válido. Copialo de nuevo desde @BotFather.".to_string()
            } else {
                e
            }
        })?;
        *bot.me.lock().unwrap() = Ok(me["username"].as_str().unwrap_or_default().to_string());
    } else {
        *bot.me.lock().unwrap() = Err(String::new());
    }
    bot.update(|c| {
        if c.telegram_token != token {
            c.update_offset = 0;
        }
        c.telegram_token = token;
    });
    Ok(status(&app))
}

#[tauri::command(async)]
pub fn bot_set_key(app: AppHandle, key: String) -> Result<BotStatus, String> {
    let key = key.trim().to_string();
    if !key.is_empty() {
        check_key(&key)?;
    }
    let bot = app.state::<Bot>();
    bot.update(|c| c.anthropic_key = key);
    *bot.convo.lock().unwrap() = Convo::default();
    Ok(status(&app))
}

#[tauri::command]
pub fn bot_unlink(app: AppHandle) -> BotStatus {
    let bot = app.state::<Bot>();
    bot.update(|c| {
        c.chat_id = None;
        c.chat_name.clear();
    });
    *bot.convo.lock().unwrap() = Convo::default();
    *bot.pair.lock().unwrap() = (random_code(), 0);
    status(&app)
}

#[tauri::command]
pub fn bot_set_digest(app: AppHandle, hour: Option<u8>) -> BotStatus {
    app.state::<Bot>().update(|c| c.digest_hour = hour.filter(|h| *h < 24));
    status(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn board() -> Board {
        let mut b = default_board();
        b.columns[1].tasks.push(Task {
            id: "t1".into(),
            title: "Informe".into(),
            description: "- [x] datos\n- [ ] gráficos".into(),
            priority: 3,
            labels: vec!["trabajo".into()],
            due: Some("2026-12-11".into()),
            ..Default::default()
        });
        b
    }

    #[test]
    fn agenda_mixes_events_and_tasks_by_day() {
        let mut b = board();
        upsert_event(&mut b, Event { id: "e1".into(), title: "Dentista".into(), date: "2026-12-11".into(), time: Some("09:30".into()), end: Some("10:00".into()), ..Default::default() });
        upsert_event(&mut b, Event { id: "e2".into(), title: "Cumple de Juli".into(), date: "2026-12-13".into(), ..Default::default() });
        let d = |s| NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        let a = agenda(&b, d("2026-12-11"), d("2026-12-14"));
        let dentist = a.find("09:30–10:00 Dentista [evento e1]").unwrap();
        let task = a.find("tarea: Informe [t1]").unwrap();
        assert!(task > dentist, "tarea sin hora va después del evento con hora:\n{a}");
        assert!(a.contains("todo el día Cumple de Juli [evento e2]"));
        assert!(!a.contains("12/12"), "los días vacíos no aparecen:\n{a}");
        assert!(agenda(&b, d("2027-01-01"), d("2027-01-02")).starts_with("No hay"));
    }

    #[test]
    fn columns_by_name_or_id() {
        let b = board();
        assert_eq!(find_column(&b, "por hacer", None).unwrap(), 1);
        assert_eq!(find_column(&b, "curso", None).unwrap(), 2);
        assert_eq!(find_column(&b, &b.columns[3].id.clone(), None).unwrap(), 3);
        assert!(find_column(&b, "nada", None).unwrap_err().contains("Columnas:"));
    }

    #[test]
    fn same_column_name_in_two_projects() {
        let mut b = board();
        let p2 = Project { id: "p2".into(), name: "Trabajo".into(), color: String::new() };
        b.projects.push(p2);
        b.columns.extend(project_columns("p2"));
        let first = b.projects[0].id.clone();
        assert!(find_column(&b, "Hecho", None).unwrap_err().contains("varios proyectos"));
        assert_eq!(b.columns[find_column(&b, "Hecho", Some("p2")).unwrap()].project, "p2");
        assert_eq!(b.columns[find_column(&b, "Hecho", Some(&first)).unwrap()].project, first);
        assert_eq!(b.columns[find_column(&b, "trabajo/por hacer", None).unwrap()].project, "p2");
        assert_eq!(b.columns[project_start(&b, "p2").unwrap()].title, "Por hacer");
        let view = view_board(&b, false, None);
        assert!(view.contains("# Proyecto Personal") && view.contains("# Proyecto Trabajo"));
    }

    #[test]
    fn task_lines_show_what_matters() {
        let b = board();
        let line = task_line(&b.columns[1].tasks[1]);
        assert!(line.contains("[t1] Informe"));
        assert!(line.contains("vence 2026-12-11"));
        assert!(line.contains("prioridad alta"));
        assert!(line.contains("#trabajo"));
        assert!(line.contains("checklist 1/2"));
    }

    #[test]
    fn finished_columns_are_only_counted() {
        let mut b = board();
        b.columns[3].tasks.push(Task { id: "t9".into(), title: "Vieja".into(), ..Default::default() });
        assert!(!view_board(&b, false, None).contains("Vieja"));
        assert!(view_board(&b, true, None).contains("Vieja"));
        assert!(view_board(&b, false, None).contains("(terminadas)"));
    }

    #[test]
    fn recurrence_names() {
        let r = parse_recur("quincenal", "s", "c").unwrap();
        assert_eq!((r.unit.as_str(), r.every), ("week", 2));
        assert_eq!(recur_es(&r), "quincenal");
        assert!(parse_recur("no", "s", "c").is_none());
    }

    #[test]
    fn pairing_codes_have_six_digits() {
        for _ in 0..20 {
            let c = random_code();
            assert_eq!(c.len(), 6);
            assert!(c.chars().all(|ch| ch.is_ascii_digit()));
        }
    }
}
