/**
 * App de la bandeja: las ideas propuestas con sus tarjetas, para que la persona marque cuáles acepta o archiva.
 *
 * La pulsación de la persona es la decisión, así que la página escribe con herramientas que solo puede llamar
 * ella (`app_accept_ideas`, `app_archive_ideas`), con la versión que enseña de cada idea: si otra sesión la
 * cambió mientras tanto, no se toca y se vuelve a enseñar para decidir otra vez.
 */
export const INBOX_SCRIPT = String.raw`
(function () {
  "use strict";
  var M = window.Silgori, h = M.h, t = M.t;
  var FORMS = { recall: "Recordar", explain: "Explicar", apply: "Aplicar", connect: "Conectar", tell: "Contar" };
  var S = {
    phase: "loading",
    input: {},
    ideas: [],
    picked: Object.create(null),
    notebooks: Object.create(null),
    more: 0,
    busy: false,
    status: null,
    error: null,
    accepted: [],
    archived: [],
    interacted: false
  };

  function live() { return S.ideas.filter(function (i) { return i.stale !== "gone"; }); }
  function pickedIds() { return live().filter(function (i) { return S.picked[i.id]; }).map(function (i) { return i.id; }); }
  function versions(ids) {
    return ids.map(function (id) {
      var idea = S.ideas.filter(function (i) { return i.id === id; })[0];
      return { id: id, updatedAt: idea && idea.updatedAt ? idea.updatedAt : null };
    });
  }

  function fromFull(idea, extra) {
    return {
      id: idea.id, notebookId: idea.notebookId, title: idea.title, rubric: idea.rubric || [], cards: idea.cards || [],
      updatedAt: idea.updatedAt || null,
      conversationTitle: extra.conversationTitle || idea.conversationTitle,
      firstReviewFrom: extra.firstReviewFrom || idea.firstReviewFrom
    };
  }

  function loadNotebooks() {
    return M.callTool("list_notebooks", {}).then(function (list) {
      (Array.isArray(list) ? list : list && Array.isArray(list.notebooks) ? list.notebooks : []).forEach(function (n) { if (n && n.id) S.notebooks[n.id] = n; });
    }, function () { /* sin nombres de cuaderno */ });
  }

  function language() {
    var nb = S.notebooks[S.ideas.length ? S.ideas[0].notebookId : S.input.notebookId] || S.notebooks[Object.keys(S.notebooks)[0]];
    return nb && nb.language;
  }

  function settle() {
    M.setLanguage(language());
    S.phase = "list";
    draw();
  }

  function refresh(ids) {
    if (!ids.length) return Promise.resolve();
    return M.callTool("get_ideas", { ideaIds: ids }).then(function (r) {
      var found = Object.create(null);
      ((r && r.ideas) || []).forEach(function (i) { found[i.id] = i; });
      S.ideas = S.ideas.map(function (idea) {
        if (ids.indexOf(idea.id) < 0) return idea;
        var now = found[idea.id];
        if (!now || now.status !== "inbox") return Object.assign({}, idea, { stale: "gone" });
        return Object.assign(fromFull(now, idea), { stale: "changed" });
      });
      ids.forEach(function (id) { delete S.picked[id]; });
    }, function () {
      S.ideas = S.ideas.map(function (idea) { return ids.indexOf(idea.id) < 0 ? idea : Object.assign({}, idea, { stale: "changed" }); });
    });
  }

  function addPage(data, offset) {
    S.ideas = S.ideas.concat(data.ideas.map(function (i) { return fromFull(i, {}); }));
    S.more = Math.max(0, (data.total || 0) - data.ideas.length - offset);
  }

  /** Cuando no queda ninguna por decidir a la vista y hay más en la bandeja, trae las siguientes. */
  function loadMore() {
    if (live().length || !S.more) return;
    return M.callTool("list_inbox", { notebookId: S.input.notebookId, query: S.input.query, limit: S.input.limit })
      .then(function (data) { addPage(data, 0); }, function () { /* sigue a la vista cuántas quedan */ });
  }

  function act(kind) {
    var ids = pickedIds();
    if (!ids.length || S.busy) return;
    S.interacted = true;
    S.busy = true;
    S.status = null;
    S.error = null;
    draw();
    var tool = kind === "accept" ? "app_accept_ideas" : "app_archive_ideas";
    var stale = 0;
    // De 50 en 50: es lo que admite "get_ideas", con la que se refresca lo que no se pudo guardar.
    (function next(rest) {
      var batch = rest.slice(0, 50);
      if (!batch.length) return Promise.resolve();
      return M.callTool(tool, { ideas: versions(batch) }).then(function (r) {
        var done = (r && (kind === "accept" ? r.accepted : r.archived)) || [];
        var untouched = batch.filter(function (id) { return done.indexOf(id) < 0; });
        stale += untouched.length;
        if (kind === "accept") S.accepted = S.accepted.concat(done); else S.archived = S.archived.concat(done);
        S.ideas = S.ideas.filter(function (i) { return done.indexOf(i.id) < 0; });
        done.forEach(function (id) { delete S.picked[id]; });
        return refresh(untouched);
      }).then(function () { return next(rest.slice(50)); });
    })(ids).then(loadMore, function () {
      S.error = t("No se ha podido conectar con Silgori. Inténtalo otra vez.");
    }).then(function () {
      S.busy = false;
      var parts = [];
      if (S.accepted.length) parts.push(t("{n} aceptada|{n} aceptadas", { n: S.accepted.length }));
      if (S.archived.length) parts.push(t("{n} archivada|{n} archivadas", { n: S.archived.length }));
      S.status = parts.join(" · ");
      draw();
      tell(stale);
    });
  }

  function tell(staleCount) {
    var waiting = live().length;
    var text = "In Silgori's inbox view the person accepted " + S.accepted.length + " idea(s)" +
      (S.accepted.length ? " (" + S.accepted.join(", ") + ")" : "") + " and archived " + S.archived.length +
      (S.archived.length ? " (" + S.archived.join(", ") + ")" : "") + ". " + waiting + " idea(s) shown in the view are still in the inbox." +
      (staleCount ? " " + staleCount + " changed elsewhere and are shown again for a new decision." : "");
    M.updateModelContext(text, { accepted: S.accepted.slice(), archived: S.archived.slice(), stillInInbox: live().map(function (i) { return i.id; }) });
  }

  // ---- Pintar ----

  function cardEl(card) {
    return h("div", { class: "qa" }, [
      h("div", { class: "row" }, [h("span", { class: "chip", text: t(FORMS[card.form] || "Recordar") })]),
      h("p", { class: "label muted", text: t("Pregunta") }),
      h("p", { text: card.prompt }),
      M.media(card.media),
      typeof card.answer === "string"
        ? [h("p", { class: "label muted", text: t("Respuesta") }), h("p", { class: "a", text: card.answer })]
        : h("p", { class: "muted small", text: t("Sin respuesta propia: vale la rúbrica.") }),
      M.media(card.answerMedia)
    ]);
  }

  function ideaEl(idea, index) {
    var nb = S.notebooks[idea.notebookId];
    var id = "pick-" + index;
    var gone = idea.stale === "gone";
    var box = h("input", { type: "checkbox", id: id, disabled: gone || S.busy, "aria-describedby": idea.stale ? id + "-why" : null,
      onchange: function (e) { S.interacted = true; S.picked[idea.id] = e.target.checked; draw(); } });
    box.checked = Boolean(S.picked[idea.id]) && !gone;
    return h("li", null, [
      h("div", { class: "check" }, [
        box,
        h("div", { class: "stack grow" }, [
          h("label", { for: id, class: "title", text: idea.title }),
          h("div", { class: "row small" }, [
            nb ? h("span", { class: "chip foam", text: nb.title }) : null,
            idea.conversationTitle ? h("span", { class: "muted", text: idea.conversationTitle }) : null,
            idea.firstReviewFrom ? h("span", { class: "muted", text: t("Primer repaso: {date}", { date: M.date(idea.firstReviewFrom) }) }) : null
          ]),
          idea.stale ? h("p", { class: "notice warn", id: id + "-why", text: gone ? t("Ya no está en la bandeja.") : t("Ha cambiado en otra parte. Revísala y decide otra vez.") }) : null,
          gone ? null : idea.cards.map(cardEl),
          !gone && idea.rubric.length ? h("div", null, [
            h("p", { class: "label muted", text: t("Rúbrica") }),
            h("ul", { class: "plain" }, idea.rubric.map(function (p) { return h("li", { text: String(p) }); }))
          ]) : null
        ])
      ])
    ]);
  }

  function draw() {
    var root;
    if (S.phase === "loading") {
      root = h("div", null, [M.header(t("Bandeja")), h("p", { class: "muted", text: t("Cargando…") })]);
    } else if (S.phase === "nothing") {
      root = h("div", null, [M.header(t("Bandeja")), h("p", { class: "notice", role: "status", text: S.error || t("No se ha guardado nada.") })]);
    } else {
      var shown = live();
      var picked = pickedIds();
      var all = shown.length > 0 && picked.length === shown.length;
      var selectAll = h("input", { type: "checkbox", id: "pick-all", disabled: !shown.length || S.busy,
        onchange: function (e) { S.interacted = true; shown.forEach(function (i) { S.picked[i.id] = e.target.checked; }); draw(); } });
      selectAll.checked = all;
      root = h("div", { class: "stack", "aria-busy": S.busy ? "true" : null }, [
        M.header(t("Bandeja"), shown.length ? h("span", { class: "chip num", text: String(shown.length + S.more) }) : null),
        h("p", { class: "muted small", text: t("Entran en tus repasos cuando las aceptas.") }),
        S.status ? h("p", { class: "notice", role: "status", text: S.status }) : null,
        S.error ? h("p", { class: "notice error", role: "alert", text: S.error }) : null,
        S.ideas.length
          ? h("section", { class: "panel" }, [h("ul", { class: "list" }, S.ideas.map(ideaEl))])
          : S.more ? null : h("p", { class: "muted", text: t("La bandeja está vacía") }),
        S.more ? h("p", { class: "muted small num", text: t("Y {n} más en la bandeja.", { n: S.more }) }) : null,
        shown.length ? h("div", { class: "row" }, [
          h("label", { class: "check small", for: "pick-all" }, [selectAll, h("span", { text: t("Seleccionar todas") })]),
          h("span", { class: "grow" }),
          h("button", { class: "btn ghost", type: "button", disabled: !picked.length || S.busy, onclick: function () { act("archive"); }, text: t("Archivar seleccionadas") }),
          h("button", { class: "btn main", type: "button", disabled: !picked.length || S.busy, onclick: function () { act("accept"); },
            text: S.busy ? t("Guardando…") : t("Aceptar seleccionadas") })
        ]) : null
      ]);
    }
    var focused = document.activeElement && document.activeElement.id;
    M.render(root);
    if (S.interacted && focused) { var el = document.getElementById(focused); if (el) el.focus(); }
  }

  M.start({
    name: "inbox",
    onReady: function () { if (S.phase === "loading") draw(); },
    onContextChanged: function () { M.setLanguage(language()); draw(); },
    onToolInput: function (args) { S.input = args || {}; },
    onToolResult: function (result) {
      if (S.phase !== "loading") return;
      var data = M.data(result);
      if (!result || result.isError || !data) {
        S.phase = "nothing";
        loadNotebooks().then(function () {
          M.setLanguage(language());
          S.error = Array.isArray(S.input.ideas) ? t("No se ha guardado nada.") : t("No se ha podido conectar con Silgori. Inténtalo otra vez.");
          draw();
        });
        return;
      }
      if (Array.isArray(data.ideas)) {
        addPage(data, Number(S.input.offset) || 0);
        loadNotebooks().then(settle);
        return;
      }
      if (Array.isArray(data.ids)) {
        // Ideas recién propuestas: se leen enteras para enseñar sus tarjetas.
        var extra = { conversationTitle: S.input.conversationTitle, firstReviewFrom: data.firstReviewFrom };
        S.more = Math.max(0, data.ids.length - 50);
        Promise.all([M.callTool("get_ideas", { ideaIds: data.ids.slice(0, 50) }), loadNotebooks()]).then(function (r) {
          S.ideas = ((r[0] && r[0].ideas) || []).filter(function (i) { return i.status === "inbox"; }).map(function (i) { return fromFull(i, extra); });
          settle();
        }, function () {
          S.phase = "nothing";
          S.error = t("No se ha podido conectar con Silgori. Inténtalo otra vez.");
          draw();
        });
        return;
      }
      S.phase = "list";
      draw();
    }
  });
})();
`;
