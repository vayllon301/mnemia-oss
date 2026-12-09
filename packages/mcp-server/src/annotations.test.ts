import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMnemiaServer } from "./server.js";
import { memoryStore } from "./store.js";

describe("anotaciones de herramientas MCP", () => {
  it("expone anotaciones completas y coherentes en cada herramienta", async () => {
    const server = createMnemiaServer(memoryStore());
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(18);
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));

    for (const tool of tools) {
      expect(tool.annotations, tool.name).toBeDefined();
      expect(typeof tool.annotations?.title).toBe("string");
      expect(tool.annotations?.title?.length).toBeGreaterThan(0);
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    for (const readOnly of ["list_notebooks", "list_ideas", "get_ideas", "list_inbox", "get_settings", "get_review_session", "get_stats"]) {
      expect(byName.get(readOnly), readOnly).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // Cambian datos, pero repetirlas deja lo mismo y ninguna quita ni sustituye nada.
    for (const idempotent of ["link_ideas", "accept_ideas", "restore_ideas"]) {
      expect(byName.get(idempotent), idempotent).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // Quitan ideas de los repasos o sustituyen ajustes: aunque se pueda deshacer, el cliente debe pedir confirmación.
    for (const reversible of ["archive_ideas", "update_settings"]) {
      expect(byName.get(reversible), reversible).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    }

    // Sustituyen o quitan contenido que no se recupera con otra herramienta.
    expect(byName.get("update_idea")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    expect(byName.get("unlink_ideas")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });

    for (const additive of ["create_notebook", "add_ideas", "add_cards", "record_review"]) {
      expect(byName.get(additive), additive).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }

    await client.close();
  });
});
