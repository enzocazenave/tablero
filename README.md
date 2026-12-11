<div align="center">

<img src="src-tauri/icons/icon.png" width="88" alt="">

# Toto

**Tu centro de control personal: tareas por proyecto, calendario y notas, en una app de escritorio que vive en la bandeja.**
Le hablás por Telegram desde el teléfono y te avisa a la hora. Sin cuentas ni nube: todo queda en tu compu.

![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white)
![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-backend-B7410E?logo=rust&logoColor=white)
![Sin frameworks](https://img.shields.io/badge/UI-JS%20vanilla-F7DF1E?logo=javascript&logoColor=black)
![Telegram](https://img.shields.io/badge/Telegram-bot-26A5E4?logo=telegram&logoColor=white)

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/tablero-claro.png">
  <img src="docs/tablero-oscuro.png" alt="Un proyecto con columnas Por hacer, En curso y Hecho, y la barra lateral con Hoy, Calendario, Notas y los proyectos">
</picture>

</div>

---

## ¿Por qué?

Los gestores de tareas suelen ser una pestaña más del navegador que se pierde entre otras veinte. **Toto** es una app nativa de unos 7 MB que arranca escondida en la bandeja. Apretás <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>Espacio</kbd> desde cualquier programa, anotás la tarea y seguís con lo tuyo. Y cuando no estás en la compu, le escribís por Telegram.

## Lo que hace

**Organizarte**

- 🗂️ **Proyectos con su propio kanban.** Columnas con color, drag & drop, prioridades, etiquetas y fechas. Las tareas se pasan de un proyecto a otro desde la tarea o arrastrándolas a la barra lateral.
- ☀️ **Vista Hoy.** La agenda del día, lo vencido, lo de hoy ordenado por hora, lo de los próximos 7 días y lo que tenés en curso, de todos los proyectos. Se termina una tarea con un click.
- 📅 **Calendario.** El mes con tus tareas con fecha y tus eventos (turnos, reuniones, cumpleaños). Doble click en un día para agregar un evento, arrastrar para cambiar la fecha.
- 🗒️ **Notas.** Para lo que no es una tarea: ideas, links, la lista del súper. En Markdown, con listas tildables, y se pueden fijar o convertir en tarea.

**Que no se te pase nada**

- ⏰ **Recordatorios con hora.** Una tarea o un evento con hora te avisa con una notificación de Windows y un mensaje de Telegram.
- 💬 **Toto en Telegram.** Le escribís como le hablarías a alguien: "turno con el dentista el jueves a las 9", "agregá yerba a la lista del súper", "¿qué tengo esta semana?". Y cada mañana te manda un resumen del día. [Ver más](#-toto-en-telegram).
- 🔔 **Aviso diario** de lo vencido y lo de hoy, y un punto rojo en el ícono de la bandeja.
- 🔁 **Tareas que se repiten.** Diarias, días hábiles, semanales, cada 2 semanas o mensuales. Cuando la terminás, la próxima aparece sola el día que vence, con la checklist destildada.

**Rápido de usar**

- ⚡ **Paleta rápida global.** Buscá, creá, abrí y mové tareas desde cualquier programa, o guardá una nota.
- ✍️ **Escribir rápido.** `Llamar al contador #trabajo !alta @mañana @18:00` y listo.
- 📝 **Descripción en Markdown** con checklists clickeables. El progreso (`2/3`) se ve en la tarjeta.
- 📎 **Adjuntos.** Arrastrá archivos o pegá capturas con <kbd>Ctrl</kbd> <kbd>V</kbd>.
- 🔎 **Filtros** por vencimiento, prioridad o etiqueta. Un click en un chip de una tarjeta filtra por eso.
- 🗄️ **Archivo.** Lo terminado se archiva solo después del tiempo que elijas, y se puede restaurar.
- 🌗 **Tema claro y oscuro**, que sigue al sistema o elegís vos.
- 💾 **Tus datos, en tu disco.** Un JSON legible, con backups automáticos cada hora.

<table>
<tr>
<td width="50%"><img src="docs/hoy.png" alt="Vista Hoy con agenda, vencidas, para hoy y próximos 7 días"></td>
<td width="50%"><img src="docs/calendario.png" alt="Calendario del mes con tareas y eventos"></td>
</tr>
<tr>
<td align="center"><sub>Hoy: todo lo que importa, de todos los proyectos</sub></td>
<td align="center"><sub>Calendario con tareas y eventos</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/tarea.png" alt="Detalle de una tarea con hora, checklist y adjuntos"></td>
<td width="50%"><img src="docs/notas.png" alt="Notas con una lista del súper tildable"></td>
</tr>
<tr>
<td align="center"><sub>Una tarea: proyecto, hora de aviso, checklist y adjuntos</sub></td>
<td align="center"><sub>Notas en Markdown</sub></td>
</tr>
<tr>
<td colspan="2" align="center"><img src="docs/paleta.png" width="480" alt="Paleta rápida buscando tareas"><br><sub>Paleta rápida, desde cualquier programa</sub></td>
</tr>
</table>

## 💬 Toto en Telegram

Toto corre adentro de la app, sin servidor: mientras la compu esté prendida y Toto abierto (aunque sea en la bandeja), contesta.

**Configurarlo** (en Toto → Configuración → Telegram):

1. En Telegram, abrí **@BotFather**, mandale `/newbot` y elegí un nombre y un usuario para tu bot.
2. Pegá el token que te da en Toto.
3. Mandale a tu bot el código de 6 dígitos que aparece. Desde ahí, el bot solo le contesta a tu cuenta.
4. **Opcional:** una clave de la [API de Claude](https://console.anthropic.com) para que entienda lo que le escribís como lo dirías normalmente. Sin clave, cada mensaje se agrega como tarea con la [sintaxis rápida](#️-escribir-rápido).

**Con la clave de Claude** podés pedirle cosas como:

| Le escribís | Hace |
| --- | --- |
| "pagar la luz el viernes, es urgente" | Crea la tarea con fecha y prioridad |
| "recordame llamar a mamá a las 19" | Tarea para hoy con aviso a las 19:00 |
| "turno con el dentista el jueves de 9 a 10" | Evento en el calendario, con aviso |
| "agregá yerba a la lista del súper" | Suma la línea a esa nota |
| "¿qué tengo esta semana?" | Te lista eventos y tareas día por día |
| "terminé lo del informe" | Mueve la tarea a terminadas |
| *(una foto)* "adjuntala al presupuesto" | Adjunta la foto a esa tarea |

También entiende comandos: `/hoy` (resumen del día), `/nueva <texto>` (tarea con sintaxis rápida, sin usar Claude), `/reset` (empezar la charla de cero) y `/ayuda`.

> El token y la clave se guardan solo en tu compu (ver [Dónde quedan tus datos](#dónde-quedan-tus-datos)). Los mensajes que le mandás, junto con lo que necesita de tus tareas para responder, viajan a la API de Claude.

## ⌨️ Atajos de teclado

### En cualquier lado

| Acción | Atajo |
| --- | --- |
| Abrir la paleta rápida | <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>Espacio</kbd> |
| Mostrar / ocultar Toto | <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>K</kbd> |

### En la ventana

| Acción | Atajo |
| --- | --- |
| Ir a Hoy / Calendario / Notas | <kbd>H</kbd> · <kbd>C</kbd> · <kbd>O</kbd> |
| Ir al proyecto 1, 2, 3… | <kbd>1</kbd> … <kbd>9</kbd> |
| Nueva tarea (en Notas: nueva nota) | <kbd>N</kbd> |
| Calendario: mes anterior / siguiente | <kbd>←</kbd> <kbd>→</kbd> |
| Buscar | <kbd>/</kbd> o <kbd>Ctrl</kbd> <kbd>F</kbd> |
| Filtrar | <kbd>F</kbd> |
| Cambiar tema (sistema → claro → oscuro) | <kbd>T</kbd> |
| Ver todos los atajos | <kbd>?</kbd> |
| Cerrar / cancelar | <kbd>Esc</kbd> |

### En la paleta rápida

| Acción | Atajo |
| --- | --- |
| Moverse por la lista | <kbd>↑</kbd> <kbd>↓</kbd> |
| Abrir la tarea, o crearla si no existe | <kbd>Enter</kbd> |
| Crear la tarea en la columna en foco | <kbd>Shift</kbd> <kbd>Enter</kbd> |
| Mover la tarea a la columna anterior / siguiente | <kbd>Ctrl</kbd> <kbd>←</kbd> <kbd>→</kbd> |
| Borrar la búsqueda / cerrar | <kbd>Esc</kbd> |

### Editando una tarea o una nota

| Acción | Atajo |
| --- | --- |
| Pasar del título al texto | <kbd>Enter</kbd> |
| Terminar de editar | <kbd>Ctrl</kbd> <kbd>Enter</kbd> o <kbd>Esc</kbd> |
| Negrita / cursiva (tareas) | <kbd>Ctrl</kbd> <kbd>B</kbd> · <kbd>Ctrl</kbd> <kbd>I</kbd> |
| Adjuntar una imagen del portapapeles (tareas) | <kbd>Ctrl</kbd> <kbd>V</kbd> |

> Las listas y checklists se continúan solas al apretar <kbd>Enter</kbd>. En un ítem vacío, <kbd>Enter</kbd> termina la lista.

## ✍️ Escribir rápido

Al crear una tarea (en el tablero, en la paleta o por Telegram sin Claude) podés poner todo en el título:

```text
Llamar al contador #trabajo !alta @mañana @18:00
```

| Escribís | Resultado |
| --- | --- |
| `#etiqueta` | Agrega la etiqueta |
| `!baja` `!media` `!alta` `!urgente` | Pone la prioridad |
| `@hoy` `@mañana` | Pone la fecha de vencimiento |
| `@18:00` `@9:30` `@18hs` `@7h` | Pone la hora del aviso. Sin día, es hoy (o mañana, si esa hora ya pasó) |

En la paleta, si empezás con `nota:` se guarda como nota en vez de tarea.

## 🔎 Buscar y filtrar

En el buscador y en la paleta se pueden combinar texto libre y estos filtros:

| Filtro | Muestra |
| --- | --- |
| `#casa` | Tareas con esa etiqueta (alcanza con el comienzo: `#ca`) |
| `!urgente` | Tareas con esa prioridad |
| `@vencidas` | Vencidas |
| `@hoy` | Que vencen hoy |
| `@semana` | Que vencen en los próximos 7 días |
| `@sinfecha` | Sin fecha |
| `@repite` | Que se repiten |

Por ejemplo, `#trabajo @semana informe` muestra lo de trabajo que vence esta semana y dice "informe". En Calendario y Notas, el buscador filtra eventos y notas por texto.

## 📥 Instalación

Por ahora se compila desde el código (abajo está cómo). Necesita **Windows 10 u 11**, con WebView2, que en Windows 11 ya viene instalado.

Cuando lo abrís, queda en la bandeja del sistema. Cerrar la ventana no lo cierra, solo lo esconde. Para salir del todo: click derecho en el ícono de la bandeja → **Salir**.

## 🛠️ Compilar

**Requisitos:** [Rust](https://rustup.rs) (estable) y las *Build Tools* de Visual Studio con el componente "Desarrollo de escritorio con C++". Para el instalador, además, Tauri CLI.

```bash
git clone https://github.com/enzocazenave/tablero.git
cd tablero/src-tauri
```

| Para… | Comando |
| --- | --- |
| Correrlo en desarrollo | `cargo run` |
| Correr los tests | `cargo test` |
| Generar el `.exe` | `cargo build --release` → `target/release/tablero.exe` |
| Generar el instalador | `cargo install tauri-cli --version "^2"` y después `cargo tauri build` → `target/release/bundle/nsis/` |

No hace falta Node ni ningún bundler: la interfaz es HTML, CSS y JavaScript plano dentro de [`ui/`](ui/). Tauri la empaqueta tal cual.

## 🧱 Cómo está hecho

```text
tablero/
├── src-tauri/          Backend en Rust (Tauri 2)
│   ├── src/main.rs     Modelo, guardado, bandeja, atajos, avisos, repeticiones, eventos y notas
│   ├── src/bot.rs      Bot de Telegram y agente con Claude
│   └── tauri.conf.json Ventanas, ícono e instalador
└── ui/                 Interfaz, sin frameworks
    ├── index.html      Ventana principal
    ├── quick.html      Paleta rápida
    ├── app.js          Proyectos, Hoy, calendario, notas y configuración
    ├── quick.js        Lógica de la paleta
    ├── common.js       Utilidades compartidas (búsqueda, sintaxis rápida, Markdown, íconos)
    ├── theme.js        Tema claro / oscuro
    └── style.css       Estilos y tokens de color de los dos temas
```

Rust hace bastante más que abrir una ventana:

- **Dueño de los datos.** Guarda todo de forma atómica, hace backups y resuelve los conflictos entre la ventana, la paleta y el bot.
- **Atajos globales y bandeja.** Registra los atajos del sistema y arma el menú de la bandeja, con el punto rojo de avisos.
- **Tareas programadas.** Cada minuto publica las repeticiones del día, archiva lo terminado y manda los recordatorios y resúmenes.
- **Bot de Telegram.** Consulta a Telegram en segundo plano (long polling, sin servidor ni puertos abiertos) y, con una clave de Claude, corre un agente con herramientas para leer y cambiar tus tareas, eventos y notas.
- **Adjuntos.** Copia los archivos a una carpeta propia y borra los que ya no usa ninguna tarea.

### Dónde quedan tus datos

```text
%APPDATA%\app.tablero.kanban\
├── board.json     Proyectos, tareas, eventos y notas, en JSON legible
├── bot.json       Token de Telegram, clave de Claude y chat vinculado
├── backups\       Una copia de board.json por hora
└── attachments\   Archivos adjuntos, una carpeta por tarea
```

Para hacer una copia de seguridad o pasarte a otra compu, copiá esa carpeta. Ojo: `bot.json` tiene tus claves en texto plano, no lo compartas.
