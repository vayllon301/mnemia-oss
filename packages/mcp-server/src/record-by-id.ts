import { z } from "zod";
import { Id } from "@silgori/format";

/**
 * Mapa de id de idea a valor; `message` es el error si no llega un objeto. No es un `z.record` porque ese copia
 * las claves con asignación (`out[k] = v`), lo que descarta `"__proto__"`.
 */
export function recordById<T>(value: z.ZodType<T>, message: string, maxEntries = Infinity) {
  return z
    .unknown()
    .superRefine((val, ctx) => {
      if (typeof val !== "object" || val === null || Array.isArray(val)) {
        ctx.addIssue({ code: "custom", message });
        return;
      }
      const entries = Object.entries(val);
      if (entries.length > maxEntries) {
        ctx.addIssue({ code: "custom", message: `At most ${maxEntries} ideas` });
        return;
      }
      for (const [k, v] of entries) {
        for (const parsed of [Id.safeParse(k), value.safeParse(v)]) {
          for (const issue of parsed.error?.issues ?? []) ctx.addIssue({ ...issue, path: [k, ...issue.path] });
        }
      }
    })
    .transform((val) => val as Record<string, T>);
}
