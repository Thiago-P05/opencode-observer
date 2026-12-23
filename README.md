# Observer para OpenCode

Observer revisa conversaciones de bots, identifica problemas repetidos y propone cambios supervisados. Este repositorio contiene el recolector y el servicio del VPS. El [panel de Rune](https://github.com/Thiago-P05/rune-observer) se instala por separado.

## Qué hay que crear

- **Bots observados:** creá o reutilizá en Bots un agente como `bot-ejemplo`. Verificá que el ID de sesión coincida con su directorio real `~/projects/bots/bot-ejemplo/`. Prepará allí `MEMORY.md` y `AGENTS.md`: Observer no crea los destinos de una propuesta.
- **Agente Observer:** en el VPS debe existir `bot-observer` en Bots, con su proyecto `~/projects/bots/bot-observer/`, `AGENTS.md`, `MEMORY.md`, su carpeta `revisiones/` y la skill `.agents/skills/observacion-aprendizaje/`. Seleccioná un modelo disponible y verificá que `~/.config/opencode/agents/bot-observer.md` incluya `model: proveedor/modelo` en la cabecera YAML. El agente se excluye del inventario para no revisarse a sí mismo.
- **Servicio OpenCode:** el backend invoca al agente con el servidor local de OpenCode usando `~/.local/state/opencode/service.json`. Debe estar disponible el mismo servidor que corre el perfil `bot-observer`. El agente conserva herramientas de lectura sobre su workspace y los bots observados en `~/projects/bots/*`, y puede escribir únicamente sus informes en `revisiones/`. No tiene shell ni permiso de edición sobre otros archivos: las mejoras para un bot las devuelve en JSON y el backend las convierte en propuestas para aprobación humana. El backend valida el resultado y verifica el informe escrito.

## Primera instalación en el VPS

1. Usá el usuario de Linux que ejecuta OpenCode. Verificá `~/.local/share/opencode/opencode.db` o configurá `OBSERVER_SOURCE_DB`. Los scripts asumen Linux con systemd de usuario y OpenCode instalado; revisá la ruta de Node en `install-vps.sh`, el nombre del servicio y la dirección de enlace antes de usarlos en otro equipo.
2. En una instalación nueva ejecutá `bash install-vps.sh` desde este repositorio. Instala dependencias, corre pruebas, copia el plugin, genera dos credenciales privadas y habilita el servicio systemd de usuario. Para instalaciones existentes usá la [actualización supervisada](#actualización-supervisada).
3. Recargá OpenCode para cargar el recolector. El backend ya usa al agente `bot-observer` y su modelo configurado; no requiere `OBSERVER_LLM`. Puede generar costos y compartir fragmentos de conversaciones con el proveedor. Las revisiones y auditorías crearán sesiones del agente (archivadas) y archivos en `~/projects/bots/bot-observer/revisiones/`.
4. Comprobá `systemctl --user is-active opencode-observer.service`. En Rune configurá la credencial de lectura o gestión, pulsá **Actualizar** y verificá el inventario en **Agentes**. No subas perfiles privados, claves, bases ni conversaciones a Git.

## Cómo adaptamos SWO

El paper [SWO: Structured Workflow Optimization for Self-Improving AI Agents](https://arxiv.org/abs/2612.06334) propone un ciclo guiado por evaluación. Observer adapta tres ideas:

| Idea del paper | Implementación en Observer |
|---|---|
| Evidencia estructurada | `audits.js` contrasta una muestra de conversaciones con reglas del bot. `learning.js` agrupa hallazgos por bot. Una causa probable sigue siendo una hipótesis. |
| Superficie editable explícita | `inventory.js` y `policy.js` limitan las intervenciones a Markdown permitido. A diferencia del paper, no se optimizan código, herramientas ni rutas de ejecución. |
| Memoria entre iteraciones | Los antecedentes y el historial permiten revisar qué se propuso, rechazó, aplicó o revirtió. Los Markdown privados de aprendizaje no sustituyen la memoria individual ni escriben en Engram central. |

**Ejemplo hipotético:** si un bot omite un dato obligatorio varias veces, revisá la evidencia en Informes, abrí el grupo en Mejoras y proponé agregar una regla a `AGENTS.md`. Compará el antes y el después. Si aprobás, el cambio queda registrado en Historial.

**Límite actual:** falta evaluar casos comparables antes y después de la intervención (fases 7 y 10). Aplicar un cambio no demuestra que el agente mejoró. Las cifras del paper no son resultados de Observer.

## Diagnóstico e intervenciones (8, 9, 11 y 12)

1. La auditoría semanal **no escribe en los bots**. Consultá los grupos por bot con
   credencial de gestión. Son hipótesis sobre una muestra, no un veredicto de éxito.
2. Elegí una recomendación y un archivo del mismo bot marcado como editable. El
   POST `/v1/propose` recibe `{agentId,key,path,addition}` (hasta 1500 caracteres;
   8 KiB por cuerpo). Solo crea una revisión `diagnosis`. Revisá el texto como dato
   no confiable, especialmente si va a convertirse en instrucciones.
3. Compará antes/después y aprobá o rechazá. Solo se agregan bloques a archivos
   Markdown existentes de hasta 64 KiB, no se reescriben las reglas anteriores.
   Si el archivo cambió, se requiere una propuesta nueva. Revertí desde Historial
   solo si el hash sigue coincidiendo. En instrucciones, temas y skills no se
   permite revertir cambios externos. No se modifica el perfil del agente, código,
   herramientas ejecutables, permisos, credenciales, `.env`, `.nb` ni Engram.
4. Las intervenciones se registran en la base privada y se exportan como Markdown
   por bot bajo el directorio de estado, fuera del contexto del bot. Las copias
   no se importan ni se ejecutan. Un fallo de exportación se informa como
   `learning_export_failed`; la base sigue siendo la fuente de verdad. No hay
   banco de pruebas ni comparación de versiones (7 y 10): aplicado ≠ mejorado.

**Automatización opcional.** `OBSERVER_AUTO_MEMORY=1` en el servicio habilita
solo dos plantillas fijas ante una corrección explícita en el último turno:
«Siempre respondeme en español» y «Siempre incluí el link de cada PR».
Requiere automatización activa, memoria e instrucciones existentes, y ausencia
de indicios de conflicto o de una aplicación previa de esa plantilla. El modelo
no decide el texto automático. Si hay dudas, sigue la revisión ordinaria.
Una aplicación automática queda atribuida a `automatic` y se puede revertir.
No habilitar en bots cuyo canal acepte mensajes de terceros no confiables:
la identificación del turno no autentica al autor. Quitar la variable o usar
`0` desactiva esta vía; no desactiva la memoria individual del plugin Bots.

## Fases

| Fase | Contenido | Archivos |
|---|---|---|
| 1 | Inventario de `bot-*` y snapshots privados | `inventory.js`, `schema.js` |
| 2 | Detección de cambios, hashes, altas/bajas e historial | `changes.js`, `catalog.js` |
| 3 | Cola persistente y disparadores | `queue.js`, `store.js` |
| 4 | Ejecución de revisiones y propuestas | `worker.js`, `backend.js` |
| 5 | API HTTP, autorización y aprobación/reversión | `api.js`, `server.js` |
| 6 | Pruebas y documentación | `backend.test.js`, `observer.test.js`, este archivo |

## Inventario

Se recorren **sólo** los directorios reales `~/projects/bots/bot-*` (configurable con
`OBSERVER_BOTS_ROOT`), ordenados por id, con `bot-observer` excluido. Un symlink, un
nombre que no cumpla `bot-[a-z0-9][a-z0-9._-]*` o un directorio que resuelva fuera de la
raíz no entra nunca.

Dentro de cada bot se leen **sólo** estos markdown, uno por uno, sin recursión:

| Ruta | Rol | Escritura |
|---|---|---|
| `MEMORY.md` | memoria del bot | aprobación, reversión o plantilla opcional |
| `AGENTS.md` | instrucciones | aprobación o reversión |
| `archive.md` | archivo | no |
| `topics/*.md` | un nivel de temas | aprobación o reversión |
| `.agents/skills/*/SKILL.md` | un nivel de skills del bot | aprobación o reversión |

Cada archivo se abre con `open` + `read`, se compara el `stat` de antes y de después y se
exige que resuelva dentro del directorio real del bot. Un archivo que cambia mientras se
lee se descarta en ese ciclo y se vuelve a intentar en el siguiente.

Un archivo de hasta **1 MiB** se guarda completo como snapshot; entre 1 MiB y 8 MiB se
registra sólo su hash y su versión; por encima de 8 MiB no se lee. Los destinos editables tienen un límite de 64 KiB.

## Historial y auditoría

Cada diferencia entre lo observado y lo guardado produce **una** entrada de historial:

- cambio: `before` = último contenido registrado, `after` = contenido nuevo;
- alta: `before` = `""`;
- baja: `after` = `""` y el archivo desaparece del inventario (`files`), conservando su
  contador `versions` para cuando vuelva;
- autor: `automatic` para plantillas fijas, `unknown` cuando el cambio se observó desde afuera, `approval` cuando lo escribió
  una aprobación y `revert` cuando lo escribió una reversión.

El backend registra el hash de lo que él mismo escribe antes de que el escaneo lo vea. Un
hash igual no genera historial, así que sus propias escrituras nunca se confunden con un
cambio externo.

## Cola y disparadores

Una sola revisión en curso a la vez, una sola entrada activa por sesión y un techo duro de
cola. Los disparadores son:

| Disparador | Cuándo | Dedup |
|---|---|---|
| `manual` | `POST /v1/review` | no crea otra si ya hay una `queued`/`running`/`proposed` para la sesión |
| `correction` | un prompt que parece una corrección (el plugin envía sólo un booleano) | una por sesión activa |
| `interval` | cada 30 mensajes nuevos de una sesión de bot | contador `seen` por sesión |

La primera pasada de cada instalación **fija la línea base** de todas las sesiones
existentes: instalar el Observer no revisa el historial. Además, el worker calcula una
firma del estado de la conversación (un digest, sin texto) y descarta una entrada si ese
mismo estado ya fue revisado.

Estados de una revisión:

| Estado | Significado |
|---|---|
| `queued` | esperando turno; `next_at` puede postergarla |
| `running` | tomada por el worker |
| `proposed` | hay `before`/`after` esperando aprobación |
| `applied` | aprobada y escrita |
| `rejected` | descartada por el operador |
| `clear` | el revisor no propuso nada (incluye "la regla ya está en MEMORY.md") |
| `conflict` | El archivo de destino cambió entre la propuesta y la aprobación |
| `failed` | error; `automation.error` indica el último código |

Un error transitorio (`inspect_failed`, `review_failed`, `review_timeout`,
`session_unavailable`) se reintenta con backoff hasta `maxAttempts`. Un agente que no está
`idle` se posterga; a las `maxDeferrals` postergaciones la entrada falla con
`agent_busy` en vez de ocupar la cola para siempre. Al arrancar, una revisión que quedó en
`running` por una caída se devuelve a `queued`, así el trabajo no se pierde. Un directorio
de bot que no se puede leer en un ciclo se saltea entero en vez de registrar todas sus
archivos como bajas.

## API HTTP

Todo va por la red privada (por ejemplo, Tailscale), con `Authorization: Bearer <OBSERVER_TOKEN>` comparado en tiempo
constante. Lectura y gestión requieren claves distintas; la primera no accede a los grupos, auditorías ni informe y tampoco puede usar `POST /v1/file`. No hay cookies ni cabeceras CORS.

| Método | Ruta | Éxito | Errores |
|---|---|---|---|
| GET | `/v1/activity` | 200, contrato intacto del panel | 401, 500 |
| GET | `/v1/overview` | 200 | 401 |
| GET | `/v1/evaluations` | 200 `{evaluations:[...]}` sólo gestión | 401, 403 `management_required` |
| POST | `/v1/eval/plan` `{reviewId}` | 200 `{ok:true,id,status}` | 400, 403, 404, 409, 503 |
| POST | `/v1/eval/approve` `{id}` | 200 `{ok:true}` | 400, 403, 404, 409, 503 |
| POST | `/v1/eval/reject` `{id}` | 200 `{ok:true}` | 400, 403, 404, 409, 503 |
| POST | `/v1/file` `{agentId,path,hash}` | 200 `{agentId,path,hash,content}` | 400, 403 `management_required`, 403 `read_only_path`, 404, 409, 413, 415, 422 |
| POST | `/v1/propose` `{agentId,key,path,addition}` | 200 `{ok:true}` | 400, 403 `management_required`, 404, 409, 422, 429 |
| POST | `/v1/weekly` `{}` | 200 `{ok:true,queued:N}` | 403, 503 |
| POST | `/v1/review` `{sessionId}` | 200 `{ok:true}` | 400, 403, 429, 503 |
| POST | `/v1/approve` `{id, after?}` | 200 `{ok:true}` | 400, 403, 404, 409, 422 |
| POST | `/v1/reject` `{id}` | 200 `{ok:true}` | 400, 404, 409 |
| POST | `/v1/revert` `{id}` (id de historial) | 200 `{ok:true}` | 400, 403, 404, 409, 422 |

Los fallos devuelven `{ "error": "<codigo>" }`. Códigos usados: `bad_request`,
`bad_json`, `unsupported_media_type`, `body_too_large`, `cross_site`, `not_allowed`,
`management_required`, `read_only_path`, `unsafe_path`, `not_found`, `not_proposed`,
`not_reversible`, `append_only`, `conflict`, `agent_unavailable`, `text_too_large`,
`secret_detected`, `queue_full`, `reviewer_disabled`, `unavailable`, `internal`.

### `GET /v1/overview`

```json
{
  "agents": [{
    "id": "bot-ejemplo",
    "name": "Agente de ejemplo",
    "files": [{ "path": "MEMORY.md", "updatedAt": 0, "versions": 1, "hash": "hex" }],
    "lastReviewAt": 0,
    "lastChangeAt": 0
  }],
  "reviews": [{
    "id": "r1765670000000-a1b2c3", "agentId": "bot-ejemplo", "sessionId": "ses_...",
    "trigger": "manual", "status": "proposed", "summary": "...", "path": "MEMORY.md",
    "before": "texto completo", "after": "texto completo", "createdAt": 0
  }],
  "history": [{
    "id": "h1765670000000-d4e5f6", "agentId": "bot-ejemplo", "path": "MEMORY.md",
    "author": "unknown", "before": "...", "after": "...", "createdAt": 0
  }],
  "automation": { "enabled": true, "mode": "local", "lastRunAt": 0, "error": "" }
}
```

- Ids: strings; `createdAt`/`updatedAt`/`lastRunAt`: milisegundos o `0`.
- `reviews`: hasta 20, priorizando propuestas pendientes. `before`/`after` sólo traen texto en `proposed`, `applied`,
  `rejected` y `conflict`; en el resto son `""` porque no hay propuesta que comparar.
- `history`: las últimas 30.
- `before`/`after` de historial: texto completo hasta 64 KiB. Un archivo mayor se sirve
  recortado desde el final con un encabezado `… (recortado)`; esos campos son de lectura y
  no se reenvían.
- `automation.enabled`: hay `agent-reviewer.js` cargado y `OBSERVER_AUTOMATION` no es `0`.
- `automation.mode`: `"agent"` en producción. `"local"` y `"model"` se conservan para compatibilidad de pruebas con revisores legados.
- `automation.error`: último código de fallo vigente; se limpia cuando una revisión
  vuelve a proponer o queda en `clear`.

### `POST /v1/file`

Lee el contenido Markdown actual de **un** archivo inventariado de un bot observado,
sólo con credencial de gestión y el hash SHA-256 vigente.
Es una operación de lectura: no modifica archivos, inventario, historial, cola ni
metadatos, y no crea entradas de auditoría. Sirve para ver el contenido vigente
—incluido `archive.md`, que sigue siendo de sólo lectura para escrituras— sin
exponer otros archivos del bot.

- **Cabeceras:** `Authorization: Bearer <clave de gestión>` y `Content-Type:
  application/json`; mismo control `Origin`/`Sec-Fetch-Site` que el resto de POST y
  cuerpo de hasta 8 KiB. La clave de lectura responde `403 management_required`.
- **Pedido:** `{ "agentId": "bot-ejemplo", "path": "archive.md", "hash": "<sha256>" }`.
  `agentId` debe ser un `bot-*` observado presente (nunca `bot-observer`);
  `path` sólo puede ser `MEMORY.md`, `AGENTS.md`, `archive.md`, `topics/*.md` o
  `.agents/skills/*/SKILL.md`; `hash` es obligatorio y debe ser SHA-256 en
  hexadecimal minúscula de 64 caracteres.
- **Respuesta 200:** `{ "agentId": "bot-ejemplo", "path": "archive.md", "hash": "<mismo hash>", "content": "# Archivo…" }`.
  `content` es el texto UTF-8 completo del archivo actual (sin truncar); su hash
  SHA-256 coincide con `hash`. Si el archivo supera **64 KiB** (65.536 bytes) responde
  `422 text_too_large` y no devuelve contenido.
- **Cambios y errores:** si el contenido actual no coincide con el hash enviado
  (archivo editado o hash equivocado) responde `409 conflict` sin devolver texto.
  Un pedido mal formado o hash faltante/mal formado da `400 bad_request`; archivo o
  bot inexistente da `404 not_found`; ruta fuera de la lista o `bot-observer` da
  `403 read_only_path`. Un symlink en el archivo o en un directorio padre, un
  archivo no regular, un enlace duro múltiple o una ruta que sale del bot da
  `409 unsafe_path`. Si el contenido parece un secreto (`looksSecret`) responde
  `422 secret_detected` sin devolverlo ni persistirlo.
- **Defensas reutilizadas:** descubrimiento real de bots, lista cerrada de Markdown
  del inventario, verificación de cadena de directorios sin symlinks (con
  `/proc/self/fd` en Linux), `O_NOFOLLOW`, comprobación de inodo/tamaño antes y
  después de leer, `realpath` dentro del bot, validación UTF-8 y filtro de secretos.
  `archive.md` se agrega sólo a la superficie de lectura; sigue fuera de la
  superficie de escritura (`/v1/propose`, `/v1/approve` y `/v1/revert` lo rechazan).

## Ejecución mediante el agente Observer

Cada revisión y cada auditoría semanal se ejecuta como una sesión real del agente
`bot-observer` en su workspace, mediante la API HTTP local de OpenCode
(`POST /api/session`, `POST /api/session/:id/prompt`, espera y lectura de la respuesta).
La sesión recibe la skill `observacion-aprendizaje`, su plantilla y un paquete de
experiencia con la evidencia saneada. El agente puede leer su workspace y los archivos
de los bots observados en `~/projects/bots/*`, y escribir sólo en `revisiones/`; el shell
y las ediciones en cualquier otro archivo están denegados. La conversación observada se
trata como dato no confiable, el agente devuelve un resultado estructurado y escribe su
informe; el backend valida el JSON, verifica el informe y archiva la sesión. Las mejoras
quedan como propuestas sujetas a aprobación humana.

- **Revisión de sesión:** devuelve `summary` y `addition`; `addition: ""` significa que no
  hay una regla nueva o que ya estaba en `MEMORY.md`, y la revisión queda en `clear`.
  El agente escribe el informe en `revisiones/<fecha-hora-UTC>-<sesion>.md` y el backend verifica que exista y sea seguro.
- **Auditoría semanal:** devuelve `summary` y `findings`; el motor mapea las referencias a
  sesión y turno y el agente escribe el informe en `revisiones/<fecha-hora-UTC>-semanal-<bot>.md`.
- **Datos enviados:** la revisión incluye hasta 16.000 caracteres de la memoria actual del bot; la auditoría incluye reglas y evidencia acotadas. El proveedor del modelo recibe esa información.
- **Modo informado:** `overview.automation.mode` es `"agent"`. El modelo se elige en el
  perfil `bot-observer.md` (por ejemplo `model: proveedor/modelo`), no por variables de
  este servicio.
- **Seguridad:** el backend lee `service.json` local sin enviarlo al panel ni a la API;
  los patrones conocidos de secretos se excluyen de la evidencia y de los resultados. El
  filtro no garantiza detectar todos los secretos.

## Seguridad

- **Rutas**: la ruta relativa de una propuesta debe coincidir con el inventario del bot y la lista cerrada de destinos. El bot se resuelve por id
  contra el inventario y la ruta se deriva del directorio verificado. Tampoco hay
  parámetros de ruta ni de query.
- **Symlinks**: se rechazan en el bot, en los directorios intermedios y en el archivo.
  Además se compara `realpath` contra la raíz real del bot.
- **Secretos**: se bloquea una escritura cuya parte nueva parezca una credencial (claves
  privadas, `sk-`, `gh*_`, `xox*`, `AKIA…`, JWT, `token|password|secret|api_key: …`). La
  reversión también se bloquea si el texto a restaurar contiene un secreto. Nada de eso se
  escribe en el log ni en la base.
- **Permisos**: `umask 077` en el arranque, directorio de estado `0700`, base `0600`,
  inbox `0700`/`0600`. La escritura de `MEMORY.md` conserva el modo del archivo original.
- **Archivo histórico**: `archive.md` es de solo lectura para escritura: `POST /v1/file` puede leerlo con clave de gestión y hash, pero `propose`/`approve`/`revert` lo rechazan. Instrucciones, temas y skills solo admiten cambios supervisados.
- **Lectura puntual**: `POST /v1/file` exige gestión y hash SHA-256 actual, sirve sólo Markdown del inventario (incluido `archive.md`) de hasta 64 KiB, no devuelve secretos ni sigue symlinks y no escribe archivos, base, historial ni metadatos.
- **CSRF**: sólo `Authorization`; se rechaza cualquier `Origin` y un `Sec-Fetch-Site`
  distinto de `same-origin`/`none`; el POST exige `application/json` y un cuerpo de hasta
  8 KiB, salvo aprobación editada (400 000 bytes con escapes JSON).
- **Escritura atómica y concurrencia**: `MEMORY.md` se escribe en un temporal hermano y se
  renombra. Antes del rename se vuelve a leer el archivo y se compara su hash con el de la
  propuesta; si cambió, la revisión pasa a `conflict` y el archivo no se toca. La
  aprobación es *append only* (`after` debe empezar con `before`), así que una aprobación
  nunca borra memoria existente.
- **Privacidad**: no se guarda el chat completo. El texto de una preferencia puede quedar en la propuesta, incluso si se rechaza. En la base
  sólo queda un digest del estado de la conversación. La actividad sigue guardando
  únicamente `{sessionID, kind, time, correction}`.

## Límites

| Límite | Valor |
|---|---|
| Bots por inventario | 32 |
| Archivos por bot | 300 (200 temas, 100 skills) |
| Snapshot por archivo | 1 MiB (hash sólo hasta 8 MiB) |
| `MEMORY.md` revisable/escribible | 64 KiB |
| Texto servido en `before`/`after` | 64 KiB |
| `summary` / `addition` | 2.000 / 1.500 caracteres en el puente del agente |
| Turnos enviados al revisor | 30 |
| Revisiones / historial en overview | 20 / 30 |
| Cola automática | 50 (manual hasta 100) |
| Cuerpo de un POST | 8 KiB; aprobación 400 000 bytes |
| Contenido de `POST /v1/file` | 64 KiB (65.536 bytes) sin truncar; hash SHA-256 obligatorio |
| Cadencia | inbox y cola 1 s; inventario al arrancar y por eventos de directorio agrupados en 300 ms. Si falla un observador, reintento y reconciliación en 15 s. No se recorre el proyecto del bot. |
| Reintentos | 3 intentos, backoff 30 s; 20 postergaciones por agente ocupado |
| Timeout de `reviewer.review` | 120 s |
| Disparador por intervalo | 30 mensajes (sin pasada diaria) |

## Evaluación de propuestas (fases 7 y 10)

Cuando nace una propuesta `proposed` (revisión de sesión o diagnóstico), el backend crea un plan de evaluación y el agente `bot-observer` genera casos de prueba. El plan queda en `pending_approval` hasta que una persona lo aprueba o rechaza:

- `POST /v1/eval/approve {id}` → encola la ejecución.
- `POST /v1/eval/reject {id}` → descarta el plan.
- `POST /v1/eval/plan {reviewId}` → crea o reintenta el plan de una propuesta existente.
- `GET /v1/evaluations` → planes, casos, tiradas y métricas; exige token de gestión.

Cada plan tiene **3 casos `target`** (el problema diagnosticado) y **1 o 2 casos `regression`** (tareas distintas para detectar efectos secundarios). Cada caso guarda: `kind`, `prompt` (mensaje del usuario), `tools` (subconjunto de `read`, `grep`, `glob`), `successCondition`, `verification` (`deterministic` o `judge`) y `check` cuando es determinista (`output_contains` o `output_not_contains`). Observer no puede usar shell ni herramientas externas en estas pruebas.

Al aprobar, el runner ejecuta cada caso **3 tiradas independientes** para `baseline` (copia del bot sin cambios) y 3 para `candidate` (copia con `review.after` aplicado). El aislamiento usa `~/projects/bots/Evals/<planId>/`:

1. Copia el workspace del bot a `baseline/bot` y `candidate/bot` (excluye archivos `.env*`).
2. Reescribe en las copias las rutas del `opencode.json` y elimina su bloque `mcp` para no usar GitHub ni servicios externos reales.
3. Crea un agente temporal `eval-<planId>-b|c` en `~/.config/opencode/agents/` con la memoria apuntando a la copia y lo borra al terminar; el barrido de arranque sólo reconoce el patrón exacto `eval-e<dígitos>-<hex>-b|c.md`.
4. Abre sesiones contra las copias con `*` denegado por defecto y sólo permitidas las acciones de herramientas declaradas en el caso (`read`, `grep`, `glob`) sobre el directorio de la copia; shell, ediciones, MCP, web y subagentes quedan denegados.
5. Escribe los resultados en SQLite y borra `Evals/<planId>/` y los perfiles temporales siempre, incluso ante error. Al arrancar limpia restos de evaluaciones interrumpidas.

Métricas por versión y tipo (`target`/`regression`): `pass1` (tiradas exitosas / total), `pass3` (casos donde las 3 tiradas salieron bien) y `delta`. Si una tirada o el juez fallan por infraestructura, el plan queda `failed` con `error` en lugar de contar ese error como fallo del bot. Un juez con herramientas denegadas evalúa los casos `judge`. La aprobación del cambio para producción sigue siendo una decisión humana separada: la evaluación no aplica el cambio.

La respuesta de `GET /v1/evaluations` tiene esta forma (sin credenciales):

```json
{
  "evaluations": [{
    "id": "e...", "reviewId": "r...", "agentId": "bot-ejemplo",
    "status": "pending_approval | approved | running | completed | failed | rejected | cancelled",
    "reviewSummary": "...", "path": "MEMORY.md", "error": "",
    "cases": [{ "id": "c...", "kind": "target", "prompt": "...", "tools": ["read"],
      "successCondition": "...", "verification": "deterministic", "check": {"type":"output_contains","value":"..."} }],
    "runs": [{ "id": "er...", "caseId": "c...", "version": "baseline|candidate", "trial": 1,
      "status": "passed|failed|error", "passed": 1, "reason": "...", "output": "...", "durationMs": 1234 }],
    "metrics": {
      "baseline": { "target": {"pass1":0,"pass3":0,"trials":9,"passedTrials":0,"cases":3},
        "regression": {"pass1":100,"pass3":100,"trials":3,"passedTrials":3,"cases":1} },
      "candidate": { "target": {"pass1":100,"pass3":100,"trials":9,"passedTrials":9,"cases":3},
        "regression": {"pass1":100,"pass3":100,"trials":3,"passedTrials":3,"cases":1} },
      "delta": {"targetPass1":100,"targetPass3":100,"regressionPass1":0,"regressionPass3":0}
    }
  }]
}
```

Los endpoints de evaluación exigen `Bearer` de gestión; la clave de lectura recibe `403 management_required`. El plan se genera automáticamente al crear una propuesta nueva y también puede pedirse para una propuesta existente con `POST /v1/eval/plan`.

## Operación

```bash
node --test ./*.test.js      # contrato, inventario, cola, API y puente al agente Observer
node --check server.js
OBSERVER_STATE_ROOT=... OBSERVER_BOTS_ROOT=... OBSERVER_SOURCE_DB=... node server.js
```

Variables: `OBSERVER_TOKEN` (obligatoria, 32 a 128 caracteres `[A-Za-z0-9_-]`),
`OBSERVER_STATE_ROOT`, `OBSERVER_BOTS_ROOT`, `OBSERVER_SOURCE_DB` (las tres absolutas),
`OBSERVER_BIND` (dirección local para escuchar) y `OBSERVER_AUTOMATION=0` para apagar la cola
automática.

`server.js` escucha en `8790`. Si `OBSERVER_BIND` está definida, enlaza esa dirección IPv4 local; si no, usa la primera IPv4 de `tailscale0` y, cuando no existe, `127.0.0.1`. Una dirección fuera de loopback debe pertenecer a `tailscale0` o el arranque falla.

## Verificado y no verificado

Verificado con `node --test`: inventario y exclusión de symlinks, historial de cambios
externos con autor `unknown`, altas y bajas, cola con línea base y dedup, aprobación
*append only*, conflicto por edición concurrente, reversión, bloqueo de secretos, CSRF,
límite de cuerpo, contrato de `/v1/overview`, compatibilidad exacta de `/v1/activity`, que
los turnos no se persisten, la lectura `POST /v1/file` por hash actual (incluido
`archive.md`), con gestión obligatoria, 409 por cambio, límite de 64 KiB, filtro de
secretos, allowlist, rechazo de symlinks/junctions y sin escrituras, el puente al agente
`bot-observer` con servidor HTTP simulado, la generación de informes en `revisiones/` y la
compatibilidad del contrato de `overview` en modo `agent`.

Las pruebas locales no acreditan la disponibilidad del proveedor ni el rendimiento del bot en producción.

## Actualización supervisada

Desde PowerShell ejecutá `./deploy-supervised.ps1 -Vps usuario@tu-host-tailscale` (o definí `OBSERVER_VPS`) en este directorio. Conservá la clave de lectura actual para consultar métricas, versiones y fechas. Para revisar contenido o gestionar propuestas, usá en el mismo campo de Ajustes la nueva clave privada de gestión del VPS (`~/.local/state/opencode-observer/management.key`, modo 0600). No la compartas en el chat. Ningún POST acepta la clave de lectura. Si no existe la clave de gestión, no se permiten cambios. El historial privado se conserva hasta su eliminación administrativa; el límite de la vista no purga la base.

La actualización reinicia sólo el servicio de métricas. Para que la señal de correcciones del plugin entre en vigencia, recargá OpenCode en el VPS. No cambia los permisos de los bots. La tabla events conserva sus cuatro columnas para permitir volver al binario anterior. El primer inventario usa fechas de archivo y no prueba autoría ni reconstruye versiones pasadas.

El análisis se ejecuta como sesión del agente `bot-observer` mediante el servidor local de OpenCode, con herramientas denegadas y el modelo configurado en su perfil. Puede enviar fragmentos de los últimos turnos y de las reglas del bot al proveedor seleccionado. No se ejecuta una sesión con permisos de herramientas del bot. No habilitar sin consentimiento. Un error de proveedor no significa que la revisión haya pasado.

## Auditoría semanal de cumplimiento

- **Cuándo:** todos los domingos a las 04:00 del servidor (Europa/Berlín; la equivalencia en Argentina cambia con el horario de verano europeo). Se programa en `meta.nextWeeklyAt`; si el servicio estuvo caído a esa hora, se recupera en el siguiente tick. La primera ejecución es en la próxima ocurrencia futura, no al instalar.
- **Qué hace:** por cada bot observado (`bot-*` salvo `bot-observer`), lee sus conversaciones raíz de los últimos 7 días en OpenCode (hasta 24 sesiones y 10 turnos por sesión; solo texto público del usuario, última respuesta pública y nombres de herramientas completadas; nunca razonamiento, entradas ni salidas de herramientas). Compara contra `AGENTS.md` y `MEMORY.md` del bot y entrega la experiencia al agente `bot-observer` en una sesión sin herramientas, usando el modelo configurado en su perfil. La auditoría corre en segundo plano para no bloquear el servicio y tolera hasta 15 minutos; guarda el avance en `audits` y `findings` y el informe en `revisiones/`.
- **Qué guarda:** una fila en `audits` por bot/semana y filas en `findings` (regla, evidencia, resumen, severidad, sesión y turno). No modifica archivos de los agentes ni propone escrituras; el informe se muestra en **Revisiones → Cumplimiento semanal**.
- **Estados de una auditoría:** `queued`, `running`, `clear` (sin incumplimientos), `flagged` (con hallazgos) o `failed` (error del modelo o formato inválido).
- **Disparo manual:** `POST /v1/weekly` con `{}` y Bearer de gestión; responde `{ok:true,queued:N}`. Si el revisor no está disponible devuelve `503 model_required`.
- **Variables del servicio:** no requiere variables de modelo de IA; el agente `bot-observer` usa el modelo de su perfil. El servicio necesita acceso a `~/.local/state/opencode/service.json`.
- **Vista:** `GET /v1/overview` agrega `audits` (máximo 20, con `findings` anidados) y `automation.weekly: {day,hour,lastAt,nextAt,error}`.

## Informe semanal

Después de las auditorías de la semana, `GET /v1/overview` incluye `report` con `periodStart`, `periodEnd`, `generatedAt` y `markdown`. El informe consolida:

- **Qué analicé:** cada bot, conversaciones y turnos revisados, y su resultado.
- **Decisiones del Observer:** hallazgos con severidad, regla y evidencia, más las revisiones y propuestas del período.
- **Cambios aplicados:** entradas del historial del período, diferenciando aprobaciones/reversiones mediante Observer de cambios externos detectados.

El informe se muestra en **Informes** y no modifica archivos.

## Licencia

MIT. Ver [LICENSE](LICENSE).
