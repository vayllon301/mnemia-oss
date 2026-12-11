# Mnemia OSS: guía para agentes

Núcleo abierto de Mnemia: repetición espaciada conectada a tu IA por MCP.
La IA propone ideas desde la conversación, la persona acepta o descarta cada
una, y el planificador decide cuándo repasarlas.

## Paquetes

| Paquete | Qué es |
| --- | --- |
| `packages/format` (`@mnemia/format`) | Esquemas Zod de `Notebook`, `Idea`, `Card`, `Review` y el archivo portable `mnemia.collection` |
| `packages/scheduler` (`@mnemia/scheduler`) | FSRS (ts-fsrs) por idea + capa de aprendizaje basada en *Make It Stick* |
| `packages/mcp-server` (`@mnemia/mcp-server`) | Servidor MCP autoalojable (stdio y HTTP); datos en `~/.mnemia/store.json` |

## Modelo

- Un cuaderno (`Notebook`) contiene ideas (`Idea`). Una idea tiene rúbrica,
  temas, enlaces (`Link`: prerequisite, contrast, related) y una o más
  tarjetas (`Card`), cada una en una forma (`Form`: recall, explain, apply,
  connect, tell).
- Se programa la idea, no la tarjeta: un `SchedulingState` por idea. Cada
  repaso (`Review`) guarda con qué tarjeta, forma y ritmo se preguntó.
- Una colección (`Collection`) es una copia de ideas para compartir, sin
  progreso.

## Principios del planificador

- FSRS sin modificar, retención objetivo 0,90. La capa de aprendizaje solo
  entrega una calificación por repaso; nunca toca intervalos.
- Respuesta correcta siempre visible; recuperar antes de verla.
- Temas intercalados.
- Dos ritmos de sesión: ligero (formas breves —recordar, y aplicar al asentarse—,
  poca fricción) y profundo (cambia la forma de preguntar).
- Nada de botón «ya me la sé» ni ajustes manuales de intervalos.
- Si una regla es una hipótesis sin datos, dilo en el código.

## Reglas

- Este repo debe funcionar solo: no hay dependencias fuera de `packages/`.
- `@mnemia/format` y `@mnemia/scheduler` (MIT) no dependen de
  `@mnemia/mcp-server` (AGPL-3.0-only). Ver LICENSING.md.
- El servidor MCP usa stdout para el protocolo: logs con `console.error`.
- Los textos del servidor MCP y los mensajes de validación van en inglés: los
  leen la IA y quien programa. El servidor le pide a la IA que hable con la
  persona en su idioma y que escriba en el del cuaderno.
- La documentación pública (README, LICENSING, CONTRIBUTING, CLA) va en inglés;
  `README.es.md` es la versión en español del README de la raíz y se actualiza
  con él.
- Los tres paquetes comparten versión, que es también `SERVER_VERSION` (lo
  comprueba una prueba del servidor). Solo sube en el commit de la versión. Antes
  de la 1.0, la menor sube si algo cambia de forma incompatible o se añade algo, y
  el parche si solo se arregla algo. `FORMAT_VERSION` sube solo si un lector
  anterior ya no puede leer el archivo. Los
  ejemplos de sus README se ejecutan en la CI (`pnpm pack:all && pnpm smoke`).

## Comandos

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```
