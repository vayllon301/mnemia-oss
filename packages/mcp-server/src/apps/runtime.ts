import { textsByLanguage } from "./i18n.js";

/**
 * Lo que comparten las apps MCP de Silgori: la hoja de estilos de Marea, el puente con el anfitrión
 * (JSON-RPC 2.0 por `postMessage`, extensión MCP Apps 2026-01-26) y los textos en los cinco idiomas.
 *
 * Cada app es una página HTML autónoma: sin recursos externos salvo las imágenes de las tarjetas, que el
 * anfitrión solo deja cargar desde los orígenes declarados en la CSP del recurso. El código de la página va
 * como texto y construye el DOM con `textContent`, nunca con `innerHTML`: el contenido de las ideas lo
 * escribió una IA y no se interpreta como HTML.
 */

/** Tipo MIME de un recurso de interfaz MCP Apps. */
export const MCP_APP_MIME = "text/html;profile=mcp-app";
/** Versión del protocolo entre la página y el anfitrión que habla la página. */
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26";

// Tejido (design/marca/README.md). Las variables del anfitrión (`--color-*`, `--font-sans`), si las da, mandan en
// fondo, texto y letra; los acentos, las calificaciones y las formas son siempre los de la marca.
const CSS = `
:root,[data-theme=dark]{
  --m-bg:#02191D;--m-surface:#072528;--m-raised:#0E2D31;--m-active:#15383C;
  --m-line:#FAF6ED1A;--m-line-strong:#FAF6ED2E;--m-text:#FAF6ED;--m-muted:#AFC3C6;
  --m-apricot:#F7CE87;--m-apricot-hover:#FCDFAF;--m-apricot-text:#F7CE87;
  --m-foam:#93CFC7;--m-foam-text:#93CFC7;--m-spark:#FFD17D;--m-spark-text:#FFD17D;
  --m-good:#86DBA9;--m-good-text:#86DBA9;--m-again:#F5959A;--m-again-text:#F5959A;
  --m-easy:#97D9C5;--m-easy-text:#97D9C5;--m-on-accent:#211F2B;
  --m-again-bg:rgba(245,149,154,.15);--m-hard-bg:rgba(255,224,138,.15);--m-good-bg:rgba(134,219,169,.15);--m-easy-bg:rgba(143,209,199,.15);
  --m-shadow:inset 0 1px 0 rgba(243,235,221,.07);--m-shadow-sm:inset 0 1px 0 rgba(243,235,221,.07);
  color-scheme:dark;
}
[data-theme=light]{
  --m-bg:#FBF6EB;--m-surface:#FFFDF8;--m-raised:#FFFFFF;--m-active:#EFE7D8;
  --m-line:#02191D1A;--m-line-strong:#02191D2E;--m-text:#02191D;--m-muted:#4A6266;
  --m-apricot:#E1B25F;--m-apricot-hover:#F0C780;--m-apricot-text:#704F00;
  --m-foam:#227870;--m-foam-text:#115C55;--m-spark:#D99A1E;--m-spark-text:#795008;
  --m-good:#3E9A68;--m-good-text:#216645;--m-again:#D9575E;--m-again-text:#A02E3A;
  --m-easy:#237466;--m-easy-text:#185F54;--m-on-accent:#211F2B;
  --m-again-bg:#FBE3E4;--m-hard-bg:#FBEDCC;--m-good-bg:#DCF0E3;--m-easy-bg:#DDEFEC;
  --m-shadow:0 1px 2px rgba(14,40,48,.05),0 12px 32px -8px rgba(14,40,48,.14);
  --m-shadow-sm:0 1px 2px rgba(14,40,48,.05),0 6px 18px -6px rgba(14,40,48,.10);
  color-scheme:light;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--color-background-primary,var(--m-bg));color:var(--color-text-primary,var(--m-text));
  font-family:var(--font-sans,"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif);
  font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased}
.app{padding:16px;max-width:760px;margin:0 auto}
.head{display:flex;align-items:center;gap:10px;margin:0 0 12px}
.head h1{font-size:17px;font-weight:600;letter-spacing:-.02em;margin:0;flex:1}
.mark{width:30px;height:30px;flex:none;color:#f7ce87}
[data-theme=light] .mark{color:#9e710d}
.muted{color:var(--color-text-secondary,var(--m-muted))}
.small{font-size:14px}
.num{font-variant-numeric:tabular-nums}
.card{background:var(--color-background-secondary,var(--m-raised));border-radius:28px;padding:20px;box-shadow:var(--m-shadow)}
.panel{background:var(--color-background-secondary,var(--m-surface));border-radius:24px;padding:16px;box-shadow:var(--m-shadow-sm)}
.stack>*+*{margin-top:12px}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.grow{flex:1;min-width:0}
.chip{display:inline-flex;align-items:center;height:32px;padding:0 14px;border-radius:16px;font-size:14px;font-weight:600;
  background:var(--m-active);color:var(--color-text-primary,var(--m-text))}
.chip.foam{color:var(--m-foam-text)}
.btn{appearance:none;border:0;cursor:pointer;font:inherit;font-weight:600;font-size:15px;min-height:44px;padding:0 20px;border-radius:22px;
  background:var(--m-text);color:var(--m-bg);transition:transform .16s}
.btn:active{transform:scale(.97)}
.btn[disabled]{opacity:.45;cursor:not-allowed}
.btn.ghost{background:transparent;color:var(--color-text-primary,var(--m-text));box-shadow:inset 0 0 0 1.5px var(--m-line-strong)}
.btn.ghost:hover{box-shadow:inset 0 0 0 1.5px var(--m-foam)}
.btn.main{min-height:56px;border-radius:28px;font-size:17px;padding:0 28px;background:var(--m-apricot);color:var(--m-on-accent)}
.btn.main:hover{background:var(--m-apricot-hover)}
.btn.wide{width:100%}
:focus-visible{outline:2px solid var(--m-foam);outline-offset:2px}
.grades{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
@media (max-width:520px){.grades{grid-template-columns:repeat(2,1fr)}}
.grade{appearance:none;border:0;cursor:pointer;font:inherit;font-size:17px;font-weight:600;min-height:56px;border-radius:28px;transition:transform .16s}
.grade:active{transform:scale(.97)}
.grade.again{background:var(--m-again-bg);color:var(--m-again-text);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--m-again) 40%,transparent)}
.grade.hard{background:var(--m-hard-bg);color:var(--m-spark-text);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--m-spark) 40%,transparent)}
.grade.good{background:var(--m-good-bg);color:var(--m-good-text);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--m-good) 40%,transparent)}
.grade.easy{background:var(--m-easy-bg);color:var(--m-easy-text);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--m-easy) 40%,transparent)}
.grade[disabled]{opacity:.45;cursor:not-allowed}
.prompt{font-size:22px;font-weight:600;letter-spacing:-.02em;line-height:1.3;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.answer{border-top:2px solid var(--m-apricot);padding-top:14px;animation:draw .7s cubic-bezier(.2,.8,.2,1) both}
.answer .label{color:var(--m-apricot-text);font-size:14px;font-weight:600;margin:0}
.answer .text{font-size:17px;white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 0}
.label{font-size:14px;font-weight:600;margin:0}
ul.plain{margin:4px 0 0;padding-left:20px}
textarea{width:100%;min-height:96px;resize:vertical;font:inherit;color:inherit;background:var(--color-background-primary,var(--m-bg));
  border:0;border-radius:16px;padding:12px 14px;box-shadow:inset 0 0 0 1.5px var(--m-line-strong)}
textarea:focus{box-shadow:inset 0 0 0 1.5px var(--m-foam);outline:none}
figure{margin:0}
figure img{display:block;max-width:100%;max-height:320px;border-radius:16px;background:var(--m-active)}
figcaption{font-size:13px;margin-top:4px}
.segments{display:flex;gap:4px;margin:0 0 12px}
.segments span{flex:1;height:6px;border-radius:3px;background:var(--m-line-strong);overflow:hidden;position:relative}
.segments span.done{background:var(--m-spark)}
.segments span.half::after{content:"";position:absolute;inset:0 50% 0 0;background:var(--m-spark)}
.notice{border-radius:16px;padding:10px 14px;background:var(--m-active);font-size:14px}
.notice.warn{color:var(--m-spark-text)}
.notice.error{color:var(--m-again-text)}
.list{list-style:none;margin:0;padding:0}
.list>li{padding:14px 0;border-top:1px solid var(--m-line)}
.list>li:first-child{border-top:0;padding-top:0}
.check{display:flex;gap:12px;align-items:flex-start}
.check input{width:22px;height:22px;margin:2px 0 0;accent-color:var(--m-apricot);flex:none}
.title{font-weight:600;font-size:16px;margin:0;overflow-wrap:anywhere}
.qa{margin:8px 0 0;padding:10px 14px;border-radius:16px;background:var(--color-background-primary,var(--m-surface))}
.qa p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.qa .a{margin-top:4px;color:var(--m-apricot-text)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:8px}
.stat .big{font-size:28px;font-weight:600;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.bar{display:block;width:100%;height:12px}
.bar .bg{fill:var(--m-line-strong)}.bar .ok{fill:var(--m-foam)}.bar .miss{fill:var(--m-again)}
.ring{width:88px;height:88px;flex:none}
.ring .bg{stroke:var(--m-line-strong)}.ring .fg{stroke:var(--m-spark)}
.enter{animation:enter .5s cubic-bezier(.2,.8,.2,1) both}
@keyframes enter{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
@keyframes draw{from{border-top-color:transparent}to{border-top-color:var(--m-apricot)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

// El símbolo de la marca (la S de hilo) en coral sobre oscuro y rojo sobre claro.
const MARK = `<svg class="mark" viewBox="0 0 120 120" aria-hidden="true" focusable="false"><g transform="translate(10 5)" fill="currentColor"><path d="M9.63 42.01Q15 41.68 20.1 41.24Q22 47.6 27.3 52.61Q18.6 53.48 10.37 53.99A6 6 0 0 1 9.63 42.01ZM80 21C80 28.5 64 35.1 42 38.8Q46 42.3 58.2 47.95C78 42.94 92 34.6 92 21L86 19Z"/><path transform="rotate(180 50 55)" d="M9.63 42.01Q15 41.68 20.1 41.24Q22 47.6 27.3 52.61Q18.6 53.48 10.37 53.99A6 6 0 0 1 9.63 42.01ZM80 21C80 28.5 64 35.1 42 38.8Q46 42.3 58.2 47.95C78 42.94 92 34.6 92 21L86 19Z"/><path fill="none" stroke="currentColor" stroke-width="12" d="M86 21C86 -3 29 9 29 34C29 55 71 55 71 76C71 101 14 113 14 89"/></g></svg>`;

/**
 * El puente con el anfitrión y las utilidades de la página, en `window.Silgori`. Es JavaScript de navegador en
 * texto: sin módulos ni sintaxis que dependa de una compilación.
 */
const RUNTIME = String.raw`
(function () {
  "use strict";
  var TEXTS = JSON.parse(document.getElementById("silgori-texts").textContent);
  var M = (window.Silgori = {});
  var lang = "en";
  var pending = Object.create(null);
  var nextId = 1;
  var handlers = Object.create(null);
  var ctx = {};

  function supported(code) {
    var c = String(code || "").toLowerCase();
    if (c.indexOf("es") === 0) return "es";
    if (c.indexOf("pt") === 0) return "pt-BR";
    if (c.indexOf("fr") === 0) return "fr";
    if (c.indexOf("de") === 0) return "de";
    if (c.indexOf("en") === 0) return "en";
    return null;
  }
  M.hostLanguage = function () { return supported(ctx.locale); };
  /** Idioma de la interfaz: el del anfitrión si lo tenemos; si no, el del cuaderno; si no, inglés. */
  M.setLanguage = function (fallback) {
    lang = M.hostLanguage() || supported(fallback) || "en";
    document.documentElement.lang = lang;
    return lang;
  };
  M.t = function (key, vars) {
    var table = TEXTS[lang] || TEXTS.en;
    var s = table[key];
    if (s === undefined) s = TEXTS.en[key] !== undefined ? TEXTS.en[key] : key;
    if (s.indexOf("|") >= 0) {
      var parts = s.split("|");
      var n = vars && typeof vars.n === "number" ? vars.n : 0;
      s = new Intl.PluralRules(lang).select(n) === "one" ? parts[0] : parts[1];
    }
    if (vars) s = s.replace(/\{(\w+)\}/g, function (m, k) { return vars[k] !== undefined ? String(vars[k]) : m; });
    return s;
  };
  M.date = function (iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var opts = { dateStyle: "medium" };
    if (ctx.timeZone) opts.timeZone = ctx.timeZone;
    try { return new Intl.DateTimeFormat(lang, opts).format(d); } catch (e) { return d.toISOString().slice(0, 10); }
  };
  M.percent = function (x) {
    return new Intl.NumberFormat(lang, { style: "percent", maximumFractionDigits: 0 }).format(x);
  };

  /** Crea un elemento. El texto siempre va como texto: nada de HTML desde los datos. */
  M.h = function (tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = v;
        else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    (function add(list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c === null || c === undefined || c === false) continue;
        if (Array.isArray(c)) add(c);
        else el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
      }
    })(kids || []);
    return el;
  };
  M.header = function (title, extra) {
    var mark = document.getElementById("silgori-mark").content.firstElementChild.cloneNode(true);
    return M.h("header", { class: "head" }, [mark, M.h("h1", { text: title }), extra || null]);
  };
  /** Imágenes, audio o vídeo de una tarjeta. Solo https: lo demás no se pinta. */
  M.media = function (list) {
    var out = [];
    (list || []).forEach(function (m) {
      if (!m || typeof m.url !== "string" || m.url.indexOf("https://") !== 0) return;
      var alt = typeof m.alt === "string" && m.alt ? m.alt : M.t("Imagen");
      var el;
      if (m.kind === "audio") el = M.h("audio", { controls: true, src: m.url, "aria-label": alt });
      else if (m.kind === "video") el = M.h("video", { controls: true, src: m.url, "aria-label": alt });
      else el = M.h("img", { src: m.url, alt: alt, loading: "lazy", referrerpolicy: "no-referrer" });
      var credit = [m.attribution, m.license].filter(function (x) { return typeof x === "string" && x; }).join(" · ");
      out.push(M.h("figure", null, [el, credit ? M.h("figcaption", { class: "muted", text: credit }) : null]));
    });
    return out;
  };

  // ---- Puente JSON-RPC con el anfitrión ----
  function post(msg) {
    if (!window.parent || window.parent === window) return;
    try { window.parent.postMessage(msg, "*"); } catch (e) { /* sin anfitrión */ }
  }
  window.addEventListener("message", function (ev) {
    if (!window.parent || window.parent === window || ev.source !== window.parent) return;
    var m = ev.data;
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return;
    if (typeof m.method === "string") {
      if (m.id !== undefined && m.id !== null) {
        if (m.method === "ui/resource-teardown" || m.method === "ping") {
          post({ jsonrpc: "2.0", id: m.id, result: {} });
        } else {
          post({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
        }
        return;
      }
      var h = handlers[m.method];
      if (h) { try { h(m.params || {}); } catch (e) { console.error(e); } }
      return;
    }
    if (m.id !== undefined && pending[m.id]) {
      var p = pending[m.id];
      delete pending[m.id];
      if (m.error) p.reject(m.error); else p.resolve(m.result);
    }
  });
  M.request = function (method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      var timer = setTimeout(function () {
        if (pending[id]) { delete pending[id]; reject({ code: -32001, message: "Request timed out" }); }
      }, timeoutMs || 60000);
      pending[id] = {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); }
      };
      post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    });
  };
  M.notify = function (method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); };
  M.on = function (method, fn) { handlers[method] = fn; };

  /** Datos de un resultado de herramienta: "structuredContent" (más lo que trae solo para la vista en "_meta") o, si
   * no hay, el JSON del texto. */
  M.data = function (result) {
    if (!result || typeof result !== "object") return null;
    var view = result._meta && typeof result._meta === "object" ? result._meta["app.silgori/view"] : null;
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return view && typeof view === "object" ? Object.assign({}, result.structuredContent, view) : result.structuredContent;
    }
    var content = Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < content.length; i++) {
      if (content[i] && content[i].type === "text") {
        try { var v = JSON.parse(content[i].text); if (v && typeof v === "object") return v; } catch (e) { /* texto */ }
      }
    }
    return null;
  };
  M.errorText = function (result) {
    var content = result && Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < content.length; i++) if (content[i] && content[i].type === "text") return String(content[i].text);
    return "";
  };
  /** Llama a una herramienta del servidor de Silgori. Rechaza con "{ tool: texto }" si la herramienta falla. */
  M.callTool = function (name, args) {
    return M.request("tools/call", { name: name, arguments: args || {} }).then(function (result) {
      if (!result || result.isError) throw { tool: M.errorText(result) };
      return M.data(result);
    });
  };
  M.updateModelContext = function (text, structured) {
    var params = { content: [{ type: "text", text: text }] };
    if (structured) params.structuredContent = structured;
    return M.request("ui/update-model-context", params).catch(function () { return null; });
  };
  M.sendMessage = function (text) {
    return M.request("ui/message", { role: "user", content: [{ type: "text", text: text }] });
  };

  // ---- Aspecto: tema, variables y letras del anfitrión ----
  M.applyContext = function (c) {
    if (c && typeof c === "object") for (var k in c) ctx[k] = c[k];
    var theme = ctx.theme === "light" || ctx.theme === "dark" ? ctx.theme
      : (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    var root = document.documentElement;
    root.setAttribute("data-theme", theme);
    var vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (var name in vars) {
        if (/^--[a-zA-Z0-9-]+$/.test(name) && typeof vars[name] === "string") root.style.setProperty(name, vars[name]);
      }
    }
    var fonts = ctx.styles && ctx.styles.css && ctx.styles.css.fonts;
    if (typeof fonts === "string") {
      var tag = document.getElementById("host-fonts");
      if (!tag) { tag = document.createElement("style"); tag.id = "host-fonts"; document.head.appendChild(tag); }
      tag.textContent = fonts;
    }
    var inset = ctx.safeAreaInsets;
    if (inset && typeof inset === "object") {
      document.body.style.padding = [inset.top, inset.right, inset.bottom, inset.left].map(function (x) { return (Number(x) || 0) + "px"; }).join(" ");
    }
  };

  // ---- Tamaño: el anfitrión ajusta el alto del marco a lo que mide la página ----
  var lastSize = "";
  M.reportSize = function () {
    // El cuerpo entero: lleva como relleno los márgenes seguros que pide el anfitrión.
    var box = document.body.getBoundingClientRect();
    var height = Math.ceil(box.height + 2);
    var width = Math.ceil(document.documentElement.scrollWidth || box.width);
    var key = width + "x" + height;
    if (key === lastSize || height <= 2) return;
    lastSize = key;
    M.notify("ui/notifications/size-changed", { width: width, height: height });
  };
  var scheduled = false;
  function scheduleSize() {
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || setTimeout)(function () { scheduled = false; M.reportSize(); });
  }

  M.render = function (node) {
    var root = document.getElementById("app");
    root.removeAttribute("aria-busy");
    root.replaceChildren(node);
    scheduleSize();
  };

  /**
   * Arranca la app: "ui/initialize", aplica el contexto del anfitrión y avisa con "initialized". Los
   * resultados de la herramienta llegan después por "ui/notifications/tool-result".
   */
  M.start = function (app) {
    M.on("ui/notifications/tool-input", function (p) { if (app.onToolInput) app.onToolInput(p.arguments || {}); });
    M.on("ui/notifications/tool-result", function (p) { app.onToolResult(p); });
    M.on("ui/notifications/host-context-changed", function (p) { M.applyContext(p); if (app.onContextChanged) app.onContextChanged(); });
    M.applyContext({});
    if (window.ResizeObserver) new ResizeObserver(scheduleSize).observe(document.getElementById("app"));
    var ready = function (result) {
      M.applyContext(result && result.hostContext);
      M.setLanguage();
      if (app.onReady) app.onReady();
      M.notify("ui/notifications/initialized", {});
      scheduleSize();
    };
    M.request("ui/initialize", {
      protocolVersion: ${JSON.stringify(MCP_APPS_PROTOCOL_VERSION)},
      appInfo: { name: "silgori-" + app.name, version: "__SILGORI_APP_VERSION__" },
      appCapabilities: { availableDisplayModes: ["inline"] }
    }, 15000).then(ready, function () { ready(null); });
  };
})();
`;

// Los textos van como JSON en un <script type="application/json">: `<` escapado para que nada cierre la etiqueta.
const TEXTS_JSON = JSON.stringify(textsByLanguage()).replace(/</g, "\\u003c");

/** Página completa de una app: estilos, textos, puente y el código de la app. */
export function appDocument(input: { name: string; title: string; version: string; script: string }): string {
  const runtime = RUNTIME.replace('"__SILGORI_APP_VERSION__"', JSON.stringify(input.version));
  return (
    `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">` +
    `<title>${input.title}</title><style>${CSS}</style></head><body>` +
    `<main id="app" class="app" aria-busy="true"></main>` +
    `<template id="silgori-mark">${MARK}</template>` +
    `<script type="application/json" id="silgori-texts">${TEXTS_JSON}</script>` +
    `<script>${runtime}</script><script>${input.script}</script></body></html>`
  );
}
