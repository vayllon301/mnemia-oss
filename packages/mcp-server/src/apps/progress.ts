/**
 * App de progreso: las medidas que ya devuelve el servidor (racha, retención, resumen semanal y primeros intentos
 * por forma), en barras sencillas. Si hay una idea sugerida para practicar, un botón lo pide en el chat: practicar
 * no cuenta como repaso y lo lleva la conversación.
 */
export const PROGRESS_SCRIPT = String.raw`
(function () {
  "use strict";
  var M = window.Silgori, h = M.h, t = M.t;
  var FORMS = { recall: "Recordar", explain: "Explicar", apply: "Aplicar", connect: "Conectar", tell: "Contar" };
  var S = { phase: "loading", data: null, language: null, sent: false, error: null };

  function stat(label, value, sub) {
    return h("div", { class: "panel stat" }, [
      h("p", { class: "label muted", text: label }),
      h("p", { class: "big", text: value }),
      sub ? h("p", { class: "muted small", text: sub }) : null
    ]);
  }

  function bar(ok, miss, max) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "bar");
    svg.setAttribute("viewBox", "0 0 100 12");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    var scale = max > 0 ? 100 / max : 0;
    [["bg", 0, 100], ["ok", 0, ok * scale], ["miss", ok * scale, miss * scale]].forEach(function (r) {
      if (r[2] <= 0) return;
      var el = document.createElementNS(ns, "rect");
      el.setAttribute("class", r[0]);
      el.setAttribute("x", String(r[1]));
      el.setAttribute("y", "0");
      el.setAttribute("width", String(r[2]));
      el.setAttribute("height", "12");
      el.setAttribute("rx", "6");
      svg.appendChild(el);
    });
    return svg;
  }

  function byForm(list) {
    var rows = (list || []).filter(function (r) { return r && r.attempts > 0; });
    if (!rows.length) return null;
    var max = Math.max.apply(null, rows.map(function (r) { return r.attempts; }));
    return h("ul", { class: "list" }, rows.map(function (r) {
      return h("li", { class: "stack" }, [
        h("div", { class: "row" }, [
          h("span", { class: "label", text: t(FORMS[r.form] || "Recordar") }),
          h("span", { class: "muted small num", text: t("Intentos: {attempts} · {again}: {misses}", { attempts: r.attempts, again: t("grade:again"), misses: r.again }) })
        ]),
        bar(r.attempts - r.again, r.again, max)
      ]);
    }));
  }

  function week(w) {
    if (!w) return null;
    var dots = h("div", { class: "segments", "aria-hidden": "true" });
    for (var i = 0; i < 7; i++) dots.appendChild(h("span", { class: i < w.daysActive ? "done" : "" }));
    var hard = (w.difficulties || []).slice(0, 5);
    return h("section", { class: "panel stack" }, [
      h("h2", { class: "label", text: t("Esta semana") }),
      dots,
      h("p", { class: "num", text: t("Días con repasos: {n} de 7", { n: w.daysActive }) }),
      w.spacedSuccesses ? h("p", { class: "muted num", text: t("Recordadas tras días sin verlas: {n}", { n: w.spacedSuccesses }) }) : null,
      hard.length ? h("div", null, [
        h("p", { class: "label muted", text: t("Te costaron esta semana") }),
        h("ul", { class: "plain" }, hard.map(function (d) { return h("li", { text: d.title }); }))
      ]) : null
    ]);
  }

  function practice(p, w) {
    if (!p || !p.practiceIdeaId) return null;
    var known = ((w && w.difficulties) || []).filter(function (d) { return d.ideaId === p.practiceIdeaId; })[0];
    return h("section", { class: "panel stack" }, [
      known ? h("p", { class: "title", text: known.title }) : null,
      h("p", { class: "muted small", text: t("Practicar no cambia cuándo toca cada idea.") }),
      S.sent
        ? h("p", { class: "notice", role: "status", text: t("Mensaje enviado.") })
        : h("button", { class: "btn main", type: "button", onclick: askPractice, text: t("Practicar esa idea") })
    ]);
  }

  function askPractice() {
    S.error = null;
    M.sendMessage(t("Quiero practicar la idea que me sugiere Silgori.")).then(function () {
      S.sent = true;
      draw();
    }, function () {
      S.error = t("No se ha podido conectar con Silgori. Inténtalo otra vez.");
      draw();
    });
  }

  function draw() {
    var root;
    var d = S.data;
    if (S.phase === "loading" || !d) {
      root = h("div", null, [M.header(t("Tu progreso")), h("p", { class: "muted", text: S.phase === "error" ? t("No se ha podido conectar con Silgori. Inténtalo otra vez.") : t("Cargando…") })]);
    } else {
      var s = d.streak;
      var streakSub = s ? (s.todayDone ? t("Hoy ya cuenta") : t("Falta {n} repaso para hoy|Faltan {n} repasos para hoy", { n: s.remainingToday })) : null;
      var freezes = s && s.freezes ? t("{n} día de protección|{n} días de protección", { n: s.freezes }) : null;
      var forms = d.progress ? byForm(d.progress.byForm) : null;
      root = h("div", { class: "stack" }, [
        M.header(t("Tu progreso")),
        S.error ? h("p", { class: "notice error", role: "alert", text: S.error }) : null,
        h("div", { class: "stats" }, [
          s ? stat(t("Racha"), t("{n} día|{n} días", { n: s.days }), [streakSub, freezes].filter(Boolean).join(" · ")) : null,
          stat(t("Retención"), typeof d.retention === "number" ? M.percent(d.retention) : "—", typeof d.retention === "number" ? null : t("Sin datos todavía")),
          stat(t("Ideas activas"), String(d.active || 0)),
          stat(t("En la bandeja"), String(d.inbox || 0)),
          stat(t("Repasos"), String(d.reviews || 0))
        ]),
        s ? null : h("p", { class: "muted small", text: t("La racha y las medidas por día necesitan tu zona horaria.") }),
        week(d.weekly),
        forms ? h("section", { class: "panel stack" }, [h("h2", { class: "label", text: t("Primeros intentos por forma, últimos 30 días") }), forms]) : null,
        practice(d.progress, d.weekly)
      ]);
    }
    M.render(root);
  }

  M.start({
    name: "progress",
    onReady: function () { if (S.phase === "loading") draw(); },
    onContextChanged: function () { M.setLanguage(S.language); draw(); },
    onToolResult: function (result) {
      var data = M.data(result);
      if (!result || result.isError || !data) { S.phase = "error"; draw(); return; }
      S.data = data;
      S.phase = "ready";
      draw();
      // El idioma del cuaderno solo hace falta si el anfitrión no dice el suyo o no lo tenemos.
      if (!M.hostLanguage()) {
        M.callTool("list_notebooks", {}).then(function (list) {
          var all = Array.isArray(list) ? list : list && Array.isArray(list.notebooks) ? list.notebooks : [];
          var first = all[0] || null;
          S.language = first && first.language;
          M.setLanguage(S.language);
          draw();
        }, function () {});
      }
    }
  });
})();
`;
