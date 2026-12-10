/** Maximum size of an SVG diagram in UTF-8 bytes (32 KiB). */
export const MAX_SVG_BYTES = 32 * 1024;
/** Maximum size of an uploaded or imported raster image (5 MiB, sized for small server VMs). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Maximum decoded width or height of a raster image (guards against decompression bombs). */
export const MAX_IMAGE_DIMENSION = 8192;
/** Maximum total pixels of a raster image (25 MP). */
export const MAX_IMAGE_PIXELS = 25_000_000;

export type AllowedImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/svg+xml";

export const ALLOWED_IMAGE_MIMES: readonly AllowedImageMime[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
];

/** Official extension identifier for MCP File Uploads and Downloads (`2026-07-28+`). */
export const MCP_FILES_EXTENSION_ID = "io.modelcontextprotocol/files";

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface StoredMediaRef {
  /** Permanent HTTPS URL of the stored media asset (valid in `@mnemia/format`). */
  url: string;
  mimeType: AllowedImageMime;
  width?: number | undefined;
  height?: number | undefined;
  /** Visible text extracted from an SVG diagram (used to detect prompt spoilers). */
  svgText?: string | undefined;
  attribution?: string | undefined;
  license?: string | undefined;
}

export interface MediaUploadFileMeta {
  id: string;
  name?: string | undefined;
  mimeType: string;
  size: number;
  digest?: { algorithm: "sha-256"; value: string } | undefined;
}

export interface MediaUploadTarget {
  fileId: string;
  url: string;
  method?: "PUT" | "POST" | undefined;
  headers?: Record<string, string> | undefined;
  credentials: "omit" | "include";
}

export interface ReferenceImageResult {
  title: string;
  url: string;
  mimeType: string;
  width?: number | undefined;
  height?: number | undefined;
  attribution?: string | undefined;
  license?: string | undefined;
  description?: string | undefined;
}

/**
 * Optional media adapter plugged into `@mnemia/mcp-server` by a host (e.g. cloud API + R2/S3)
 * so the OSS package stays cloud-agnostic and offline-friendly by default.
 */
export interface MediaHost {
  /** Stores an already-sanitized SVG diagram and returns its permanent HTTPS URL. */
  saveSvg(input: { svg: string; svgText: string; alt?: string | undefined }): Promise<StoredMediaRef>;
  /** Downloads an HTTPS image with SSRF checks, validates bytes/dimensions, and stores it permanently. */
  importFromUrl(input: {
    url: string;
    alt?: string | undefined;
    attribution?: string | undefined;
    license?: string | undefined;
    source: "url" | "chatgpt_file";
  }): Promise<StoredMediaRef>;
  /** Looks up extracted SVG text for an owned Mnemia media URL (for prompt spoiler checks). */
  getSvgText?(url: string): Promise<string | undefined> | string | undefined;
  /**
   * Checks Mnemia-hosted URLs attached to cards and returns any that do not exist yet
   * (e.g. an un-uploaded drop link), preventing permanent 404s in saved ideas.
   */
  verifyOwnedUrls?(urls: readonly string[]): Promise<string[]> | string[];
  /** Called when `update_idea` drops media URLs from an idea so unreferenced assets can be pruned. */
  onMediaRemoved?(removedUrls: readonly string[]): Promise<void> | void;
  /**
   * Support for the `io.modelcontextprotocol/files` out-of-band upload extension.
   * When `advertise` is true (default), `server/discover` advertises the extension; `visible` controls
   * whether `upload_image` is listed for this specific caller (supports Anthropic test-account rollout).
   */
  fileUpload?: {
    maxSizeBytes: number;
    /** Whether `upload_image` appears in `tools/list` for this account (defaults to `true`). */
    visible?: boolean;
    /** Marks `tools/list` responses as `cacheScope: "private"` when visibility varies per account. */
    privateToolList?: boolean;
    prepareUpload(input: {
      toolName: string;
      args: Record<string, unknown>;
      file: MediaUploadFileMeta;
    }): Promise<{ ok: true; target: MediaUploadTarget; requestState: string } | { ok: false; message: string }>;
    completeUpload(input: {
      toolName: string;
      args: Record<string, unknown>;
      file: MediaUploadFileMeta;
      requestState: string;
    }): Promise<
      | { ok: true; media: StoredMediaRef }
      | { ok: false; code: "invalid_state" | "invalid_file"; message: string }
    >;
  };
  /**
   * Short-lived browser upload link fallback for hosts without binary MCP uploads (e.g. Gemini web).
   */
  createUploadLink?: (input: { alt?: string | undefined; side?: "prompt" | "answer" | undefined }) => Promise<{
    uploadUrl: string;
    mediaUrl: string;
    expiresAt: string;
  }>;
  /** Open-license reference photo search (defaults to Wikimedia Commons when `mediaHost` is enabled). */
  searchReferenceImages?: (query: string, limit: number) => Promise<ReferenceImageResult[]>;
}

/** Sniffs the real image MIME type from magic bytes; SVG payloads must also pass `sanitizeSvg`. */
export function sniffImageBytes(bytes: Uint8Array): AllowedImageMime | undefined {
  const at = (i: number) => bytes[i];
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => at(i) === b)) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length > 0 && bytes.length <= MAX_SVG_BYTES) {
    const head = new TextDecoder("utf-8", { fatal: false })
      .decode(bytes.subarray(0, Math.min(bytes.length, 512)))
      .replace(/^\uFEFF/, "")
      .replace(/^\s*<\?xml\b[^?]*\?>/i, "")
      .trimStart();
    if (/^<svg[\s>/]/i.test(head)) return "image/svg+xml";
  }
  return undefined;
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;

/**
 * Reads pixel dimensions from PNG, JPEG, WebP, or GIF headers without decompressing pixels.
 * Returns `undefined` if the header is truncated or malformed.
 */
export function readImageDimensions(
  bytes: Uint8Array,
  mime: Exclude<AllowedImageMime, "image/svg+xml">,
): ImageDimensions | undefined {
  if (mime === "image/png") {
    if (bytes.length < 24) return undefined;
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk !== "IHDR") return undefined;
    const width = u32be(bytes, 16);
    const height = u32be(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  if (mime === "image/gif") {
    if (bytes.length < 10) return undefined;
    const width = u16le(bytes, 6);
    const height = u16le(bytes, 8);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  if (mime === "image/webp") {
    if (bytes.length < 30) return undefined;
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X") {
      const width = u24le(bytes, 24) + 1;
      const height = u24le(bytes, 27) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = u16le(bytes, 26) & 0x3fff;
      const height = u16le(bytes, 28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    return undefined;
  }

  // JPEG: scan markers until SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15.
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (pos + 2 > bytes.length) break;
    const segLen = u16be(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = u16be(bytes, pos + 3);
      const width = u16be(bytes, pos + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    pos += segLen;
  }
  return undefined;
}

/** Validates that raster dimensions are readable and safe against decompression bombs. */
export function checkImageDimensions(
  bytes: Uint8Array,
  mime: Exclude<AllowedImageMime, "image/svg+xml">,
): { ok: true; width: number; height: number } | { ok: false; error: string } {
  const dims = readImageDimensions(bytes, mime);
  if (!dims) return { ok: false, error: "Could not read valid image dimensions from the file header." };
  if (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION || dims.width * dims.height > MAX_IMAGE_PIXELS) {
    return {
      ok: false,
      error: `Image dimensions (${dims.width}x${dims.height}) exceed the safety limit (${MAX_IMAGE_DIMENSION}px per side, ${MAX_IMAGE_PIXELS} pixels total).`,
    };
  }
  return { ok: true, ...dims };
}

// Strict allowlist of SVG elements (no script, foreignObject, image, use, style, a, or animations).
const ALLOWED_TAGS = new Map<string, string>(
  [
    "svg",
    "g",
    "path",
    "circle",
    "ellipse",
    "rect",
    "line",
    "polyline",
    "polygon",
    "text",
    "tspan",
    "defs",
    "marker",
    "linearGradient",
    "radialGradient",
    "stop",
    "clipPath",
    "title",
    "desc",
  ].map((tag) => [tag.toLowerCase(), tag]),
);

const ALLOWED_ATTRS = new Map<string, string>(
  [
    "xmlns",
    "viewBox",
    "width",
    "height",
    "preserveAspectRatio",
    "id",
    "role",
    "aria-label",
    "aria-hidden",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "d",
    "points",
    "dx",
    "dy",
    "transform",
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-opacity",
    "opacity",
    "color",
    "vector-effect",
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientUnits",
    "gradientTransform",
    "spreadMethod",
    "clipPathUnits",
    "clip-path",
    "clip-rule",
    "markerWidth",
    "markerHeight",
    "refX",
    "refY",
    "orient",
    "markerUnits",
    "marker-start",
    "marker-mid",
    "marker-end",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "text-anchor",
    "dominant-baseline",
    "alignment-baseline",
    "letter-spacing",
    "text-decoration",
  ].map((attr) => [attr.toLowerCase(), attr]),
);

const URL_REF_ATTRS = new Set(["fill", "stroke", "clip-path", "marker-start", "marker-mid", "marker-end"]);
const LOCAL_URL_REF = /^url\(\s*#([A-Za-z_][A-Za-z0-9_.:-]*)\s*\)$/;
const FORBIDDEN_VALUE = /(?:javascript:|vbscript:|data:|https?:|\/\/|expression\s*\(|@import)/i;
const TEXT_CONTAINERS = new Set(["text", "tspan", "title", "desc"]);
const MAX_SVG_NODES = 1500;
const MAX_SVG_DEPTH = 32;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function parseViewBox(value: string): ImageDimensions | undefined {
  const parts = value.trim().split(/[\s,]+/);
  if (parts.length !== 4) return undefined;
  const nums = parts.map(Number);
  if (!nums.every((n) => Number.isFinite(n)) || nums[2]! <= 0 || nums[3]! <= 0) return undefined;
  return { width: Math.round(nums[2]!), height: Math.round(nums[3]!) };
}

export type SanitizedSvgResult =
  | { ok: true; svg: string; text: string; width: number; height: number }
  | { ok: false; error: string };

/**
 * Validates and rebuilds an SVG diagram from a strict allowlist of elements and attributes.
 * Strips a harmless leading `<?xml ...?>` declaration; rejects scripts, `on*` handlers,
 * `foreignObject`, `<image>`, `<use>`, `<style>`, DOCTYPE/ENTITY, and external references.
 * Extracts text from `<text>`, `<tspan>`, `<title>`, and `<desc>` for spoiler detection.
 */
export function sanitizeSvg(raw: string): SanitizedSvgResult {
  const withoutBom = raw.replace(/^\uFEFF/, "");
  const byteLength = Buffer.byteLength(withoutBom, "utf8");
  if (byteLength === 0) return { ok: false, error: "The SVG diagram is empty." };
  if (byteLength > MAX_SVG_BYTES) {
    return { ok: false, error: `The SVG diagram is ${byteLength} bytes and the maximum is ${MAX_SVG_BYTES} bytes.` };
  }
  for (let i = 0; i < withoutBom.length; i++) {
    const code = withoutBom.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return { ok: false, error: "The SVG diagram contains disallowed control characters." };
    }
  }
  // Allow and strip a standard leading XML declaration (`<?xml version="1.0" ...?>`), common in exported SVGs.
  const cleanedInput = withoutBom.replace(/^\s*<\?xml\s+[^?]*\?>/i, "").trim();
  if (!cleanedInput) return { ok: false, error: "The SVG diagram is empty." };
  if (/<!(?:doctype|entity|\[cdata\[)/i.test(cleanedInput) || /<\?/.test(cleanedInput)) {
    return { ok: false, error: "The SVG diagram cannot contain DOCTYPE, XML entities, CDATA, or processing instructions." };
  }

  const withoutComments = cleanedInput.replace(/<!--[\s\S]*?-->/g, "").trim();
  if (withoutComments.includes("<!--") || withoutComments.includes("-->")) {
    return { ok: false, error: "The SVG diagram has malformed XML comments." };
  }

  const out: string[] = [];
  const stack: string[] = [];
  const textParts: string[] = [];
  let rootSeen = false;
  let rootClosed = false;
  let rootDims: ImageDimensions | undefined;
  let nodes = 0;
  let i = 0;
  const n = withoutComments.length;

  while (i < n) {
    if (withoutComments[i] !== "<") {
      const next = withoutComments.indexOf("<", i);
      const end = next === -1 ? n : next;
      const rawText = withoutComments.slice(i, end);
      if (rawText.trim().length > 0 && (!rootSeen || rootClosed)) {
        return { ok: false, error: "The SVG diagram contains text outside the root <svg> element." };
      }
      if (rootSeen && !rootClosed) {
        const decoded = decodeXmlEntities(rawText);
        const parent = stack[stack.length - 1];
        if (parent && TEXT_CONTAINERS.has(parent)) {
          const piece = decoded.replace(/\s+/g, " ").trim();
          if (piece) textParts.push(piece);
        }
        out.push(escapeXmlText(decoded));
      }
      i = end;
      continue;
    }

    if (rootClosed) {
      return { ok: false, error: "The SVG diagram must have a single root <svg> element." };
    }

    if (withoutComments[i + 1] === "/") {
      const closeEnd = withoutComments.indexOf(">", i + 2);
      if (closeEnd === -1) return { ok: false, error: "Malformed closing tag in SVG." };
      const rawName = withoutComments.slice(i + 2, closeEnd).trim();
      const canonical = ALLOWED_TAGS.get(rawName.toLowerCase());
      const top = stack.pop();
      if (!canonical || top !== canonical) {
        return { ok: false, error: `Unexpected closing tag </${rawName}> in SVG.` };
      }
      out.push(`</${canonical}>`);
      if (stack.length === 0) rootClosed = true;
      i = closeEnd + 1;
      continue;
    }

    let pos = i + 1;
    const nameStart = pos;
    while (pos < n && /[A-Za-z0-9:_-]/.test(withoutComments[pos]!)) pos++;
    const rawName = withoutComments.slice(nameStart, pos);
    if (!rawName) return { ok: false, error: "Malformed opening tag in SVG." };
    const canonical = ALLOWED_TAGS.get(rawName.toLowerCase());
    if (!canonical) {
      return { ok: false, error: `Disallowed SVG element: <${rawName}>.` };
    }
    if (!rootSeen) {
      if (canonical !== "svg") return { ok: false, error: "The diagram must start with a root <svg> element." };
      rootSeen = true;
    } else if (canonical === "svg") {
      return { ok: false, error: "Nested <svg> elements are not allowed." };
    }
    if (++nodes > MAX_SVG_NODES) {
      return { ok: false, error: `The SVG diagram has too many elements (maximum ${MAX_SVG_NODES}).` };
    }

    const attrs = new Map<string, string>();
    let selfClosing = false;
    while (pos < n) {
      while (pos < n && /\s/.test(withoutComments[pos]!)) pos++;
      if (pos >= n) return { ok: false, error: `Unclosed <${canonical}> tag in SVG.` };
      if (withoutComments[pos] === ">") {
        pos++;
        break;
      }
      if (withoutComments[pos] === "/" && withoutComments[pos + 1] === ">") {
        selfClosing = true;
        pos += 2;
        break;
      }
      const attrStart = pos;
      while (pos < n && /[A-Za-z0-9:_-]/.test(withoutComments[pos]!)) pos++;
      const rawAttr = withoutComments.slice(attrStart, pos);
      if (!rawAttr) return { ok: false, error: `Malformed attribute in <${canonical}>.` };
      while (pos < n && /\s/.test(withoutComments[pos]!)) pos++;
      if (withoutComments[pos] !== "=") {
        return { ok: false, error: `Attribute "${rawAttr}" in <${canonical}> must have a quoted value.` };
      }
      pos++;
      while (pos < n && /\s/.test(withoutComments[pos]!)) pos++;
      const quote = withoutComments[pos];
      if (quote !== '"' && quote !== "'") {
        return { ok: false, error: `Value of attribute "${rawAttr}" in <${canonical}> must be quoted.` };
      }
      pos++;
      const valStart = pos;
      const valEnd = withoutComments.indexOf(quote, valStart);
      if (valEnd === -1) return { ok: false, error: `Unclosed attribute value in <${canonical}>.` };
      const decodedVal = decodeXmlEntities(withoutComments.slice(valStart, valEnd)).trim();
      pos = valEnd + 1;

      const lowerAttr = rawAttr.toLowerCase();
      if (lowerAttr.startsWith("on")) {
        return { ok: false, error: `Disallowed event attribute in SVG: "${rawAttr}".` };
      }
      const canonicalAttr = ALLOWED_ATTRS.get(lowerAttr);
      if (!canonicalAttr) {
        return { ok: false, error: `Disallowed attribute in SVG: "${rawAttr}".` };
      }
      if (canonicalAttr === "xmlns") {
        if (canonical !== "svg" || decodedVal !== "http://www.w3.org/2000/svg") {
          return { ok: false, error: 'The xmlns attribute on <svg> must be "http://www.w3.org/2000/svg".' };
        }
        attrs.set("xmlns", "http://www.w3.org/2000/svg");
        continue;
      }
      if (FORBIDDEN_VALUE.test(decodedVal)) {
        return { ok: false, error: `Disallowed value in SVG attribute "${canonicalAttr}".` };
      }
      if (/url\s*\(/i.test(decodedVal)) {
        if (!URL_REF_ATTRS.has(canonicalAttr) || !LOCAL_URL_REF.test(decodedVal)) {
          return {
            ok: false,
            error: `Only local url(#id) references are allowed in SVG attribute "${canonicalAttr}".`,
          };
        }
      }
      attrs.set(canonicalAttr, decodedVal);
    }

    if (canonical === "svg") {
      const vb = attrs.get("viewBox");
      rootDims = vb ? parseViewBox(vb) : undefined;
      if (!rootDims) {
        return {
          ok: false,
          error: 'The <svg> element must include a valid numeric viewBox (for example viewBox="0 0 640 360").',
        };
      }
      attrs.set("xmlns", "http://www.w3.org/2000/svg");
    }

    const attrStr = [...attrs.entries()].map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join("");
    if (selfClosing) {
      out.push(`<${canonical}${attrStr}/>`);
      if (stack.length === 0) rootClosed = true;
    } else {
      if (stack.length + 1 > MAX_SVG_DEPTH) {
        return { ok: false, error: `The SVG diagram nests too deeply (maximum ${MAX_SVG_DEPTH}).` };
      }
      stack.push(canonical);
      out.push(`<${canonical}${attrStr}>`);
    }
    i = pos;
  }

  if (!rootSeen || !rootClosed || stack.length > 0 || !rootDims) {
    return { ok: false, error: "The SVG diagram is incomplete or has unclosed elements." };
  }

  const sanitized = out.join("");
  if (Buffer.byteLength(sanitized, "utf8") > MAX_SVG_BYTES) {
    return { ok: false, error: `The sanitized SVG exceeds the maximum of ${MAX_SVG_BYTES} bytes.` };
  }
  return { ok: true, svg: sanitized, text: textParts.join(" ").trim(), width: rootDims.width, height: rootDims.height };
}

const WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php";
const ALLOWED_WIKIMEDIA_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/svg+xml"]);
const OPEN_LICENSE_PATTERN = /\b(cc|public\s*domain|pd|cc0|gfdl|mit|apache|bsd|free\s*art|zero)\b/i;

function stripHtml(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeXmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, 240) : undefined;
}

interface WikimediaPage {
  title?: string;
  index?: number;
  imageinfo?: {
    url?: string;
    thumburl?: string;
    thumbmime?: string;
    mime?: string;
    width?: number;
    height?: number;
    thumbwidth?: number;
    thumbheight?: number;
    extmetadata?: Record<string, { value?: string }>;
  }[];
}

/**
 * Searches Wikimedia Commons for open-license photos and illustrations.
 * Returns verified 1280px thumbnail URLs alongside cleaned attribution and license metadata.
 */
export async function searchWikimediaImages(
  query: string,
  limit = 5,
  fetchImpl: typeof fetch = fetch,
): Promise<ReferenceImageResult[]> {
  const capped = Math.max(1, Math.min(10, Math.floor(limit)));
  const url = new URL(WIKIMEDIA_API);
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query.trim());
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrlimit", String(Math.min(20, capped * 3)));
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|mime|size|extmetadata");
  url.searchParams.set("iiurlwidth", "1280");
  url.searchParams.set("format", "json");

  const res = await fetchImpl(url.toString(), {
    headers: {
      accept: "application/json",
      "user-agent": "Mnemia/0.7 (+https://mnemia.app)",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`Wikimedia Commons responded ${res.status}`);
  }
  const data = (await res.json()) as { query?: { pages?: Record<string, WikimediaPage> } };
  const pages = Object.values(data.query?.pages ?? {}).sort((a, b) => (a.index ?? 999) - (b.index ?? 999));

  const results: ReferenceImageResult[] = [];
  for (const page of pages) {
    if (results.length >= capped) break;
    const info = page.imageinfo?.[0];
    if (!info) continue;
    const rawMime = info.mime ?? "";
    if (!ALLOWED_WIKIMEDIA_MIMES.has(rawMime)) continue;
    const chosenUrl = info.thumburl ?? info.url;
    if (!chosenUrl || !chosenUrl.startsWith("https://")) continue;
    const meta = info.extmetadata ?? {};
    const license = stripHtml(meta.LicenseShortName?.value);
    if (!license || !OPEN_LICENSE_PATTERN.test(license)) continue;
    const artist = stripHtml(meta.Artist?.value) ?? stripHtml(meta.Credit?.value);
    const attribution = artist ? `${artist} (Wikimedia Commons)` : "Wikimedia Commons";
    const description = stripHtml(meta.ImageDescription?.value);
    const chosenMime = info.thumburl ? (info.thumbmime ?? (rawMime === "image/svg+xml" ? "image/png" : rawMime)) : rawMime;
    const title = (page.title ?? "").replace(/^File:/i, "").replace(/\.[^.]+$/, "");
    results.push({
      title: title || query.trim(),
      url: chosenUrl,
      mimeType: chosenMime,
      ...(info.thumbwidth ?? info.width ? { width: info.thumbwidth ?? info.width } : {}),
      ...(info.thumbheight ?? info.height ? { height: info.thumbheight ?? info.height } : {}),
      attribution,
      license,
      ...(description ? { description } : {}),
    });
  }
  return results;
}
