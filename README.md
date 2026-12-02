<div align="center">

<img src="src-tauri/icons/icon.png" width="88" alt="">

# Tablero

**Un kanban de escritorio que vive en la bandeja y aparece con un atajo.**
Rápido, liviano, sin cuentas ni nube: tus tareas quedan en tu compu.

![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white)
![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-backend-B7410E?logo=rust&logoColor=white)
![Sin frameworks](https://img.shields.io/badge/UI-JS%20vanilla-F7DF1E?logo=javascript&logoColor=black)

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/tablero-claro.png">
  <img src="docs/tablero-oscuro.png" alt="El tablero con columnas Por hacer, En curso, Esperando y Hecho">
</picture>

</div>

---

## ¿Por qué?

Los gestores de tareas suelen ser una pestaña más del navegador que se pierde entre otras veinte. **Tablero** es una app nativa de unos 5 MB que arranca escondida en la bandeja. Apretás <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>Espacio</kbd> desde cualquier programa, anotás la tarea y seguís con lo tuyo.

## Lo que hace

- ⚡ **Paleta rápida global.** Buscá, creá, abrí y mové tareas desde cualquier lado, sin abrir el tablero.
- 🗂️ **Kanban completo.** Columnas con color, drag & drop de tareas y columnas, prioridades, etiquetas y fechas.
- 📝 **Descripción en Markdown** con checklists clickeables. El progreso (`2/3`) se ve en la tarjeta.
- 📎 **Adjuntos.** Arrastrá archivos o pegá capturas con <kbd>Ctrl</kbd> <kbd>V</kbd>. Se guardan en una copia local.
- ⏰ **Avisos de vencimiento.** Una notificación de Windows por día y un punto rojo en el ícono de la bandeja cuando hay algo vencido o para hoy.
- 🔁 **Tareas que se repiten.** Diarias, días hábiles, semanales, cada 2 semanas o mensuales. Cuando la terminás, la próxima aparece sola el día que vence, con la checklist destildada.
- 🔎 **Filtros rápidos.** Por vencimiento, prioridad o etiqueta, desde un menú o escribiendo en el buscador. Un click en un chip de una tarjeta filtra por eso.
- 🗄️ **Archivo.** Lo terminado se archiva solo después del tiempo que elijas. Lo podés buscar y restaurar cuando quieras.
- ⭐ **Columnas en foco.** Aparecen en el menú de la bandeja y primero en la paleta.
- 🌗 **Tema claro y oscuro.** Sigue al sistema o elegís vos, incluida la barra de título.
- 🚀 **Inicio con Windows** opcional. Arranca escondido y listo para el atajo.
- 💾 **Tus datos, en tu disco.** Un JSON legible, con backups automáticos cada hora.

<table>
<tr>
<td width="62%"><img src="docs/tarea.png" alt="Detalle de una tarea con checklist y adjuntos"></td>
<td width="38%"><img src="docs/paleta.png" alt="Paleta rápida buscando tareas"></td>
</tr>
<tr>
<td align="center"><sub>Detalle de tarea: Markdown, checklists y adjuntos</sub></td>
<td align="center"><sub>Paleta rápida, desde cualquier programa</sub></td>
</tr>
</table>

## ⌨️ Atajos de teclado

### En cualquier lado

| Acción | Atajo |
| --- | --- |
| Abrir la paleta rápida | <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>Espacio</kbd> |
| Mostrar / ocultar el tablero | <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>K</kbd> |

### En el tablero

| Acción | Atajo |
| --- | --- |
| Nueva tarea | <kbd>N</kbd> |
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

### Editando una tarea

| Acción | Atajo |
| --- | --- |
| Pasar del título a la descripción | <kbd>Enter</kbd> |
| Terminar de editar la descripción | <kbd>Ctrl</kbd> <kbd>Enter</kbd> o <kbd>Esc</kbd> |
| Negrita / cursiva | <kbd>Ctrl</kbd> <kbd>B</kbd> · <kbd>Ctrl</kbd> <kbd>I</kbd> |
| Sangría | <kbd>Tab</kbd> |
| Adjuntar una imagen del portapapeles | <kbd>Ctrl</kbd> <kbd>V</kbd> |

> Las listas y checklists se continúan solas al apretar <kbd>Enter</kbd>. En un ítem vacío, <kbd>Enter</kbd> termina la lista.

## ✍️ Escribir rápido

Al crear una tarea (en el tablero o en la paleta) podés poner todo en el título:

```text
Revisar PR de login #trabajo #bug !urgente @hoy
```

| Escribís | Resultado |
| --- | --- |
| `#etiqueta` | Agrega la etiqueta |
| `!baja` `!media` `!alta` `!urgente` | Pone la prioridad |
| `@hoy` `@mañana` | Pone la fecha de vencimiento |

## 🔎 Buscar y filtrar

En el buscador del tablero y en la paleta se pueden combinar texto libre y estos filtros:

| Filtro | Muestra |
| --- | --- |
| `#casa` | Tareas con esa etiqueta (alcanza con el comienzo: `#ca`) |
| `!urgente` | Tareas con esa prioridad |
| `@vencidas` | Vencidas |
| `@hoy` | Que vencen hoy |
| `@semana` | Que vencen en los próximos 7 días |
| `@sinfecha` | Sin fecha |
| `@repite` | Que se repiten |

Por ejemplo, `#trabajo @semana informe` muestra lo de trabajo que vence esta semana y dice "informe".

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
│   ├── src/main.rs     Modelo, guardado, bandeja, atajos, avisos, repeticiones
│   └── tauri.conf.json Ventanas, ícono e instalador
└── ui/                 Interfaz, sin frameworks
    ├── index.html      Tablero
    ├── quick.html      Paleta rápida
    ├── app.js          Lógica del tablero
    ├── quick.js        Lógica de la paleta
    ├── common.js       Utilidades compartidas (búsqueda, Markdown, íconos)
    ├── theme.js        Tema claro / oscuro
    └── style.css       Estilos y tokens de color de los dos temas
```

Rust hace bastante más que abrir una ventana:

- **Dueño de los datos.** Guarda el tablero de forma atómica, hace backups y resuelve los conflictos entre la ventana y la paleta.
- **Atajos globales y bandeja.** Registra los atajos del sistema y arma el menú de la bandeja, con el punto rojo de avisos.
- **Tareas programadas.** Cada minuto publica las repeticiones del día, archiva lo terminado y manda el aviso diario.
- **Adjuntos.** Copia los archivos a una carpeta propia y borra los que ya no usa ninguna tarea.

### Dónde quedan tus datos

```text
%APPDATA%\app.tablero.kanban\
├── board.json     El tablero completo, en JSON legible
├── backups\       Una copia por hora
└── attachments\   Archivos adjuntos, una carpeta por tarea
```

Para hacer una copia de seguridad o pasarte a otra compu, copiá esa carpeta.
