# Mnemia OSS

Núcleo abierto de Mnemia:
repetición espaciada conectada a tu IA por MCP.

| Paquete | Qué es | Licencia propuesta |
| --- | --- | --- |
| [`@mnemia/format`](packages/format) | Formato de tarjetas y mazos (esquemas Zod, `mnemia.deck`) | Apache-2.0 |
| [`@mnemia/scheduler`](packages/scheduler) | FSRS (ts-fsrs) + capa *Make It Stick*: intercalado, calibración | Apache-2.0 |
| [`@mnemia/mcp-server`](packages/mcp-server) | Servidor MCP autoalojable para Claude, ChatGPT y Gemini | AGPL-3.0-only |

Licencias pendientes de aprobar: ver [LICENSING.md](LICENSING.md).

## Empezar

Requisitos: Node 22+ y pnpm 10 (`corepack enable`).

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

## Contribuir

Este repositorio se genera automáticamente desde el monorepo de Mnemia. Las
issues y PRs son bienvenidas aquí; los cambios aceptados se llevan al monorepo
y vuelven publicados. Ver [CONTRIBUTING.md](CONTRIBUTING.md).
