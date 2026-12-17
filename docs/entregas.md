# Cómo entrega un alumno, y por qué no lo congela un proceso

Registro de las decisiones tomadas el 26/08/2026 y el 29/08/2026, con las
mediciones que las sostienen. Si estás por agregar un cron, una deadline en la
fila del assignment, o un tope de entregas, leé esto primero.

## La decisión

**El alumno indica un ref de su repositorio y confirma.** Eso resuelve el ref
contra GitHub y congela un SHA, que es el árbol que el docente corrige.

Nadie más escribe una entrega. No hay job, no hay cola, no hay cron, no hay nada
que corra sola al vencer una fecha. La regla es **no confirmó = no entregó**: el
alumno que pusheó y no apretó el botón queda como *Sin confirmar* en el
dashboard, con sus commits a la vista, y el docente decide qué hacer con eso.

## Qué hace el original, y por qué no se copia

El original **no tiene entrega del alumno**. Lo más parecido es
`assignment_repos.submission_sha`, que escribe `DeadlineJob#fetch_submission_sha`
(`app/jobs/deadline_job.rb:15`) con el HEAD de cuando el job despierta: el alumno
nunca declara nada, y la deadline no cierra nada — no bloquea pushes ni
invitaciones.

Ese job tiene tres agujeros conocidos: editar la deadline no cancela el job
viejo, un job perdido (Redis vacío, un deploy) no lo revive nadie, y el SHA
termina siendo el del momento en que el worker logró correr, no el del
vencimiento.

Lo que sí se porta literal es la vista del docente:
`SharedAssignmentRepoView#submission_sha_url` ya es `tree_url_for_sha(submission_sha)`
(`shared_assignment_repo_view.rb:65`).

## Por qué el alumno declara el SHA en vez de que lo lea el sistema

Porque **no se puede reconstruir con confianza qué tenía un repositorio en un
instante pasado**. Medido contra la API real el 25/08/2026, org
`concurrentes-fiuba`:

- **Las fechas de los commits son falsificables.** `GIT_COMMITTER_DATE` y
  `git commit --date` las escriben sin validación, y un rebase además las mueve
  solo. Demostrado creando un commit fechado en abril.
- **No existe forma de pedir "el último commit pusheado antes de X" en
  GraphQL.** `Commit.history` acepta sólo `after, before, first, last, path,
  author, since, until`, y `since`/`until` son `GitTimestamp` sobre la fecha del
  commit — la falsificable. `Commit.pushedDate`, que era exactamente eso, está
  deprecado (*"Removal on 2023-07-01 UTC"*), sigue en el schema y devuelve
  `null` en todos los commits reales. De fondo: git no guarda la hora de push,
  es un evento del servidor.
- **`Repository.pushedAt` es del repo entero, no de la rama default.** Medido:
  en `concurrentes-fiuba.github.io` valía 14:35:42 por un push del bot a
  `refs/heads/published`, mientras `main` se había pusheado 14:35:21.

Lo único que sabe la hora de servidor por rama es la Activity API
(`GET /repos/{owner}/{repo}/activity`, filtrable por `activity_type` y `ref`).
Un diseño anterior la usaba desde un cron diario para congelar el SHA de los que
no confirmaran; se descartó junto con el cron. Queda anotada acá como hecho
medido, no como plan.

## Qué es un checkpoint

**Un checkpoint es una entrega.** No es "una parte opcional de un TP": es la
cosa contra la cual se entrega.

De ahí la regla: **si un assignment no tiene checkpoints, no hay nada que
entregar**. Cero checkpoints es un estado legal y quiere decir que el docente
todavía no habilitó las entregas. No se autocrea uno al crear el assignment y no
hubo backfill de los que ya existían.

El caso que obligó a esta forma es concreto y conocido: **el TP2 va a tener
cuatro entregas —2A, 2B, 2C y 2D— cada una con su propia fecha**, sobre el mismo
repositorio. Por eso la deadline vive en el checkpoint y no en la fila del
assignment, que es donde la tenía el original (`deadlines`, una por assignment).
Un TP de una sola fecha no es un caso aparte: es un checkpoint solo.

Un checkpoint puede no tener fecha (`deadline_at` NULL), que es el TP habilitado
cuya fecha todavía no se decidió. Por eso el orden lo da `position` y no la
fecha.

## Qué hace una deadline

Dos cosas, y nada más:

1. decide **tarde / a tiempo**, comparando `submitted_at` con `deadline_at`;
2. avisa al alumno, antes de confirmar, que va a quedar marcada como tarde.

**No cierra nada.** Las entregas tardías se aceptan y se marcan `Tarde`
(decisión del 29/08/2026). Rechazar a las 23:50 es irreversible para el alumno;
una entrega tardía visible el docente la ignora si quiere, y la cátedra se queda
con el dato de que el trabajo existía.

Lo que cierra las entregas son dos palancas independientes: **poner el
assignment en Inactive** (la que ya existía, documentada en
`edicion-y-borrado-de-assignments.md`, y también la semántica del original,
donde la deadline tampoco bloqueaba nada) o **cerrar el checkpoint puntual**
(`checkpoints.closed_at`, agregado 2026-09-06 — ver grading-runs-plan). La
segunda es más granular: frena confirmaciones de esa entrega sin tocar el
resto del assignment, y además es lo que habilita
`POST /api/grading/lease` a ofrecer su submission vigente — sin cerrar, no
hay corrección automática aunque el checkpoint tenga `autograder_id`. Se
setea a mano desde un checkbox reversible en la pantalla de edición, nunca
por un timer.

## Extensión por alumno

Una entrega cerrada se puede reabrir para **un solo repositorio**: el menú ⋯
al final de la fila del alumno, en el dashboard del docente, con la entrega
cerrada abierta en su pestaña → "Extender entrega", eligiendo **hasta
cuándo**; la fila pasa a decir "Extendida hasta <fecha>" y el mismo menú
ofrece "Cambiar fecha de la extensión" y "Revocar extensión"
(`submission_exemptions`, agregado 2026-09-22, en la UI desde 2026-09-23).
Es el port del "Extend deadline" del sitio vivo — un menú "Actions:" a la
derecha de "Repository", según la captura de GitHub Docs ("Extending an
assignment's deadline for an individual or group") — que exime a un equipo
del *cutoff* (el corte que le saca el permiso de push). Acá lo que corta es
`closed_at`, así que la exención es de eso.

- **Tiene fecha de fin obligatoria** (`submission_exemptions.expires_at`,
  agregada 2026-11-16). Es una divergencia: la del sitio vivo no tiene fecha
  y dura hasta que se la revoca, y así estuvo portada hasta esa fecha. Se
  cambió por un caso real: en TP1 un alumno reentregó con la extensión, nadie
  la revocó, y durante dos meses el lease salteó su entrega mientras él veía
  "pendiente". Con fecha, cuando termina el repositorio vuelve a quedar bajo
  el cierre sin que nadie haga nada. No hace falta ningún job: cada lectura
  compara `expires_at` con el reloj (`activeExemption` en
  `lib/data/assignment-kind.ts`). La migración 0023 puso a las extensiones
  vigentes a vencer en el momento de aplicarse.
- La fecha se elige en hora argentina, igual que la deadline, tiene que ser
  futura y no puede pasar de **60 días** (`MAX_EXEMPTION_DAYS`): sin tope, un
  año mal tipeado era otra vez la extensión sin fin.
- "Cambiar fecha de la extensión" solo mueve `expires_at` y conserva quién la
  otorgó y cuándo. Si mientras el docente tenía la pantalla abierta la
  extensión venció o la revocaron, se rechaza en vez de otorgar una nueva,
  que reabriría una entrega que el corrector quizás ya tomó. Una vencida o
  revocada se vuelve a extender desde "Extender entrega", sobre la misma fila.
- El lease vuelve a mirar el cierre y la extensión con la fila bloqueada,
  justo antes de crear la corrida: las llamadas a GitHub del medio tardan
  cientos de milisegundos, y extender o reabrir en ese intervalo tiene que
  ganar.
- El alumno ve hasta cuándo tiene: "El docente te extendió esta entrega hasta
  el …".
- **Solo levanta el cierre de la entrega.** Si el assignment está Inactive o
  el classroom archivado, la exención no alcanza.
- **No toca "Tarde"**, que se sigue midiendo contra `deadline_at`. Una
  entrega extendida confirmada después de la deadline queda marcada, igual
  que el "Late" del sitio vivo.
- **El lease no ofrece el repositorio mientras la exención esté vigente**,
  porque el alumno todavía puede cambiar lo que se corrige. Cuando vence, o
  si se la revoca antes, la entrega vigente (la última fila, como siempre)
  queda elegible sin que el docente vuelva a cerrar nada. Si el worker ya había corregido la entrega
  anterior, esa corrida queda colgada de esa fila.
- **Reabrir la entrega revoca sus extensiones.** Con la entrega abierta ya no
  hay nada de qué eximir, y el dashboard no las muestra; si quedaran activas,
  volverían solas al cerrar de nuevo, dejando a esos alumnos confirmando y
  fuera del lease sin que nadie lo vea.
- Revocar setea `revoked_at` en vez de borrar, así una entrega confirmada
  después del cierre conserva el motivo por el que existe. Una extensión que
  venció sola queda con `revoked_at` en null: revocar es el docente
  cortándola antes.

## Justificar una entrega tardía

El docente puede aceptar una entrega tardía como si hubiera llegado a tiempo,
y tiene que escribir por qué (`late_submission_justifications`, agregado
2026-10-03). Se hace desde el menú ⋯ de la fila del alumno, que ofrece
"Justificar entrega tardía" cuando la entrega vigente es tardía, o desde el
detalle de cualquier entrega tardía. La fila pasa a decir **"Tarde ·
justificada"**, con el motivo en el tooltip, y deja de contar como tarde en
el filtro. Ni el original ni el sitio vivo tienen algo así: su "Late" es una
lectura directa de la deadline.

- **Se justifica una fila de `submissions`, un SHA**, no el par (repo,
  checkpoint). Si el alumno reentrega después, la entrega nueva vuelve a
  figurar como tarde: el docente justificó *esa* versión, no le dio permiso
  para cualquiera que venga. Con append-only no hace falta código para eso.
- **"Tarde" sigue siendo cierto.** `late` se sigue calculando contra
  `deadline_at` y aparece `lateJustified` al lado. Por ahora es solo
  informativo; cuando la tardanza cuente para la nota, esa regla lee
  `late && !lateJustified`. Si la deadline se corre y la entrega deja de ser
  tardía, la justificación queda guardada pero no justifica nada.
- **El motivo es obligatorio y solo lo ven los docentes**, porque puede
  incluir cosas personales del alumno ("estuvo internado"). El alumno ve la
  etiqueta "Tarde · justificada" y nada más: el motivo no está en lo que
  `findSubmissionPanels` le devuelve.
- **Quitarla setea `revoked_at` y `revoked_by_user_id`, y volver a
  justificar inserta una fila nueva.** En eso se aparta de la extensión, que
  reactiva su fila: acá la fila lleva un motivo, y pisarla borraría el
  anterior. El índice único es parcial (`where revoked_at is null`), así que
  hay una sola justificación vigente por entrega, y el detalle muestra las
  que se quitaron, con quién las escribió y quién las quitó.
- El motivo no se edita. Para cambiarlo se quita la justificación y se pone
  otra, y queda registrado.
- Se puede justificar con la entrega cerrada y con el assignment Inactive,
  que es justamente cuando suele hacer falta. Solo un classroom archivado lo
  rechaza, como pasa con todas las escrituras.

## Append-only

**Reentregar es una fila nueva, nunca un `UPDATE`.** No hay índice único por
(repo, checkpoint): la entrega vigente es la última fila, y el `id` serial es lo
que desempata — no `submitted_at`, que puede empatar.

El argumento no es la auditoría, es este: **con deadline por entrega, una
reentrega tardía pisaría la entrega que estaba a tiempo**. Con append-only "lo
que hay que corregir" es una consulta —*la última con `submitted_at <=
deadline`*— y el docente decide si mira esa o la tardía. Es la diferencia entre
poder tener política de entregas tarde y no poder.

Consecuencias:

- **No se copia el "activar una entrega anterior" de Gradescope.** Si el alumno
  quiere una versión vieja, la reentrega: queda registrado que la eligió *en ese
  momento*, que es más honesto que resucitar una fila.
- **El alumno no borra entregas.** Ni existe la operación, igual que allá.
- **Mismo SHA que la última = no-op.** Confirmar dos veces lo mismo no es una
  entrega nueva; es lo que cubre el doble click, y hace innecesario el índice
  único que el diseño inicial quería.
- Una fila son 40 bytes de SHA. ~100 alumnos × 4 entregas × un puñado de
  confirmaciones no es un problema de tamaño.

## Resolver el ref

El alumno puede escribir cualquier cosa que git resuelva **del lado del
servidor**, que es lo que acepta `object(expression:)` de GraphQL. Medido el
29/08/2026 contra la org real, ~380 ms por consulta:

| lo que escribe | resultado |
|---|---|
| `main` (rama default) | resuelve |
| SHA completo (40) | resuelve |
| SHA abreviado (7) | resuelve |
| `main~1` | resuelve al commit anterior |
| `main@{1}` | **también resuelve** — GitHub lo interpreta del lado del servidor, al contrario de lo que suponía este documento |
| rama inexistente | `null`, y no se escribe nada |
| tag liviano | resuelve |
| tag anotado | resuelve **sólo** por el `... on Tag` que desenvuelve el `target` |

El tag anotado no es hipotético: sin desenvolverlo, `object` devuelve un `Tag` y
no un `Commit`, y la entrega se caería. Verificado contra `nodejs/node` y
`git/git`, cuyos tags son anotados (`git-type=tag`), y contra los tags de la
propia org, que son livianos.

Y tampoco es hipotético que los alumnos entreguen por tag: en `fiubaTA050-labs`
varios repos del TP1 de 2026a ya tienen un tag llamado **`Entrega`**, puesto por
los alumnos sin que ninguna herramienta se lo pidiera.

Se guarda lo que el alumno tipeó (`ref`) **y** el SHA resuelto (`sha`). El SHA
es lo inmutable, lo que se corrige; el `ref` es evidencia de intención cuando
viene a reclamar.

**Agujero conocido y aceptado**: GitHub resuelve OIDs de toda la red de forks,
así que un SHA de un fork del repositorio del alumno valida. Chequearlo exacto
es caro y el riesgo es bajo — los repos se generan con
`POST /repos/.../generate`, que no comparte red de objetos con el starter.
Documentado en vez de tapado mal.

Después de resolver hay **una segunda llamada, sólo acá**:
`GET /repos/{owner}/{repo}/compare/{default}...{sha}`, para poder avisar "ojo,
ese commit no está en la rama default". Es **advertencia, no rechazo**: entregar
un tag fuera de la rama default es legítimo. Y es una llamada por confirmación,
no por render, así que no toca la regla de `AGENTS.md` sobre 1N — esa regla es
sobre la latencia del request del docente.

## Por qué un SHA vale como evidencia

Un alumno **puede** sacar un commit de la rama (`reset --hard` +
`push --force`; el port no usa branch protection), pero **no puede borrarlo de
GitHub**: el objeto queda alcanzable por SHA.

Medido sobre un force-push real de un alumno en
`concurrentes-fiuba/2026-1c-tp-fmr`, del 08/06/2026, `before` `ed1150f9` →
`after` `c351ca73`: el commit desplazado seguía devolviéndose por la API el
25/08/2026, **2,5 meses después**, con mensaje y fecha intactos. El link a
`/tree/<sha>` sigue abriendo el árbol entregado aunque el alumno reescriba la
rama.

Salvedades: no es garantía eterna (GitHub recolecta objetos inalcanzables), y
**borrar el repositorio entero sí destruye todo** — eso el port ya lo trata como
repo inalcanzable.

**Limitación conocida: guardamos un puntero, no los bytes.** Gradescope se copia
el código; acá se guarda un SHA. Paridad real sería archivar un tarball por
entrega: otra feature y otro costo, deliberadamente fuera de alcance.

## Cooldown sí, tope de entregas no

**No hay tope de entregas.** Acá una confirmación es una query GraphQL y un
INSERT, y la corrección es humana sobre un commit: no hay autograder que tantear
ni cómputo que proteger. Un tope no compra nada y sí genera "profe, me quedé sin
intentos" a las 23:50. El que reentrega ocho veces está trabajando, no atacando.

Es lo que hacen los productos de referencia, mirados el 26/08/2026: Gradescope
no tiene campo de máximo para programming assignments —le pasa
`previous_submissions` al autograder y le dice al docente que se programe el
límite ahí—, y Autolab, que sí tiene `max_submissions`, admite `-1 = ilimitado`
y ofrece descontar puntos en vez de cortar. El patrón es claro: el que limita,
limita porque cada entrega dispara **corrección automática**. Acá no hay.

**Pero sí hay cooldown**, y protege un recurso compartido real: el **rate limit
de la instalación de GitHub**, medido en `x-ratelimit-limit: 12500` por hora
**para toda la instalación**, el mismo presupuesto que gastan los dashboards de
todos los docentes. Cada confirmación son 1-2 llamadas, así que mil
confirmaciones se comen hasta dos mil justo en la semana de entrega. El alumno
con un script no se rompe el pie a sí mismo: se lo rompe a la cátedra.

**El dedupe no lo cubre**: si el script commitea antes de cada confirmación son
mil SHAs distintos y pasan todos. Por eso el freno es un cooldown por (repo,
checkpoint), resuelto con una consulta sobre la misma tabla que ya estamos
escribiendo, sin infraestructura nueva.

**La condición que lo cambiaría**: si algún día hay autograding, o la entrega
pasa a costar cómputo, ahí un tope tiene sentido, y la forma a copiar es la de
Autolab —tope configurable o penalización por versión— y no un número arbitrario
puesto hoy.

## Dónde vive la pantalla del alumno

En `/assignment-invitations/[key]/setup`, debajo de la tarjeta del repositorio,
y no en una ruta nueva. **Es la única pantalla del alumno** y el link de
invitación es lo que tiene guardado: cero rutas nuevas, cero superficie de auth
nueva.

En las grupales es `/group-assignment-invitations/[key]/setup`, por la misma
razón.

## Trabajos prácticos grupales

Decidido el 23/10/2026. **Una entrega grupal es una entrega del repositorio
del equipo**, con las mismas reglas que la individual: checkpoints, tarde a
tiempo, cierre, extensión, justificación, devolución y corrección automática.

- **Confirma cualquier integrante, por todo el equipo.** El panel dice
  **quién** confirmó cada versión, y el segundo integrante que confirma agrega
  una fila por encima de la del primero, con el nombre del anterior a la vista
  antes de apretar ("Reemplaza la que confirmó @…"). Sin lock: es una
  corrección deliberada, no una carrera como la creación del repositorio, y con
  append-only nadie pierde lo que había. Vale la última.
- **La declaración de uso de IA la escribe quien confirma, en nombre del
  equipo.** Una por confirmación, como en la individual. Se descartó pedirle
  una a cada integrante: separaba la declaración de la entrega y agregaba un
  estado más al dashboard ("faltan declaraciones") sin que nadie lo pidiera.
- **El cooldown es del repositorio**, así que lo comparten los integrantes:
  protege el rate limit, que no distingue quién apretó.
- **La entrega es del repositorio, no de los integrantes del momento.** Si el
  docente mueve a un alumno de equipo después de una entrega, la entrega se
  queda con el repositorio. No se guarda una foto de quiénes eran.
- **La autorización es la pertenencia al equipo** (`groups_users`): un alumno
  de otro equipo, o sin equipo, no lee ni escribe la entrega.
- **Hasta que se abre la primera entrega, el dashboard grupal sigue leyendo
  commits.** Había TPs grupales corriendo antes de que existieran sus
  entregas, y pasar a todos los equipos con commits a "Sin confirmar" —algo
  que todavía nadie puede hacer— se leería como que el curso dejó de entregar.
  Con una entrega abierta, el dashboard pasa a confirmaciones, como el
  individual.
- **Esquema.** `checkpoints` lleva `assignment_id` o `group_assignment_id`, y
  `submissions` y `submission_exemptions` llevan `assignment_repo_id` o
  `group_assignment_repo_id`, exactamente uno, con un CHECK. Es la `deadlines`
  polimórfica del original (`assignment_type` + `assignment_id`) con dos claves
  foráneas reales. Que el repositorio y el checkpoint sean del mismo trabajo
  práctico no lo puede exigir ninguna clave foránea; lo garantiza la capa de
  datos, que lee los dos de una misma consulta sobre ese trabajo práctico, y
  no un trigger, porque la base no lleva funciones ni triggers. Lo que cuelga de una
  entrega —justificación, devolución, `grading_runs`— apunta a
  `submissions.id` y no cambió. Se descartaron tablas
  `group_*` aparte: había que duplicar también todo lo que cuelga de una
  entrega.

## Resultados de la corrección automática para el alumno

Se muestran en la misma pantalla, debajo de la entrega vigente
(`studentGradingView` en `lib/data/submissions.ts`). Solo se muestra la
corrección de la **entrega vigente**. Las anteriores no llevan resultado.

**Las reglas son las de Gradescope**, que es el formato que ya escribe el
autograder (`results.json`, ver
[la spec](https://gradescope-autograders.readthedocs.io/en/latest/specs/)).
Cada test trae una `visibility`:

| `visibility` | Acá |
|---|---|
| `visible` | Se ve siempre |
| `after_due_date` | Se ve cuando vence la entrega o cuando se cierra |
| `after_published` | Se ve cuando el docente tilda "Publicar resultados" en la entrega (`checkpoints.results_published_at`), que es el "Publish Grades" de Gradescope |
| `hidden` | No se ve nunca |

Como Gradescope, si queda algún test sin mostrar **no se muestra el puntaje
total**. La salida del container, que es el stdout de Gradescope, nunca llega
a este servidor: queda en el worker. Si el worker falla (`failed`), el alumno
ve un aviso fijo y no la salida, porque la falla no es suya.

**Divergencia: un test sin `visibility` se trata como `after_published`**, no
como `visible`. La salida general (el log de build) sigue la misma regla,
porque todavía no guardamos una `visibility` general. En Gradescope el alumno
espera el resultado de lo que acaba de subir. Acá la corrección recién arranca
cuando se cierra la entrega, así que nadie está esperando y hay tiempo de
revisar antes. TP1 mostró por qué hace falta esa revisión. En la corrida del
21/09/2026, 78 de 80 entregas sacaron 100. De los dos ceros, uno era el repo
de prueba de la cátedra y el otro era una entrega correcta: importaba
`google/protobuf/empty.proto` y la imagen del autograder instala
`protobuf-compiler` sin `libprotobuf-dev`, así que el ".proto" no compilaba
ahí. Publicada sin revisar, esa entrega le habría dicho "el proyecto no
compila, 0" a un alumno que no tenía nada que corregir.

La salida que se le muestra al alumno es solo el final de cada texto, hasta
16.000 caracteres (`STUDENT_OUTPUT_MAX_CHARS`). El runner guarda hasta 256 KB
por test, y el error de `go test` queda al final. En TP1 la salida más larga
fue de 33 KB, y el promedio de 1 KB.

## Devolución al alumno

El docente puede dejarle al alumno un texto sobre su entrega
(`submission_feedbacks`, agregado 2026-10-04). Se escribe en el último bloque
del detalle de la entrega, al que se llega desde el ⋯ de la fila del alumno
("Escribir devolución" / "Ver devolución") o desde "Ver entregas anteriores".
El alumno la lee en su pantalla, debajo de la corrección automática, bajo
"Devolución de la cátedra".

Lo que hay en el original y en el sitio vivo es otra cosa: el Rails archivado
no tiene nada y manda a comentar en GitHub, y el sitio vivo crea un pull request
"Feedback" en cada repositorio para comentar líneas. Esto es la devolución
general. Para comentar líneas, sigue estando el commit en GitHub, y el texto
acepta links: un permalink a `blob/<sha>/archivo#L88-L102` se puede clickear.

- **Se escribe sobre una fila de `submissions`, un SHA**, como la
  justificación. Si el alumno reentrega, la entrega nueva arranca sin
  devolución y la anterior conserva la suya. El alumno ve la más nueva entre
  todas sus versiones de esa entrega, no solo la de la vigente. Si es de una
  anterior, dice sobre qué SHA es: el que reentrega para corregir lo que le
  marcaron la sigue teniendo a la vista.
- **El alumno la ve recién cuando se publica la entrega**, con el mismo
  "Publicar" (`checkpoints.results_published_at`) que libera la corrección
  automática. Es el "Publish Grades" de Gradescope, que libera puntajes y
  comentarios juntos. Así se escriben las devoluciones de todo el curso durante
  varios días y nadie ve una a medias, ni la suya antes que los demás. La contra
  es que no se puede liberar la de un solo alumno. Con la entrega ya publicada,
  lo que se guarda se ve en el momento, y el bloque lo avisa antes de guardar.
  Lo que no está publicado no sale del servidor.
- **El alumno ve quién la escribió**, el @login, así sabe a quién preguntarle.
  Con la entrega colapsada, el resumen dice "Con devolución" para que no pase
  desapercibida.
- **Cada vez que se guarda se agrega una versión.** La vigente es la última, y
  guardar el texto vacío la quita (una versión con `body` nulo). Nada se pisa:
  lo que el alumno leyó queda en el detalle, en "Ver versiones anteriores".
- **Dos docentes no se pisan.** El form manda la versión que estaba editando.
  Si otro docente guardó en el medio, se rechaza y muestra lo que guardó el
  otro. Volver a guardar lo reemplaza, ya a sabiendas. Los índices únicos sobre
  `replaces_id` sostienen eso también para dos guardados simultáneos. Guardar
  lo mismo que ya está es un no-op, que es lo que cubre el doble click.
- Texto plano con saltos de línea, hasta 10.000 caracteres. Sin Markdown.
- **La de un ayudante espera la aprobación de un profesor** (agregado
  2026-11-11). Lo que guarda un ayudante queda con `needs_approval`, y el
  alumno no la lee hasta que un profesor la aprueba
  (`submission_feedback_approvals`), aunque la entrega ya esté publicada.
  Mientras tanto lee la versión anterior, si había. Publicar sigue siendo por
  entrega y del profesor: la del ayudante se ve cuando se cumplen las dos. El
  dashboard marca la fila con "Devolución sin aprobar". Ver
  `docs/teaching-assistants.md`.
- Se puede escribir con la entrega abierta o cerrada y con el trabajo práctico
  Inactive. Solo un classroom archivado lo rechaza.

## Export de notas

La referencia de estas rutas para scripts (statuses, esquemas JSON y columnas
del CSV) está en `docs/openapi.json`, con la del worker de corrección; los
tests la contrastan contra las respuestas reales. Esta sección explica qué
significa cada dato.

`/classrooms/<slug>/assignments/<a>/grades.csv` y
`/classrooms/<slug>/group-assignments/<a>/grades.csv`, con el botón
"Descargar notas" en el dashboard. Sirven para armar la planilla de la cátedra;
el sistema no calcula ninguna nota final.

Formato largo: **una fila por alumno × entrega**. En un TP grupal cada
integrante repite la entrega de su equipo, y un alumno sin equipo sale sin
entrega. Un alumno sin entrega también es una fila, con esas columnas vacías, y
un TP sin entregas da una fila por alumno: el archivo es siempre el roster
entero.

| columna | qué es |
|---|---|
| `roster_identifier`, `github_username`, `group_name`, `student_repository_url` | el alumno, su equipo (vacío si es individual) y el repo por el que entrega. `roster_identifier` es la línea del roster **tal cual la cargó la cátedra**, no solo el padrón: en 2026b, `padrón<TAB o espacio>NOMBRE`. El roster no guarda el padrón aparte, así que el export no lo separa: quien lo necesite toma los dígitos iniciales |
| `checkpoint` | el título de la entrega, vacío en la entrega sin nombre |
| `deadline_at`, `closed_at` | la deadline, y el cierre a mano del docente |
| `submitted_at`, `sha` | la entrega vigente: la última confirmada |
| `days_late` | `submitted_at − deadline_at` en días, **sin redondear** (hasta diez decimales); 0 si llegó a término o no hay deadline. Toda entrega "Tarde" da más de 0. Cómo redondearlo es parte de la política de tardanza y lo decide la planilla. **Se mide contra la deadline, nunca contra `closed_at`** |
| `late_justified` | la tardanza está justificada ("Tarde · justificada") |
| `extension_until` | hasta cuándo vale la extensión activa, si hay |
| `autograder_status` | `succeeded`, `failed` (falló el worker, no el alumno), `leased`, `pending`, o vacío si la entrega no tiene autograder |
| `score`, `max_score`, `tests_passed`, `tests_total` | de la corrida `succeeded`; `max_score` es la suma de los `max_score` de los tests |
| `results_published`, `has_feedback` | si se publicaron los resultados de la entrega, y si la entrega tiene devolución escrita |

Las fechas van en ISO 8601 con `-03:00`, los números con punto decimal y los
booleanos como `true`/`false`.

Lo baja el profesor desde el navegador, o un script con
`Authorization: Bearer <key>` y una API key con el scope `grades`. La key lee
lo que enseña su dueño y nada más: no tiene token de GitHub ni rol de ayudante.
Una key a la que le falta el scope recibe un 401, y una cuyo dueño no da clases
en ese classroom recibe un 404. Un pedido sin header ni sesión recibe un 401 en las rutas
bajo `/api/`, y una redirección a la portada en `grades.csv`, que se abre
desde el navegador.

Un script arranca por `GET /api/classrooms`, que lista los classrooms donde
el dueño de la key es profesor (`slug`, `title`, `archived`, `created_at`, del
más nuevo al más viejo; sin los borrados) con la URL del listado de TPs de cada
uno. Ese listado, `GET /api/classrooms/<slug>/assignments`, tiene los
mismos dos accesos. Devuelve un JSON con todos los TPs vivos del classroom, de
los dos tipos y en orden de creación. De cada TP trae `kind` (`individual` o
`group`), `slug`, `title`, `active`, `grouping` y `max_members` (en los
grupales), la URL de su `grades.csv` y sus entregas: `title`, `deadline_at`,
`closed_at`, `autograder_id` y `results_published_at`.

La política de tardanza de la cátedra (los días gratis por alumno o por
grupo, el 50% y el umbral de abandono) **se calcula en la planilla, no
acá**. El export da los datos que la política necesita: `days_late` por
entrega, `late_justified`, el padrón como clave entre TPs y el equipo como
clave del pozo grupal.
