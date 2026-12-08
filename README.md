# Mnemia OSS

Núcleo abierto de Mnemia:
repetición espaciada conectada a tu IA por MCP.

| Paquete | Qué es | Licencia propuesta |
| --- | --- | --- |
| [`@mnemia/format`](packages/format) | Formato abierto: cuadernos, ideas, tarjetas y colecciones (esquemas Zod, `mnemia.collection`) | Apache-2.0 |
| [`@mnemia/scheduler`](packages/scheduler) | FSRS (ts-fsrs) por idea + capa *Make It Stick*: intercalado, formas, calibración, cola de sesión y racha | Apache-2.0 |
| [`@mnemia/mcp-server`](packages/mcp-server) | Servidor MCP autoalojable para Claude, ChatGPT y Gemini | AGPL-3.0-only |

Licencias pendientes de aprobar: ver [LICENSING.md](LICENSING.md).

## Empezar

Requisitos: Node 22.13+ y pnpm 10 (`corepack enable`).

```bash
pnpm install
pnpm build
pnpm test
```

## Usar el servidor MCP con Claude Desktop

```bash
pnpm --filter @mnemia/mcp-server build
```

Añade a `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mnemia": {
      "command": "node",
      "args": ["/ruta/a/mnemia-oss/packages/mcp-server/dist/cli.js"]
    }
  }
}
```

Los datos se guardan en `~/.mnemia/store.json` (cámbialo con `MNEMIA_DATA_FILE`).

Con `--http` sirve MCP por Streamable HTTP en `http://127.0.0.1:3333/mcp`.

## Modelo

Un **cuaderno** contiene **ideas**. Cada idea tiene una rúbrica (los puntos
clave de una respuesta correcta), temas, enlaces a otras ideas (prerrequisito,
contraste, relacionada) y una o más **tarjetas**, cada una en una forma
(recordar, explicar, aplicar, conectar, contar). Se programa la idea, no la
tarjeta: el progreso es uno por idea, se pregunte como se pregunte. Una
**colección** es un archivo con ideas para compartir, sin progreso.

Herramientas MCP: `create_notebook`, `list_notebooks`, `list_ideas`,
`add_ideas`, `add_cards`, `link_ideas`, `get_review_session`, `record_review`
y `get_stats`.

## Contribuir

Este repositorio se genera automáticamente desde el monorepo de Mnemia. Las
issues y PRs son bienvenidas aquí; los cambios aceptados se llevan al monorepo
y vuelven publicados. Ver [CONTRIBUTING.md](CONTRIBUTING.md).
