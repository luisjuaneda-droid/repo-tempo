# Exportación de Tempo (formato versión 1)

Es el único punto de contacto entre Tempo y la parte económica, que vive fuera de Tempo. Tempo no
guarda importes, tarifas, costes, empresas ni emails, así que la exportación tampoco los tiene.

- **Dónde**: Configuración › Exportación (solo Admin). Ruta: `/config/exportacion.xlsx`.
- **Qué trae**: todo el histórico, cada vez. Quien lo importa sustituye lo que tenía por lo nuevo.
- **Claves para cruzar**: `usuario` (personas) y `codigo` (proyectos). Los nombres pueden cambiar.
- **Unidades**: horas en horas decimales; MD = horas ÷ `horas_por_md` del proyecto; fechas como
  texto `AAAA-MM-DD`; sí/no como texto.
- **Cambios de formato**: si cambia una hoja o una columna, se sube `VERSION_EXPORTACION` en
  `src/servicios/exportacion.ts` y se actualiza este documento. Quien lo lea debe comprobar la versión
  en la hoja `info`.

## Hojas

### info

| clave | valor |
|---|---|
| formato | `tempo-exportacion` |
| version | número de versión del formato (hoy, 1) |
| generado | fecha y hora de la descarga (UTC) |
| desde / hasta | primer día con datos y hoy |
| dias | días que cubre |
| unidades, claves | recordatorio de lo de arriba |

### personas

Una fila por persona (también las dadas de baja).

| columna | |
|---|---|
| usuario | clave: `nombre.apellido` |
| nombre | nombre y apellidos |
| oficina | oficina actual (decide los festivos) |
| squads | squads actuales, separados por `; ` |
| rol | `normal`, `lead` o `manager` |
| imputa | `sí` / `no` (quien no imputa no tiene horas exigibles) |
| alta, baja | fechas; baja vacía = en activo |

### proyectos

| columna | |
|---|---|
| codigo | clave: `PRJ-…` (lo pone Tempo y no cambia) |
| nombre, cliente | |
| estado | Planificación, Listo para iniciar, En curso, En pausa, Cerrado o Cancelado |
| inicio, fin | fechas previstas |
| horas_por_md | H del proyecto (para pasar horas a MD) |
| transversal | `sí` en el trabajo transversal interno (reuniones, formación) |
| squads | squads vinculados, separados por `; ` |
| responsable | usuario del Manager responsable |

### lineas

El seguimiento de cada línea **a hoy**. Un proyecto tiene una o varias líneas.

| columna | |
|---|---|
| proyecto, linea | código del proyecto y nombre de la línea |
| modalidad | `entregable` o `bolsa` |
| activa | `sí` / `no` |
| planned_md | MD contratados de la versión vigente del presupuesto |
| estimacion_interna_md | estimación interna de la versión vigente |
| consumido_h, consumido_md | horas imputadas + ajustes |
| avance_pct, avance_fecha | último % done (entregables) y su fecha |
| desvio_md | desvío acumulado aprobado |
| actual_md | consumido + desvío |
| remaining_md | planned − actual |

### horas

Cada imputación.

| columna | |
|---|---|
| fecha, usuario, proyecto, linea | |
| fase, actividad, perfil | nombres del catálogo (vacío = sin clasificar) |
| horas | |

### ajustes

Correcciones de horas hechas por un Manager, con signo.

| columna | |
|---|---|
| fecha, proyecto, linea | |
| tipo | `correccion`, `traslado`, `reparto`, `sin_registro` o `saldo_inicial` (horas de antes de Tempo) |
| horas | con signo |
| usuario | persona, si se conoce |

El consumido de una línea es la suma de sus `horas` más la de sus `ajustes`.

### ausencias

| columna | |
|---|---|
| fecha, usuario | |
| tipo | `vacaciones`, `ausencia_legal` o `justificada` (sin motivo) |
| horas | vacío si es día completo |
| dia_completo | `sí` / `no` |

### avances

Historial del % de avance de los entregables.

| columna | |
|---|---|
| fecha, proyecto, linea | |
| pct | % done |
| estado | `pendiente`, `validado` o `rechazado` (un rechazado no cuenta) |
| autor, validado_por | usuarios |

### desvios

Desvíos aprobados (los descartados no salen).

| columna | |
|---|---|
| fecha, proyecto, linea | |
| md | con signo |
| tipo | `propuesta` (aplicada desde un avance validado) o `manual` |

### capacidad

Por persona y mes, desde su alta (o el primer dato) hasta hoy. Sirve para el burn rate.

| columna | |
|---|---|
| usuario, mes | mes como `AAAA-MM` |
| horas_jornada | horas de su jornada sin fines de semana ni festivos |
| horas_ausencia | vacaciones y ausencias |
| horas_objetivo | horas exigibles (jornada − ausencias; 0 si no imputa) |
| horas_imputadas | horas registradas |

El mes en curso cuenta hasta hoy.
