import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { handleMcpRequest } from "./http.js";
import {
  checkImageDimensions,
  MAX_SVG_BYTES,
  MCP_FILES_EXTENSION_ID,
  sanitizeSvg,
  searchWikimediaImages,
  sniffImageBytes,
  type MediaHost,
} from "./media.js";
import { proposalWarnings, svgRevealsAnswer } from "./proposal.js";
import { createMnemiaServer } from "./server.js";
import { memoryStore } from "./store.js";

const VALID_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg viewBox="0 0 400 200">
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#8FD1C7"/>
      <stop offset="100%" stop-color="#FFB38A"/>
    </linearGradient>
    <marker id="arrow" markerWidth="8" markerHeight="8" refX="4" refY="4" orient="auto">
      <path d="M0,0 L8,4 L0,8 Z" fill="#F3EBDD"/>
    </marker>
  </defs>
  <title>Cell schema</title>
  <rect x="20" y="40" width="120" height="80" rx="12" fill="url(#g1)" stroke="#8FD1C7" stroke-width="2"/>
  <line x1="140" y1="80" x2="260" y2="80" stroke="#F3EBDD" stroke-width="2" marker-end="url(#arrow)"/>
  <text x="80" y="85" fill="#F3EBDD" text-anchor="middle" font-size="14">?</text>
</svg>`;

function makePngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d], 0);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

describe("SVG sanitizer, image sniffing, and pixel-bomb guard", () => {
  it("accepts valid SVG (including leading XML declaration), normalizes xmlns, and extracts text/title/desc", () => {
    const res = sanitizeSvg(VALID_SVG);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(res.svg).not.toContain("<?xml");
    expect(res.svg).toContain('fill="url(#g1)"');
    expect(res.width).toBe(400);
    expect(res.height).toBe(200);
    expect(res.text).toBe("Cell schema ?");
  });

  it("rejects scripts, event handlers, foreignObject, image, use, style, external URLs, DOCTYPE, and oversized SVGs", () => {
    const cases = [
      `<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>`,
      `<svg viewBox="0 0 100 100" onload="alert(1)"><circle cx="50" cy="50" r="20"/></svg>`,
      `<svg viewBox="0 0 100 100"><foreignObject><div>hi</div></foreignObject></svg>`,
      `<svg viewBox="0 0 100 100"><image href="https://evil.test/x.png"/></svg>`,
      `<svg viewBox="0 0 100 100"><use href="#a"/></svg>`,
      `<svg viewBox="0 0 100 100"><style>circle{fill:url(https://evil.test/x)}</style></svg>`,
      `<svg viewBox="0 0 100 100"><rect fill="url(https://evil.test/track)"/></svg>`,
      `<svg viewBox="0 0 100 100"><rect fill="javascript:alert(1)"/></svg>`,
      `<!DOCTYPE svg><svg viewBox="0 0 100 100"/>`,
      `<svg><circle cx="5" cy="5" r="5"/></svg>`,
      `<svg viewBox="0 0 -10 10"/>`,
      `<svg viewBox="0 0 10 10">${"<rect x='1' y='1' width='1' height='1'/>".repeat(1600)}</svg>`,
      `<svg viewBox="0 0 10 10"><text>${"a".repeat(MAX_SVG_BYTES + 1)}</text></svg>`,
    ];
    for (const bad of cases) {
      expect(sanitizeSvg(bad).ok, bad.slice(0, 60)).toBe(false);
    }
  });

  it("sniffs magic bytes and rejects pixel decompression bombs", () => {
    expect(sniffImageBytes(makePngHeader(800, 600))).toBe("image/png");
    expect(sniffImageBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageBytes(new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBP"))).toBe("image/webp");
    expect(sniffImageBytes(new TextEncoder().encode("GIF89a\x10\x00\x10\x00"))).toBe("image/gif");
    expect(sniffImageBytes(new TextEncoder().encode(`<?xml version="1.0"?><svg viewBox='0 0 10 10'/>`))).toBe("image/svg+xml");
    expect(sniffImageBytes(new TextEncoder().encode("<html>nope</html>"))).toBeUndefined();

    expect(checkImageDimensions(makePngHeader(1200, 800), "image/png")).toEqual({ ok: true, width: 1200, height: 800 });
    expect(checkImageDimensions(makePngHeader(20_000, 20_000), "image/png").ok).toBe(false);
    expect(checkImageDimensions(makePngHeader(6000, 6000), "image/png").ok).toBe(false); // 36 MP > 25 MP
  });
});

describe("prompt spoiler warnings (SVG text, short answers, title/desc, and alt)", () => {
  it("catches short answers like ATP/CO2, full-phrase leaks, and alt-text spoilers while allowing answerMedia", () => {
    expect(svgRevealsAnswer("Mitochondria -> ATP", "ATP")).toBe(true);
    expect(svgRevealsAnswer("Photosynthesis consumes CO2", "CO2")).toBe(true);
    expect(svgRevealsAnswer("Organelle A -> ?", "ATP")).toBe(false);

    const svgTexts = new Map([
      ["https://media.mnemia.test/m/labeled", "Mitochondrial matrix: produces ATP"],
      ["https://media.mnemia.test/m/unlabeled", "Organelle A -> ?"],
    ]);

    const leakedSvg = {
      title: "Mitochondria produce ATP",
      rubric: ["Produces ATP"],
      cards: [
        {
          form: "recall" as const,
          prompt: "What molecule do mitochondria produce?",
          answer: "ATP",
          media: [{ url: "https://media.mnemia.test/m/labeled" }],
        },
      ],
    };
    expect(proposalWarnings([leakedSvg], { svgTextByUrl: svgTexts })).toHaveLength(1);

    const leakedAlt = {
      ...leakedSvg,
      cards: [
        {
          ...leakedSvg.cards[0]!,
          media: [{ url: "https://media.mnemia.test/m/unlabeled", alt: "Diagram showing ATP output" }],
        },
      ],
    };
    expect(proposalWarnings([leakedAlt], { svgTextByUrl: svgTexts })[0]).toContain("alt text");

    // Unlabeled prompt + labeled answerMedia passes cleanly.
    const clean = {
      ...leakedSvg,
      cards: [
        {
          ...leakedSvg.cards[0]!,
          media: [{ url: "https://media.mnemia.test/m/unlabeled", alt: "Unlabeled organelle diagram" }],
        },
      ],
    };
    expect(proposalWarnings([clean], { svgTextByUrl: svgTexts })).toEqual([]);
  });
});

describe("Wikimedia Commons reference search", () => {
  it("requests 1280px thumbs without origin=*, filters to open licenses, and cleans attribution", async () => {
    let seenUrl = "";
    const fakeFetch: typeof fetch = async (input) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              "1": {
                index: 1,
                title: "File:Las Meninas.jpg",
                imageinfo: [
                  {
                    url: "https://upload.wikimedia.org/orig/Las_Meninas.jpg",
                    thumburl: "https://upload.wikimedia.org/thumb/Las_Meninas.jpg/1280px-Las_Meninas.jpg",
                    thumbmime: "image/jpeg",
                    mime: "image/jpeg",
                    thumbwidth: 1280,
                    thumbheight: 1472,
                    extmetadata: {
                      Artist: { value: '<a href="https://es.wikipedia.org">Diego Velázquez</a>' },
                      LicenseShortName: { value: "Public domain" },
                      ImageDescription: { value: "<b>Las Meninas</b> (1656)" },
                    },
                  },
                ],
              },
              "2": {
                index: 2,
                title: "File:FairUse.png",
                imageinfo: [
                  {
                    url: "https://upload.wikimedia.org/FairUse.png",
                    mime: "image/png",
                    extmetadata: { LicenseShortName: { value: "Fair use" } },
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const results = await searchWikimediaImages("Las Meninas", 5, fakeFetch);
    expect(seenUrl).toContain("iiurlwidth=1280");
    expect(seenUrl).not.toContain("origin=");
    expect(results).toEqual([
      {
        title: "Las Meninas",
        url: "https://upload.wikimedia.org/thumb/Las_Meninas.jpg/1280px-Las_Meninas.jpg",
        mimeType: "image/jpeg",
        width: 1280,
        height: 1472,
        attribution: "Diego Velázquez (Wikimedia Commons)",
        license: "Public domain",
        description: "Las Meninas (1656)",
      },
    ]);
  });
});

describe("MCP media tools, schemas, answerMedia, and io.modelcontextprotocol/files (2026-07-28)", () => {
  function makeMediaHost(opts: { visible?: boolean; privateToolList?: boolean; failPrepare?: boolean } = {}) {
    const svgTexts = new Map<string, string>();
    const existing = new Set<string>();
    const removed: string[] = [];
    const imported: { url: string; source: string }[] = [];
    const staged = new Map<string, { uploaded: boolean }>();
    let seq = 0;

    const host: MediaHost = {
      async saveSvg({ svgText }) {
        const url = `https://media.mnemia.test/m/svg${++seq}`;
        svgTexts.set(url, svgText);
        existing.add(url);
        return { url, mimeType: "image/svg+xml", svgText };
      },
      async importFromUrl({ url, attribution, license, source }) {
        imported.push({ url, source });
        const out = `https://media.mnemia.test/m/img${++seq}`;
        existing.add(out);
        return {
          url: out,
          mimeType: "image/webp",
          ...(attribution ? { attribution } : {}),
          ...(license ? { license } : {}),
        };
      },
      getSvgText(url) {
        return svgTexts.get(url);
      },
      verifyOwnedUrls(urls) {
        return urls.filter((u) => u.startsWith("https://media.mnemia.test/") && !existing.has(u));
      },
      onMediaRemoved(urls) {
        removed.push(...urls);
      },
      async createUploadLink() {
        const id = ++seq;
        return {
          uploadUrl: `https://api.mnemia.test/v1/media/drop/tok${id}`,
          mediaUrl: `https://media.mnemia.test/m/drop${id}`,
          expiresAt: "2026-12-09T12:15:00.000Z",
        };
      },
      fileUpload: {
        maxSizeBytes: 5 * 1024 * 1024,
        ...(opts.visible !== undefined ? { visible: opts.visible } : {}),
        ...(opts.privateToolList !== undefined ? { privateToolList: opts.privateToolList } : {}),
        async prepareUpload({ file }) {
          if (opts.failPrepare) throw new Error("secret internal s3 url https://secret.internal/sig=abc");
          const state = `state-${++seq}`;
          staged.set(state, { uploaded: false });
          return {
            ok: true,
            target: {
              fileId: file.id,
              url: `https://api.mnemia.test/v1/media/upload/${state}`,
              headers: { "Content-Type": "application/octet-stream" },
              credentials: "omit",
            },
            requestState: state,
          };
        },
        async completeUpload({ requestState }) {
          const entry = staged.get(requestState);
          if (!entry) return { ok: false, code: "invalid_state", message: "Unknown or expired requestState." };
          if (!entry.uploaded) return { ok: false, code: "invalid_file", message: "Upload bytes have not arrived yet." };
          staged.delete(requestState);
          const url = `https://media.mnemia.test/m/up${++seq}`;
          existing.add(url);
          return { ok: true, media: { url, mimeType: "image/png" } };
        },
      },
    };
    return {
      host,
      imported,
      removed,
      existing,
      markUploaded: (state: string) => {
        const s = staged.get(state);
        if (s) s.uploaded = true;
      },
    };
  }

  it("advertises exact OpenAI and Claude schemas, tolerates loose ChatGPT fields, validates missing URLs, checks add_cards spoilers, and prunes removed media", async () => {
    const store = memoryStore();
    const { host, imported, removed } = makeMediaHost();
    const handler = createMcpHandler(() => createMnemiaServer(store, { media: host }), { responseMode: "auto" });
    const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe("modern");

    const { tools } = await client.listTools();
    // Exact OpenAI 4-field schema in tools/list:
    const chatImg = tools.find((t) => t.name === "import_chat_image")!;
    expect(chatImg._meta).toEqual({ "openai/fileParams": ["image"] });
    const imgSchema = (chatImg.inputSchema as any).properties.image;
    expect(imgSchema).toMatchObject({
      type: "object",
      required: ["download_url", "file_id"],
      additionalProperties: false,
    });
    expect(Object.keys(imgSchema.properties).sort()).toEqual(["download_url", "file_id", "file_name", "mime_type"]);

    // Exact literal Claude x-mcp-file schema in tools/list (no extra minLength on mimeType, no type beside const):
    const uploadImg = tools.find((t) => t.name === "upload_image")!;
    const fileSchema = (uploadImg.inputSchema as any).properties.file;
    expect(fileSchema["x-mcp-file"]).toEqual({
      accept: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"],
      maxSize: 5 * 1024 * 1024,
    });
    expect(fileSchema.properties.mimeType).toEqual({ type: "string" });
    expect(fileSchema.properties.size).toEqual({ type: "integer", minimum: 0 });
    expect(fileSchema.properties.digest.properties.algorithm).toEqual({ const: "sha-256" });
    expect(fileSchema.required).toEqual(["id", "mimeType", "size"]);

    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { type: string; text: string }[])[0]!.text;
      return { isError: r.isError === true, data: r.isError ? text : JSON.parse(text) };
    };

    // Runtime import_chat_image accepts null optional fields and extra keys from ChatGPT:
    const chatRes = await call("import_chat_image", {
      image: { download_url: "https://oai.test/temp?sig=secret", file_id: "file_1", mime_type: null, file_name: null, extra: 1 },
      alt: "Scene",
    });
    expect(chatRes.isError).toBe(false);
    expect(imported).toEqual([{ url: "https://oai.test/temp?sig=secret", source: "chatgpt_file" }]);

    const diagUnlabeled = await call("save_diagram", { svg: VALID_SVG, alt: "Unlabeled diagram" });
    const diagLabeled = await call("save_diagram", {
      svg: VALID_SVG.replace(">?<", ">ATP<"),
      alt: "Labeled diagram",
    });
    const nb = (await call("create_notebook", { title: "Biology", language: "en" })).data as { id: string };

    // Un-uploaded Mnemia URL is rejected before saving:
    const drop = (await call("create_image_upload_link", { side: "prompt" })).data as { mediaUrl: string };
    const missingUrlRes = await call("add_ideas", {
      notebookId: nb.id,
      provider: "gemini",
      ideas: [
        {
          title: "Mitochondria produce ATP",
          rubric: ["Produce ATP"],
          cards: [
            {
              form: "recall",
              prompt: "What do mitochondria produce?",
              answer: "ATP",
              media: [{ kind: "image", url: drop.mediaUrl }],
            },
          ],
        },
      ],
    });
    expect(missingUrlRes.isError).toBe(true);
    expect(missingUrlRes.data).toContain("have not been uploaded yet");

    // Clean pair: unlabeled `media` + labeled `answerMedia`:
    const added = await call("add_ideas", {
      notebookId: nb.id,
      provider: "claude",
      ideas: [
        {
          title: "Mitochondria produce ATP",
          rubric: ["Produce ATP"],
          cards: [
            {
              form: "recall",
              prompt: "What do mitochondria produce?",
              answer: "ATP",
              media: [{ kind: "image", url: diagUnlabeled.data.url, alt: "Unlabeled organelle", mimeType: "image/svg+xml" }],
              answerMedia: [{ kind: "image", url: diagLabeled.data.url, alt: "ATP production", mimeType: "image/svg+xml" }],
            },
          ],
        },
      ],
    });
    expect(added.isError).toBe(false);
    const ideaId = added.data.ids[0] as string;

    // `add_cards` also catches prompt spoilers!
    const badCard = await call("add_cards", {
      ideaId,
      cards: [
        {
          form: "apply",
          prompt: "Identify the output shown.",
          answer: "ATP",
          media: [{ kind: "image", url: diagLabeled.data.url }],
        },
      ],
    });
    expect(badCard.isError).toBe(true);
    expect(badCard.data).toContain("reveals the answer");

    // Updating idea to drop `answerMedia` invokes `onMediaRemoved`:
    const whole = (await call("get_ideas", { ideaIds: [ideaId] })).data.ideas[0];
    expect(whole.cards[0].answerMedia).toHaveLength(1);
    const upd = await call("update_idea", {
      ideaId,
      expectedUpdatedAt: whole.updatedAt,
      cards: [{ id: whole.cards[0].id, answerMedia: [] }],
    });
    expect(upd.isError).toBe(false);
    expect(removed).toEqual([diagLabeled.data.url]);

    await client.close();
    await handler.close();
  });

  it("completes io.modelcontextprotocol/files 2-step flow, gates visibility with cacheScope private, and hides internal exceptions", async () => {
    const store = memoryStore();
    const { host, markUploaded } = makeMediaHost({ privateToolList: true });

    const rpc = (body: Record<string, unknown>, activeHost: MediaHost = host) => {
      const params = body.params as { name?: string } | undefined;
      return handleMcpRequest(
        new Request("https://api.mnemia.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": String(body.method),
            ...(params?.name ? { "mcp-name": params.name } : {}),
          },
          body: JSON.stringify(body),
        }),
        store,
        { media: activeHost },
      );
    };

    const baseMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    };

    // 1. server/discover advertises io.modelcontextprotocol/files: { upload: {} }.
    const disc = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: baseMeta } })).json()) as any;
    expect(disc.result.capabilities.extensions[MCP_FILES_EXTENSION_ID]).toEqual({ upload: {} });

    // tools/list returns cacheScope: "private" when account-gated.
    const list = (await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: baseMeta } })).json()) as any;
    expect(list.result.cacheScope).toBe("private");

    // When visible: false, upload_image is omitted from tools/list and rejected on tools/call.
    const hiddenHost = makeMediaHost({ visible: false, privateToolList: true }).host;
    const hiddenList = (
      await (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: baseMeta } }, hiddenHost)).json()
    ) as any;
    expect(hiddenList.result.tools.some((t: any) => t.name === "upload_image")).toBe(false);

    const fileArg = { id: "file-1", name: "schema.png", mimeType: "image/png", size: 1234 };
    const withCapMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {
        extensions: { [MCP_FILES_EXTENSION_ID]: { upload: {}, download: {} } },
      },
    };

    // Missing upload capability -> HTTP 400 + -32021.
    const noCap = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "upload_image", arguments: { file: fileArg }, _meta: baseMeta },
    });
    expect(noCap.status).toBe(400);
    expect(((await noCap.json()) as any).error.code).toBe(-32021);

    // Internal throw in prepareUpload returns generic isError without leaking exception text!
    const failingHost = makeMediaHost({ failPrepare: true }).host;
    const failed = await rpc(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "upload_image", arguments: { file: fileArg }, _meta: withCapMeta } },
      failingHost,
    );
    expect(failed.status).toBe(200);
    const failedBody = (await failed.json()) as any;
    expect(failedBody.result.isError).toBe(true);
    expect(failedBody.result.content[0].text).toBe("The image upload failed.");
    expect(failedBody.result.content[0].text).not.toContain("secret");

    // Full 2-step upload completes cleanly.
    const first = (
      await (
        await rpc({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "upload_image", arguments: { file: fileArg, alt: "Schema" }, _meta: withCapMeta },
        })
      ).json()
    ) as any;
    expect(first.result.resultType).toBe("upload_required");
    expect(first.result.content).toEqual([]);
    const state = first.result.requestState as string;

    const badState = (
      await (
        await rpc({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "upload_image", arguments: { file: fileArg, alt: "Schema" }, requestState: "bad", _meta: withCapMeta },
        })
      ).json()
    ) as any;
    expect(badState.error.code).toBe(-32602);

    markUploaded(state);
    const second = (
      await (
        await rpc({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "upload_image", arguments: { file: fileArg, alt: "Schema" }, requestState: state, _meta: withCapMeta },
        })
      ).json()
    ) as any;
    expect(second.result.resultType).toBe("complete");
    expect(JSON.parse(second.result.content[0].text)).toMatchObject({ mimeType: "image/png", alt: "Schema" });
  });
});
