# Mnemia OSS

[English](README.md) · Español

Núcleo abierto de Mnemia:
repetición espaciada conectada a tu IA por MCP.

| Paquete | Qué es | Licencia |
| --- | --- | --- |
| [`@mnemia/format`](packages/format) | Formato abierto: cuadernos, ideas, tarjetas y colecciones (esquemas Zod, `mnemia.collection`) | MIT |
| [`@mnemia/scheduler`](packages/scheduler) | FSRS (ts-fsrs) por idea + capa *Make It Stick*: intercalado, formas, calibración, cola de sesión y racha | MIT |
| [`@mnemia/mcp-server`](packages/mcp-server) | Servidor MCP autoalojable para Claude, ChatGPT y Gemini | AGPL-3.0-only |

Detalles en [LICENSING.md](LICENSING.md).

## Usar el servidor MCP

Requisitos: Node 22.13 o posterior. En Claude Code:

```bash
claude mcp add mnemia -- npx -y @mnemia/mcp-server
```

En Claude Desktop, añade a `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mnemia": {
      "command": "npx",
      "args": ["-y", "@mnemia/mcp-server"]
    }
  }
}
```

Los datos se guardan en `~/.mnemia/store.json` (cámbialo con `MNEMIA_DATA_FILE`).
Con `--http` sirve MCP por Streamable HTTP en `http://127.0.0.1:3333/mcp`.

Pide a tu IA que guarde en Mnemia lo que acabas de aprender y acepta las ideas
que quieras conservar. Se repasan a partir del día siguiente: hasta entonces, una
instalación nueva no tiene nada que repasar y la sesión dice cuándo toca la
primera idea aceptada.

Las descripciones y los mensajes del servidor están en inglés, porque quien los lee
es la IA. Le piden que te hable en tu idioma y que escriba tus ideas en el de cada
cuaderno, que puede ser cualquiera.

## Desarrollo

Requisitos: Node 22.13+ y pnpm 10 (`corepack enable`).

```bash
pnpm install
pnpm build
pnpm test
```

## Modelo

Un **cuaderno** contiene **ideas**. Cada idea tiene una rúbrica (los puntos
clave de una respuesta correcta), temas, enlaces a otras ideas (prerrequisito,
contraste, relacionada) y una o más **tarjetas**, cada una en una forma
(recordar, explicar, aplicar, conectar, contar). Se programa la idea, no la
tarjeta: el progreso es uno por idea, se pregunte como se pregunte. Una
**colección** es un archivo con ideas para compartir, sin progreso.

Las herramientas MCP están en el
[README del servidor](packages/mcp-server/README.md).

## Contribuir

Este repositorio se genera automáticamente desde el monorepo de Mnemia. Las
issues y PRs son bienvenidas aquí; los cambios aceptados se llevan al monorepo
y vuelven publicados. Ver [CONTRIBUTING.md](CONTRIBUTING.md).
