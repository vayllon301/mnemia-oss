import { textsByLanguage } from "./i18n.js";

/**
 * Lo que comparten las apps MCP de Mnemia: la hoja de estilos de Marea, el puente con el anfitrión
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

// Marea (design/marca/README.md). Las variables del anfitrión (`--color-*`, `--font-sans`), si las da, mandan en
// fondo, texto y letra; los acentos, las calificaciones y las formas son siempre los de la marca.
const CSS = `
:root,[data-theme=dark]{
  --m-bg:#081B21;--m-surface:#0E2830;--m-raised:#13363F;--m-active:#19434E;
  --m-line:#F3EBDD1A;--m-line-strong:#F3EBDD2E;--m-text:#F3EBDD;--m-muted:#A4BFC4;
  --m-apricot:#FFB38A;--m-apricot-hover:#FFD2B8;--m-apricot-text:#FFB38A;
  --m-foam:#8FD1C7;--m-foam-text:#8FD1C7;--m-spark:#FFE08A;--m-spark-text:#FFE08A;
  --m-good:#86DBA9;--m-good-text:#86DBA9;--m-again:#F5959A;--m-again-text:#F5959A;
  --m-easy:#8FD1C7;--m-easy-text:#8FD1C7;--m-on-accent:#081B21;
  --m-again-bg:rgba(245,149,154,.15);--m-hard-bg:rgba(255,224,138,.15);--m-good-bg:rgba(134,219,169,.15);--m-easy-bg:rgba(143,209,199,.15);
  --m-shadow:inset 0 1px 0 rgba(243,235,221,.07);--m-shadow-sm:inset 0 1px 0 rgba(243,235,221,.07);
  color-scheme:dark;
}
[data-theme=light]{
  --m-bg:#F6F1E8;--m-surface:#FCFAF5;--m-raised:#FFFFFF;--m-active:#ECE4D6;
  --m-line:#0E28301A;--m-line-strong:#0E28302E;--m-text:#0E2830;--m-muted:#4A666C;
  --m-apricot:#E8804F;--m-apricot-hover:#EF9A70;--m-apricot-text:#A8461C;
  --m-foam:#2E8076;--m-foam-text:#1F6A60;--m-spark:#D99A1E;--m-spark-text:#855C00;
  --m-good:#3E9A68;--m-good-text:#24734A;--m-again:#D9575E;--m-again-text:#AE3540;
  --m-easy:#2E8076;--m-easy-text:#1F6A60;--m-on-accent:#081B21;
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
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.head{display:flex;align-items:center;gap:10px;margin:0 0 12px}
.head h1{font-size:17px;font-weight:600;letter-spacing:-.02em;margin:0;flex:1}
.mark{width:28px;height:23px;flex:none}
.mark .b{fill:var(--m-apricot)}.mark .l{stroke:var(--m-foam)}.mark .n{fill:var(--m-text)}.mark .s{fill:var(--m-spark)}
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
.grade[disabled],.reason[disabled]{opacity:.45;cursor:not-allowed}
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

// El símbolo de la marca (mnemia-simbolo.svg) con los colores de la paleta, para el claro y el oscuro.
const MARK = `<svg class="mark" viewBox="16 25.5 83.7 68" aria-hidden="true" focusable="false"><path class="b" d="M48.97 28.07C49.31 28.02 49.65 28 50 28C54.42 28 58 31.58 58 36V69.6Q51.64 69.6 47.09 72.47Q42.72 75.23 41.67 79.42Q41.38 80.58 41.82 81.31Q42.25 82.04 43.42 82.33Q45.75 82.91 46.33 80.58Q46.91 78.27 49.66 76.53Q53.03 74.4 58 74.4V83C58 87.42 54.42 91 50 91C49.65 91 49.31 90.98 48.97 90.93C47.28 91.62 45.43 92 43.5 92C35.49 92 29 85.51 29 77.5C29 76.49 29.1 75.51 29.3 74.56C22.53 72.9 17.5 66.78 17.5 59.5C17.5 52.22 22.53 46.1 29.3 44.44C29.1 43.49 29 42.51 29 41.5C29 33.49 35.49 27 43.5 27C45.43 27 47.28 27.38 48.97 28.07ZM27 54.4Q24.4 54.4 24.4 57Q24.4 59.6 27 59.6Q34.52 59.6 39.59 55.68Q44.66 51.76 45.57 45.37Q45.94 42.79 43.37 42.43Q40.79 42.06 40.43 44.63Q39.81 48.94 36.41 51.57Q32.74 54.4 27 54.4Z"/><g fill="none" class="l" stroke-width="4.4" stroke-linecap="round"><path d="M69 36L88 47M69 36L73 60M88 47L91 69M88 47L73 60M73 60L91 69M73 60L70 83M91 69L70 83"/></g><circle class="n" cx="69" cy="36" r="7.2"/><circle class="n" cx="88" cy="47" r="6.8"/><circle class="s" cx="73" cy="60" r="6.2"/><circle class="n" cx="91" cy="69" r="7.2"/><circle class="n" cx="70" cy="83" r="6.8"/></svg>`;

/**
 * El puente con el anfitrión y las utilidades de la página, en `window.Mnemia`. Es JavaScript de navegador en
 * texto: sin módulos ni sintaxis que dependa de una compilación.
 */
const RUNTIME = String.raw`
(function () {
  "use strict";
  var TEXTS = JSON.parse(document.getElementById("mnemia-texts").textContent);
  var M = (window.Mnemia = {});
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
  M.lang = function () { return lang; };
  M.t = function (key, vars) {
    var table = TEXTS[lang] || TEXTS.en;
    var s = table[key];
    if (s === undefined) s = TEXTS.en[key] !== undefined ? TEXTS.en[key] : key;
    if (s.indexOf("|") >= 0) {
      var parts = s.split("|");
      var n = vars && typeof vars.n === "number" ? vars.n : 0;
      var one = false;
      try { one = new Intl.PluralRules(lang).select(n) === "one"; } catch (e) { one = n === 1; }
      s = one ? parts[0] : parts[1];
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
    try { return new Intl.NumberFormat(lang, { style: "percent", maximumFractionDigits: 0 }).format(x); } catch (e) { return Math.round(x * 100) + "%"; }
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
    var mark = document.getElementById("mnemia-mark").content.firstElementChild.cloneNode(true);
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
  M.announce = function (text) {
    var live = document.getElementById("live");
    live.textContent = "";
    setTimeout(function () { live.textContent = text; }, 30);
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
          if (m.method === "ui/resource-teardown" && handlers.teardown) handlers.teardown();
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
    var view = result._meta && typeof result._meta === "object" ? result._meta["app.mnemia/view"] : null;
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
  /** Llama a una herramienta del servidor de Mnemia. Rechaza con "{ tool: texto }" si la herramienta falla. */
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
    M.on("ui/notifications/tool-cancelled", function () { if (app.onCancelled) app.onCancelled(); });
    M.on("ui/notifications/host-context-changed", function (p) { M.applyContext(p); if (app.onContextChanged) app.onContextChanged(); });
    M.applyContext({});
    if (window.ResizeObserver) new ResizeObserver(scheduleSize).observe(document.getElementById("app"));
    var ready = function (result) {
      M.host = result || {};
      M.applyContext(M.host.hostContext);
      M.setLanguage();
      if (app.onReady) app.onReady();
      M.notify("ui/notifications/initialized", {});
      scheduleSize();
    };
    M.request("ui/initialize", {
      protocolVersion: ${JSON.stringify(MCP_APPS_PROTOCOL_VERSION)},
      appInfo: { name: "mnemia-" + app.name, version: "__MNEMIA_APP_VERSION__" },
      appCapabilities: { availableDisplayModes: ["inline"] }
    }, 15000).then(ready, function () { ready(null); });
  };
})();
`;

// Marca para que las pruebas encuentren el código compartido sin depender de su texto.
const RUNTIME_MARK = "/* mnemia-app-runtime */";
// Los textos van como JSON en un <script type="application/json">: `<` escapado para que nada cierre la etiqueta.
const TEXTS_JSON = JSON.stringify(textsByLanguage()).replace(/</g, "\\u003c");
const escapeTitle = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Página completa de una app: estilos, textos, puente y el código de la app. */
export function appDocument(input: { name: string; title: string; version: string; script: string }): string {
  const safeVersion = JSON.stringify(input.version).replace(/</g, "\\u003c");
  const runtime = RUNTIME.replace('"__MNEMIA_APP_VERSION__"', safeVersion);
  return (
    `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">` +
    `<title>${escapeTitle(input.title)}</title><style>${CSS}</style></head><body>` +
    `<main id="app" class="app" aria-busy="true"></main><div id="live" class="sr-only" aria-live="polite"></div>` +
    `<template id="mnemia-mark">${MARK}</template>` +
    `<script type="application/json" id="mnemia-texts">${TEXTS_JSON}</script>` +
    `<script>${RUNTIME_MARK}${runtime}</script><script>${input.script}</script></body></html>`
  );
}
