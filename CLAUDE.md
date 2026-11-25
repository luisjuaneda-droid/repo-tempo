# CLAUDE.md

Tempo: registro de horas que se publica. Arranque, acceso y estructura en `README.md`; formato de la
exportación en `docs/exportacion.md`.

## Regla obligatoria: nada sensible en Tempo

Tempo no guarda ni muestra importes, tarifas, costes, márgenes, ventas, oportunidades, la empresa de
cada persona, emails, motivos de ausencias ni la marca de nadie. La parte económica vive fuera y solo
recibe la exportación. `test/sin-datos-sensibles.test.ts` lo vigila: si falla, se quita lo sensible,
no se cambia la prueba. Lo que necesite la parte económica se añade a la exportación (subiendo
`VERSION_EXPORTACION` y actualizando `docs/exportacion.md`), nunca al revés.

## Regla obligatoria: la Ayuda siempre al día

La ayuda (`src/paginas/ayuda.ts`, ruta `/ayuda`) explica cada parte de la aplicación según el rol del
usuario. **Cualquier cambio de funcionalidad, pantallas, permisos, cálculos, reglas o textos visibles
debe actualizar la ayuda en el mismo cambio.** Si hay dudas sobre cómo explicarlo o sobre el
comportamiento esperado, pregunta antes de dar el trabajo por terminado. Menciona en el resumen final
qué se ha cambiado en la ayuda.

## Convenciones

- Node 24 sin dependencias de ejecución: `node:http`, `node:sqlite`, TypeScript sin compilar.
- Permisos siempre en el servidor (`src/auth.ts`).
- Sin JavaScript en línea (`onclick`, `javascript:`): la política de seguridad lo bloquea; va en
  `public/app.js`.
- El modo demo solo con `TEMPO_DEMO=1`; nunca se activa desde la aplicación.
- Modo réplica (Vercel, `src/db.ts`): toda escritura va dentro de una petición o de `enUnidad()`, y
  todo lo que se guarde en memoria a partir de los datos se vacía con `alCambiarDatos()`. Nada de
  estado de seguridad en memoria (p. ej. intentos fallidos): va a la base. `npm test` repite las
  pruebas de extremo a extremo en modo réplica.
- Si cambia `src/schema.sql`, cópialo también a `repo-eyverhour/tempo/schema.sql` (lo usa
  `npm run exportar-a-tempo` allí).
- Duraciones en milihoras (enteros), fechas `YYYY-MM-DD` en Europe/Madrid.
- Todo cambio de datos se registra con `auditar()`.
- Textos de la interfaz en español.
- `npm test` y `npx tsc --noEmit` deben pasar.
