# Mnemia OSS: guía para agentes

Núcleo abierto de Mnemia: repetición espaciada conectada a tu IA por MCP.
La IA propone tarjetas desde la conversación, la persona acepta o descarta
cada una, y el planificador decide cuándo repasarlas.

## Paquetes

| Paquete | Qué es |
| --- | --- |
| `packages/format` (`@mnemia/format`) | Esquemas Zod de `Card`, `Deck`, `ReviewLog` y el archivo portable `mnemia.deck` |
| `packages/scheduler` (`@mnemia/scheduler`) | FSRS (ts-fsrs) + capa de aprendizaje basada en *Make It Stick* |
| `packages/mcp-server` (`@mnemia/mcp-server`) | Servidor MCP autoalojable (stdio); datos en `~/.mnemia/store.json` |

## Principios del planificador

- FSRS sin modificar, retención objetivo 0,90. La capa de aprendizaje solo
  entrega una nota por repaso; nunca toca intervalos.
- Nivel Ligero por defecto: revelar y marcar Fallé / Dudé / La sabía
  (Again / Hard / Good). Sesiones de 15 tarjetas.
- Respuesta correcta siempre visible; explicación tras fallo o duda.
- Lo fallado vuelve en la misma sesión con al menos 3 tarjetas por medio.
- Temas intercalados; tarjetas del mismo concepto separadas.
- Las tarjetas nuevas esperan en una bandeja de entrada y entran al ritmo de la
  carga diaria.
- Nada de botón «ya me la sé» ni ajustes manuales de intervalos.

## Reglas

- Este repo debe funcionar solo: no hay dependencias fuera de `packages/`.
- `@mnemia/format` y `@mnemia/scheduler` (Apache-2.0, propuesta) no dependen
  de `@mnemia/mcp-server` (AGPL-3.0, propuesta). Licencias sin aprobar: ver
  LICENSING.md.
- El servidor MCP usa stdout para el protocolo: logs con `console.error`.
- Textos de cara al usuario en español.

## Comandos

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```
