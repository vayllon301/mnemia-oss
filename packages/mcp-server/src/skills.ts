import type { McpServer } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { PROMPTS, SKILLS, skillMarkdown } from "./pedagogy.js";

/**
 * Sirve la guía pedagógica de `pedagogy.ts` de dos maneras: como prompts (todos los clientes) y como skills de la
 * extensión `io.modelcontextprotocol/skills` (SEP-2640) para los clientes que la entienden. Las skills viven en
 * `skill://silgori/<nombre>/SKILL.md`, un solo archivo cada una, y son iguales para todo el mundo.
 */

/** Prefijo de las skills: `skill://silgori/<nombre>/SKILL.md`. */
export const SKILLS_BASE_URI = "skill://silgori";

const MIME = "text/markdown";

/** `SKILL.md` de cada skill por su URI. */
const files = new Map(SKILLS.map((s) => [`${SKILLS_BASE_URI}/${s.name}/SKILL.md`, skillMarkdown(s)]));

// Las entradas (con sus resúmenes SHA-256) y la lista de recursos se calculan una vez.
let entries: Promise<readonly Skill[]> | undefined;
const skillEntries = () =>
  (entries ??= Promise.all(
    SKILLS.map((s) => skillEntry(`silgori/${s.name}`, { "SKILL.md": files.get(`${SKILLS_BASE_URI}/${s.name}/SKILL.md`)! })),
  ));
let cachedResources: Promise<readonly { uri: string; name: string; description: string; mimeType: string; size: number }[]> | undefined;
const skillResources = () =>
  (cachedResources ??= skillEntries().then((list) =>
    list.map((s) => ({
      uri: s.uri,
      name: s.frontmatter.name,
      description: s.frontmatter.description,
      mimeType: MIME,
      size: Buffer.byteLength(files.get(s.uri)!, "utf8"),
    })),
  ));

const source: SkillSource = {
  async list() {
    return { skills: [...(await skillEntries())] };
  },
  async get(uri) {
    return (await skillEntries()).find((s) => s.uri === uri);
  },
  async read(uri) {
    const text = files.get(uri);
    return text === undefined ? undefined : { text, mimeType: MIME };
  },
  // También en `resources/list`, para los clientes que dejan adjuntar recursos pero no conocen las skills.
  async listResources() {
    return [...(await skillResources())];
  },
};

/** Una sola extensión para todos los servidores: se crea un servidor por petición HTTP. */
const pedagogySkills = new SkillsExtension({
  source,
  baseUri: SKILLS_BASE_URI,
  // El texto es el mismo para todo el mundo y solo cambia con una versión nueva del servidor.
  cacheHint: { ttlMs: 3_600_000, cacheScope: "public" },
});

/** Registra los prompts y las skills pedagógicas en `server`, antes de conectarlo. */
export function attachPedagogy(server: McpServer) {
  for (const prompt of PROMPTS) {
    server.registerPrompt(prompt.name, { title: prompt.title, description: prompt.description }, () => ({
      messages: [{ role: "user", content: { type: "text", text: prompt.text } }],
    }));
  }
  pedagogySkills.attach(server);
}
