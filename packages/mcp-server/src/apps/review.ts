/**
 * App de repaso: la vista en la que la persona intenta recordar, ve la respuesta y se califica.
 *
 * El modelo nunca ve la respuesta: la página la pide al servidor (`reveal_answer`) y guarda la calificación con una
 * herramienta que solo puede llamar la app (`app_submit_grade`); los resultados de esas llamadas van a la página,
 * no al modelo. Al terminar, la página le cuenta al modelo cuántos repasos hubo y qué preguntas, por su orden, se
 * calificaron «Otra vez», sin preguntas ni respuestas.
 */
export const REVIEW_SCRIPT = String.raw`
(function () {
  "use strict";
  var M = window.Silgori, h = M.h, t = M.t;
  var GRADES = ["again", "hard", "good", "easy"];
  var REASONS = ["forgot", "confused", "could_not_apply", "did_not_understand", "unclear_card"];
  var FORMS = { recall: "Recordar", explain: "Explicar", apply: "Aplicar", connect: "Conectar", tell: "Contar" };
  var S = {
    phase: "loading",
    data: null,
    revealed: null,
    typed: "",
    notice: null,
    error: null,
    asked: 0,
    counts: { again: 0, hard: 0, good: 0, easy: 0 },
    firstTotal: 0,
    firstRecalled: 0,
    missed: [],
    missedPrompts: [],
    endedEarly: false,
    interacted: false,
    opened: false
  };

  function question() { return S.data && S.data.question; }
  function remaining() { var p = S.data && S.data.progress; return p ? Number(p.remaining) || 0 : 0; }
  function answered() { var p = S.data && S.data.progress; return p ? Number(p.answered) || 0 : 0; }
  function reviewed() { return S.counts.again + S.counts.hard + S.counts.good + S.counts.easy; }

  function failure(err, retry) {
    var text = err && typeof err.tool === "string" ? err.tool : "";
    if (/session/i.test(text)) S.error = { text: t("Esta sesión ya no puede seguir: empieza otra.") };
    else S.error = { text: t("No se ha podido conectar con Silgori. Inténtalo otra vez."), retry: retry };
    S.phase = "error";
    draw();
  }

  function showQuestion(next) {
    S.data = next;
    S.revealed = null;
    S.typed = "";
    S.asked += 1;
    S.phase = "question";
    draw();
    if (!S.opened) {
      S.opened = true;
      M.updateModelContext(
        "Silgori's review view is open in this conversation: the person answers, reveals and grades each question in it (" +
          remaining() + " to go). Answers are shown only to the person, not in chat."
      );
    }
  }

  function reveal() {
    var session = S.data.session;
    S.interacted = true;
    S.phase = "saving";
    draw();
    M.callTool("reveal_answer", { session: session }).then(function (r) {
      if (!r) throw { tool: "" };
      S.notice = null;
      if (r.skipped && r.question) {
        // La idea dejó de estar activa o la sesión siguió en otro chat: se pasa a la siguiente sin enseñar nada.
        S.asked -= 1;
        S.notice = { kind: "warn", text: r.reason === "step_already_done" ? t("Este repaso ha avanzado en otra conversación.") : t("Se ha saltado una idea que ya no está activa.") };
        showQuestion({ session: r.session, question: r.question, progress: r.progress, language: S.data.language });
        return;
      }
      if (!r.question && r.sessionFinished) { finish(false); return; }
      S.data.session = r.session;
      S.revealed = r;
      S.phase = "answer";
      draw();
    }, function (err) { failure(err, reveal); });
  }

  function choose(grade) {
    var q = question();
    S.interacted = true;
    if (grade === "again" && q && !q.bridge && ((Number(q.lapses) || 0) > 0 || (Number(q.failuresInSession) || 0) > 0)) {
      // Fallo repetido: se ofrece, una vez y sin obligar, decir por qué.
      S.phase = "reason";
      draw();
      return;
    }
    submit(grade);
  }

  function submit(grade, reason, revealedAgain) {
    var q = question();
    var args = { session: S.data.session, grade: grade };
    if (reason) args.failureReason = reason;
    S.phase = "saving";
    draw();
    M.callTool("app_submit_grade", args).then(function (r) {
      if (!r) throw { tool: "" };
      S.notice = null;
      if (r.recorded === false) {
        S.notice = { kind: "warn", text: t("Se ha saltado una idea que ya no está activa.") };
      } else {
        S.counts[grade] += 1;
        if (!q.bridge && !(Number(q.failuresInSession) > 0)) {
          S.firstTotal += 1;
          if (grade !== "again") S.firstRecalled += 1;
        }
        if (grade === "again") { S.missed.push(S.asked); S.missedPrompts.push(q.prompt); }
        if (r.feedback && r.feedback.repeatInSession) S.notice = { kind: "info", text: t("Volverá en esta sesión.") };
      }
      if (r.sessionFinished || !r.question) { finish(false); return; }
      showQuestion({ session: r.session, question: r.question, progress: r.progress, language: S.data.language });
    }, function (err) {
      var retry = function () { submit(grade, reason); };
      // Otro chat retomó la sesión y hay que revelar otra vez. Aquí la persona ya vio la respuesta: su calificación vale.
      if (!revealedAgain && err && /not been revealed/.test(err.tool)) {
        M.callTool("reveal_answer", { session: args.session }).then(function () { submit(grade, reason, true); }, function (e) { failure(e, retry); });
      } else if (err && /recorded with another grade/.test(err.tool)) {
        // Se calificó distinto en otro chat y vale lo de allí: «reveal» ve que este paso ya está hecho y sigue con el siguiente.
        reveal();
      } else failure(err, retry);
    });
  }

  function finish(early) {
    S.endedEarly = early;
    S.phase = "done";
    var left = early ? remaining() : 0;
    draw();
    var c = S.counts;
    var text =
      "Silgori review in the interactive view " + (early ? "stopped by the person" : "finished") + ": " +
      reviewed() + " reviews recorded (again " + c.again + ", hard " + c.hard + ", good " + c.good + ", easy " + c.easy + ")." +
      (S.missed.length ? " Graded Again: question" + (S.missed.length > 1 ? "s " : " ") + S.missed.join(", ") + " in the order they were asked." : "") +
      (left ? " " + left + " left unanswered." : "") +
      " The person saw the answers in the view; they were not shared in chat.";
    M.updateModelContext(text, {
      reviewed: reviewed(),
      grades: { again: c.again, hard: c.hard, good: c.good, easy: c.easy },
      missedPositions: S.missed.slice(),
      finished: !early,
      left: left
    });
  }

  // ---- Pintar ----

  function segments() {
    var total = answered() + remaining();
    if (total <= 0 || total > 40) return null;
    var bar = h("div", { class: "segments", role: "progressbar", "aria-label": t("Progreso de la sesión"),
      "aria-valuemin": "0", "aria-valuemax": String(total), "aria-valuenow": String(answered()) });
    for (var i = 0; i < total; i++) {
      var cls = i < answered() ? "done" : i === answered() && S.revealed ? "half" : "";
      bar.appendChild(h("span", { class: cls }));
    }
    return bar;
  }

  function top() {
    var q = question();
    var pace = q && q.pace === "deep" ? t("Profundo") : t("Ligero");
    var total = answered() + remaining();
    var count = total > 0 ? h("span", { class: "muted small num", text: t("{n} de {total}", { n: Math.min(answered() + 1, total), total: total }) }) : null;
    return [M.header(t("Repaso"), h("div", { class: "row" }, [h("span", { class: "chip foam", text: pace }), count])), segments()];
  }

  function noticeEl() {
    if (!S.notice) return null;
    return h("p", { class: "notice " + (S.notice.kind === "warn" ? "warn" : ""), role: "status", text: S.notice.text });
  }

  function questionCard() {
    var q = question();
    var busy = S.phase === "saving";
    var deep = q.pace === "deep";
    var head = h("div", { class: "row" }, [
      h("span", { class: "chip", text: t(FORMS[q.form] || "Recordar") }),
      q.bridge ? h("span", { class: "chip foam", text: t("Tarjeta puente") }) : null
    ]);
    var prompt = h("h2", { class: "prompt", id: "prompt", tabindex: "-1", text: q.prompt });
    var parts = [head, prompt, M.media(q.media)];
    if (q.bridge) parts.push(h("p", { class: "muted small", text: t("Una pregunta más a fondo para terminar. Puedes saltarla.") }));
    if (!S.revealed) {
      if (deep) {
        var area = h("textarea", { id: "typed", "aria-describedby": "typed-note", oninput: function (e) { S.typed = e.target.value; } });
        area.value = S.typed;
        if (busy) area.setAttribute("disabled", "");
        parts.push(h("div", null, [
          h("label", { class: "label", for: "typed", text: t("Tu respuesta (escríbela o piénsala)") }),
          area,
          h("p", { class: "muted small", id: "typed-note", text: t("Solo la ves tú: no se envía a nadie.") })
        ]));
      } else {
        parts.push(h("p", { class: "muted small", text: t("Piensa la respuesta antes de mirarla.") }));
      }
      parts.push(h("button", { class: "btn main wide", type: "button", disabled: busy, "aria-busy": busy ? "true" : null,
        onclick: reveal, text: busy ? t("Cargando…") : t("Mostrar respuesta") }));
      if (q.bridge) parts.push(h("button", { class: "btn ghost", type: "button", disabled: busy, onclick: function () { finish(false); }, text: t("Saltar") }));
    } else {
      parts.push(answerBlock());
    }
    return h("section", { class: "card stack enter", "aria-labelledby": "prompt" }, parts);
  }

  function answerBlock() {
    var r = S.revealed;
    var busy = S.phase === "saving";
    var out = [];
    if (typeof r.answer === "string") {
      out.push(h("div", null, [h("p", { class: "label", text: t("Respuesta") }), h("p", { class: "text", text: r.answer })]));
    }
    out.push(M.media(r.answerMedia));
    if (typeof r.title === "string") {
      out.push(h("div", null, [h("p", { class: "label muted", text: t("Idea") }), h("p", { class: "title", text: r.title })]));
    }
    if (Array.isArray(r.rubric) && r.rubric.length) {
      out.push(h("div", null, [
        h("p", { class: "label muted", text: t("Lo que debe tener una buena respuesta:") }),
        h("ul", { class: "plain" }, r.rubric.map(function (p) { return h("li", { text: String(p) }); }))
      ]));
    }
    if (S.typed.trim()) {
      out.push(h("div", { class: "qa" }, [h("p", { class: "label muted", text: t("Tu respuesta") }), h("p", { text: S.typed })]));
    }
    var block = h("div", { class: "answer stack", id: "answer", tabindex: "-1" }, out);
    if (S.phase === "reason") {
      block.appendChild(h("div", { class: "stack" }, [
        h("p", { class: "label", id: "why", text: t("¿Por qué? (opcional)") }),
        h("div", { class: "row", role: "group", "aria-labelledby": "why" }, REASONS.map(function (reason) {
          return h("button", { class: "btn ghost", type: "button", onclick: function () { submit("again", reason); }, text: t("reason:" + reason) });
        })),
        h("button", { class: "btn", type: "button", onclick: function () { submit("again"); }, text: t("Guardar sin motivo") })
      ]));
      return block;
    }
    block.appendChild(h("p", { class: "label", id: "how", text: t("¿Cómo te ha ido? La calificación la pones tú.") }));
    block.appendChild(h("div", { class: "grades", role: "group", "aria-labelledby": "how" }, GRADES.map(function (g, i) {
      return h("button", { class: "grade " + g, type: "button", disabled: busy, "aria-keyshortcuts": String(i + 1), "data-grade": g,
        onclick: function () { choose(g); }, text: t("grade:" + g) });
    })));
    return block;
  }

  function ring(part, total) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 88 88");
    svg.setAttribute("class", "ring");
    svg.setAttribute("aria-hidden", "true");
    var r = 38, len = 2 * Math.PI * r;
    [["bg", len], ["fg", total > 0 ? (len * part) / total : 0]].forEach(function (c) {
      var el = document.createElementNS(ns, "circle");
      el.setAttribute("cx", "44"); el.setAttribute("cy", "44"); el.setAttribute("r", String(r));
      el.setAttribute("fill", "none"); el.setAttribute("stroke-width", "8"); el.setAttribute("stroke-linecap", "round");
      el.setAttribute("class", c[0]);
      el.setAttribute("stroke-dasharray", c[1] + " " + len);
      el.setAttribute("transform", "rotate(-90 44 44)");
      svg.appendChild(el);
    });
    return svg;
  }

  function summary() {
    var parts = [
      h("h2", { class: "prompt", id: "done", tabindex: "-1", text: S.endedEarly ? t("Sesión terminada aquí") : t("Sesión terminada.") }),
      h("div", { class: "row" }, [
        ring(S.firstRecalled, S.firstTotal),
        h("div", null, [
          h("p", { class: "title num", text: t("{n} repaso|{n} repasos", { n: reviewed() }) }),
          S.firstTotal ? h("p", { class: "muted num", text: t("Recordadas a la primera: {recalled} de {total}", { recalled: S.firstRecalled, total: S.firstTotal }) }) : null
        ])
      ]),
      h("div", { class: "row" }, GRADES.map(function (g) {
        return h("span", { class: "chip num", text: t("grade:" + g) + " · " + S.counts[g] });
      }))
    ];
    if (S.missedPrompts.length) {
      parts.push(h("div", null, [
        h("p", { class: "label muted", text: t("Con «{grade}»", { grade: t("grade:again") }) }),
        h("ul", { class: "plain" }, S.missedPrompts.map(function (p) { return h("li", { text: p }); }))
      ]));
    }
    return h("section", { class: "card stack enter", "aria-labelledby": "done" }, parts);
  }

  function emptyCard() {
    var e = (S.data && S.data.empty) || {};
    return h("section", { class: "card stack enter" }, [
      h("h2", { class: "prompt", text: t("No hay nada que repasar ahora") }),
      e.nextDue ? h("p", { class: "muted", text: t("Próximo repaso: {date}", { date: M.date(e.nextDue) }) }) : null,
      e.inbox ? h("p", { class: "muted num", text: t("En la bandeja: {n}", { n: e.inbox }) }) : null
    ]);
  }

  function draw() {
    var root;
    if (S.phase === "loading") {
      root = h("div", null, [M.header(t("Repaso")), h("p", { class: "muted", text: t("Cargando…") })]);
    } else if (S.phase === "empty") {
      root = h("div", null, [M.header(t("Repaso")), emptyCard()]);
    } else if (S.phase === "done") {
      root = h("div", null, [M.header(t("Repaso")), noticeEl(), summary()]);
    } else if (S.phase === "error") {
      root = h("div", { class: "stack" }, [M.header(t("Repaso")),
        h("p", { class: "notice error", role: "alert", text: S.error.text }),
        S.error.retry ? h("button", { class: "btn", type: "button", onclick: function () { var again = S.error.retry; S.error = null; again(); }, text: t("Reintentar") }) : null]);
    } else {
      var busy = S.phase === "saving";
      root = h("div", { class: "stack", "aria-busy": busy ? "true" : null }, [top(), noticeEl(), questionCard(),
        h("div", { class: "row" }, [h("button", { class: "btn ghost", type: "button", disabled: busy, onclick: function () { finish(true); }, text: t("Terminar aquí") })])]);
    }
    M.render(root);
    // El foco solo se mueve tras una acción de la persona: al abrirse la vista, el chat conserva el suyo.
    if (S.interacted) {
      var target = S.phase === "answer" ? "answer" : S.phase === "question" ? "prompt" : S.phase === "done" ? "done" : S.phase === "reason" ? "why" : null;
      var el = target && document.getElementById(target);
      if (el) { if (target === "why") el.setAttribute("tabindex", "-1"); el.focus(); }
    }
  }

  document.addEventListener("keydown", function (e) {
    if (S.phase !== "answer" || e.altKey || e.ctrlKey || e.metaKey) return;
    var tag = e.target && e.target.tagName;
    if (tag === "TEXTAREA" || tag === "INPUT") return;
    var i = ["1", "2", "3", "4"].indexOf(e.key);
    if (i >= 0) { e.preventDefault(); choose(GRADES[i]); }
  });

  M.start({
    name: "review",
    onReady: function () { if (S.phase === "loading") draw(); },
    onContextChanged: function () { M.setLanguage(S.data && S.data.language); draw(); },
    onToolResult: function (result) {
      var data = M.data(result);
      // El mismo resultado puede llegar dos veces (p. ej. al volver a pintar el chat): la sesión en curso sigue.
      if (S.phase !== "loading" && !(S.phase === "error" && !S.data)) return;
      if (!result || result.isError || !data) {
        S.error = { text: t("No se ha podido empezar el repaso.") };
        S.phase = "error";
        draw();
        return;
      }
      M.setLanguage(data.language);
      if (!data.session || !data.question) { S.data = data; S.phase = "empty"; draw(); return; }
      showQuestion(data);
    }
  });
})();
`;
