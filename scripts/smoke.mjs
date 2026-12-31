// Installs the packed tarballs in an empty project, as someone would from npm, and uses them:
// ESM and CommonJS imports, the README examples and the MCP server over stdio.
// Usage: node scripts/smoke.mjs <directory with the .tgz files>
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packages = ["format", "scheduler", "mcp-server"];
const dir = resolve(process.argv[2] ?? "artifacts");
const tarballs = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
if (tarballs.length !== packages.length) throw new Error(`Expected ${packages.length} tarballs in ${dir}: ${tarballs}`);

const project = mkdtempSync(join(tmpdir(), "silgori-smoke-"));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: project, stdio: "inherit" });
try {
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "typescript@6.0.3", "@types/node@22", "@modelcontextprotocol/client@^2.5.0", ...tarballs.map((f) => join(dir, f))]);

  // Every `ts` block of each README is a complete program: readers paste them as they are.
  const examples = packages.flatMap((name) => {
    const readme = readFileSync(join(project, "node_modules/@silgori", name, "README.md"), "utf8");
    const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)];
    if (blocks.length === 0) throw new Error(`The README of ${name} has no example`);
    return blocks.map(([, code], i) => {
      writeFileSync(join(project, `${name}-${i + 1}.ts`), code);
      return `${name}-${i + 1}`;
    });
  });
  run("npx", ["tsc", "--strict", "--target", "es2022", "--module", "nodenext", "--types", "node", "--outDir", "out", ...examples.map((e) => `${e}.ts`)]);
  for (const example of examples) run("node", [`out/${example}.js`]);

  writeFileSync(join(project, "require.cjs"), packages.map((p) => `require("@silgori/${p}");`).join("\n"));
  run("node", ["require.cjs"]);

  writeFileSync(
    join(project, "mcp.mjs"),
    `import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { version } from "./version.mjs";
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({
  command: "npx", args: ["--no-install", "silgori-mcp"], env: { ...process.env, SILGORI_DATA_FILE: "./store.json" },
}));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return JSON.parse(r.content[0].text);
};
if (client.getServerVersion().version !== version) throw new Error("Server and package versions differ");
const { id } = await call("create_notebook", { title: "Smoke", language: "en" });
const { ids } = await call("add_ideas", { notebookId: id, provider: "claude", ideas: [{
  title: "Mitochondria produce ATP", rubric: ["They produce ATP"], topics: ["cell"],
  cards: [{ form: "recall", prompt: "What do mitochondria produce?", answer: "ATP" }],
}] });
await call("accept_ideas", { ideaIds: ids });
const { empty } = await call("get_review_session", {});
if (empty?.scheduled !== 1) throw new Error("The accepted idea is not scheduled");
await client.close();
`,
  );
  const { version } = JSON.parse(readFileSync(join(project, "node_modules/@silgori/mcp-server/package.json"), "utf8"));
  writeFileSync(join(project, "version.mjs"), `export const version = ${JSON.stringify(version)};`);
  run("node", ["mcp.mjs"]);
  console.log(`Smoke test passed (${version})`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
