import { FailureReason, Form, Grade } from "@mnemia/format";
import { formTexts } from "../person.js";

/**
 * Textos de las apps MCP (la interfaz que el asistente enseña dentro del chat). Los lee la persona, así que van en
 * su idioma: el de `hostContext.locale`, si no el del cuaderno y, si no, inglés. Como en la web, la clave es el
 * texto en español; un texto con «|» separa singular y plural.
 *
 * Calificaciones y motivos salen de los formularios (`person.ts`), que a su vez copian la web: la persona
 * reconoce los mismos botones en todas partes.
 */
export const APP_LANGUAGES = ["en", "es", "pt-BR", "fr", "de"] as const;
export type AppLanguage = (typeof APP_LANGUAGES)[number];

type Row = Record<AppLanguage, string>;
const row = (en: string, es: string, pt: string, fr: string, de: string): Row => ({ en, es, "pt-BR": pt, fr, de });

const FIXED: Record<string, Row> = {
  // Comunes
  "Cargando…": row("Loading…", "Cargando…", "Carregando…", "Chargement…", "Wird geladen…"),
  "Guardando…": row("Saving…", "Guardando…", "Salvando…", "Enregistrement…", "Wird gespeichert…"),
  "Reintentar": row("Try again", "Reintentar", "Tentar de novo", "Réessayer", "Erneut versuchen"),
  "No se ha podido conectar con Mnemia. Inténtalo otra vez.": row(
    "Couldn't reach Mnemia. Try again.",
    "No se ha podido conectar con Mnemia. Inténtalo otra vez.",
    "Não foi possível conectar ao Mnemia. Tente de novo.",
    "Impossible de joindre Mnemia. Réessayez.",
    "Mnemia ist nicht erreichbar. Versuch es noch einmal.",
  ),
  "Imagen": row("Image", "Imagen", "Imagem", "Image", "Bild"),
  "Pregunta": row("Question", "Pregunta", "Pergunta", "Question", "Frage"),
  "Respuesta": row("Answer", "Respuesta", "Resposta", "Réponse", "Antwort"),
  "Rúbrica": row("Rubric", "Rúbrica", "Rubrica", "Grille", "Kriterien"),
  "Idea": row("Idea", "Idea", "Ideia", "Idée", "Idee"),
  "Lo que debe tener una buena respuesta:": row(
    "What a good answer should include:",
    "Lo que debe tener una buena respuesta:",
    "O que uma boa resposta deve ter:",
    "Ce que doit contenir une bonne réponse :",
    "Was eine gute Antwort enthalten sollte:",
  ),
  "Recordar": row("Recall", "Recordar", "Lembrar", "Se rappeler", "Abrufen"),
  "Explicar": row("Explain", "Explicar", "Explicar", "Expliquer", "Erklären"),
  "Aplicar": row("Apply", "Aplicar", "Aplicar", "Appliquer", "Anwenden"),
  "Conectar": row("Connect", "Conectar", "Conectar", "Relier", "Verbinden"),
  "Contar": row("Tell", "Contar", "Contar", "Raconter", "Erzählen"),

  // Repaso
  "Repaso": row("Review", "Repaso", "Revisão", "Révision", "Wiederholung"),
  "{n} de {total}": row("{n} of {total}", "{n} de {total}", "{n} de {total}", "{n} sur {total}", "{n} von {total}"),
  "Progreso de la sesión": row("Session progress", "Progreso de la sesión", "Progresso da sessão", "Progression de la séance", "Fortschritt der Sitzung"),
  "Ligero": row("Light", "Ligero", "Leve", "Léger", "Leicht"),
  "Profundo": row("Deep", "Profundo", "Profundo", "Approfondi", "Intensiv"),
  "Tarjeta puente": row("Bridge card", "Tarjeta puente", "Cartão-ponte", "Carte passerelle", "Brückenkarte"),
  "Una pregunta más a fondo para terminar. Puedes saltarla.": row(
    "One deeper question to finish. You can skip it.",
    "Una pregunta más a fondo para terminar. Puedes saltarla.",
    "Uma pergunta mais aprofundada para terminar. Você pode pulá-la.",
    "Une question plus approfondie pour finir. Vous pouvez la passer.",
    "Eine tiefere Frage zum Schluss. Du kannst sie überspringen.",
  ),
  "Saltar": row("Skip", "Saltar", "Pular", "Passer", "Überspringen"),
  "Piensa la respuesta antes de mirarla.": row(
    "Think of the answer before you look.",
    "Piensa la respuesta antes de mirarla.",
    "Pense na resposta antes de olhar.",
    "Cherchez la réponse de tête avant de la regarder.",
    "Überleg dir die Antwort, bevor du nachsiehst.",
  ),
  "Tu respuesta (escríbela o piénsala)": row(
    "Your answer (write it or think it through)",
    "Tu respuesta (escríbela o piénsala)",
    "Sua resposta (escreva ou pense)",
    "Votre réponse (par écrit ou de tête)",
    "Deine Antwort (aufgeschrieben oder im Kopf)",
  ),
  "Solo la ves tú: no se envía a nadie.": row(
    "Only you see it: it isn't sent anywhere.",
    "Solo la ves tú: no se envía a nadie.",
    "Só você a vê: ela não é enviada a ninguém.",
    "Vous seul la voyez : elle n’est envoyée nulle part.",
    "Nur du siehst sie: Sie wird nirgendwohin gesendet.",
  ),
  "Tu respuesta": row("Your answer", "Tu respuesta", "Sua resposta", "Votre réponse", "Deine Antwort"),
  "Mostrar respuesta": row("Show answer", "Mostrar respuesta", "Mostrar resposta", "Afficher la réponse", "Antwort anzeigen"),
  "¿Por qué? (opcional)": row("Why? (optional)", "¿Por qué? (opcional)", "Por quê? (opcional)", "Pourquoi ? (facultatif)", "Warum? (optional)"),
  "Guardar sin motivo": row("Save without a reason", "Guardar sin motivo", "Salvar sem motivo", "Enregistrer sans raison", "Ohne Grund speichern"),
  "Volverá en esta sesión.": row(
    "It will come back in this session.",
    "Volverá en esta sesión.",
    "Ela volta nesta sessão.",
    "Elle reviendra dans cette séance.",
    "Sie kommt in dieser Sitzung noch einmal.",
  ),
  "Se ha saltado una idea que ya no está activa.": row(
    "An idea that's no longer active was skipped.",
    "Se ha saltado una idea que ya no está activa.",
    "Uma ideia que não está mais ativa foi pulada.",
    "Une idée qui n’est plus active a été passée.",
    "Eine Idee, die nicht mehr aktiv ist, wurde übersprungen.",
  ),
  "Este repaso ha avanzado en otra conversación.": row(
    "This review moved on in another conversation.",
    "Este repaso ha avanzado en otra conversación.",
    "Esta revisão avançou em outra conversa.",
    "Cette révision a avancé dans une autre conversation.",
    "Diese Wiederholung ging in einer anderen Unterhaltung weiter.",
  ),
  "Esta sesión ya no puede seguir: empieza otra.": row(
    "This session can't continue: start a new one.",
    "Esta sesión ya no puede seguir: empieza otra.",
    "Esta sessão não pode continuar: comece outra.",
    "Cette séance ne peut pas continuer : commencez-en une autre.",
    "Diese Sitzung kann nicht weitergehen: Starte eine neue.",
  ),
  "No se ha podido empezar el repaso.": row(
    "The review couldn't start.",
    "No se ha podido empezar el repaso.",
    "Não foi possível começar a revisão.",
    "La révision n’a pas pu commencer.",
    "Die Wiederholung konnte nicht starten.",
  ),
  "Terminar aquí": row("Finish here", "Terminar aquí", "Terminar aqui", "Terminer ici", "Hier aufhören"),
  "Sesión terminada.": row("Session finished.", "Sesión terminada.", "Sessão concluída.", "Séance terminée.", "Sitzung beendet."),
  "Sesión terminada aquí": row("Session finished here", "Sesión terminada aquí", "Sessão encerrada aqui", "Séance arrêtée ici", "Sitzung hier beendet"),
  "{n} repaso|{n} repasos": row(
    "{n} review|{n} reviews",
    "{n} repaso|{n} repasos",
    "{n} revisão|{n} revisões",
    "{n} révision|{n} révisions",
    "{n} Wiederholung|{n} Wiederholungen",
  ),
  "Recordadas a la primera: {recalled} de {total}": row(
    "Recalled on the first try: {recalled} of {total}",
    "Recordadas a la primera: {recalled} de {total}",
    "Lembradas de primeira: {recalled} de {total}",
    "Rappelées du premier coup : {recalled} sur {total}",
    "Auf Anhieb abgerufen: {recalled} von {total}",
  ),
  "Con «{grade}»": row("Graded “{grade}”", "Con «{grade}»", "Com «{grade}»", "Notées « {grade} »", "Mit „{grade}“ bewertet"),
  "No hay nada que repasar ahora": row(
    "Nothing to review right now",
    "No hay nada que repasar ahora",
    "Nada para revisar agora",
    "Rien à réviser pour le moment",
    "Gerade gibt es nichts zu wiederholen",
  ),
  "Próximo repaso: {date}": row("Next review: {date}", "Próximo repaso: {date}", "Próxima revisão: {date}", "Prochaine révision : {date}", "Nächste Wiederholung: {date}"),
  "En la bandeja: {n}": row("In the inbox: {n}", "En la bandeja: {n}", "Na caixa de entrada: {n}", "Dans la boîte de réception : {n}", "Im Eingang: {n}"),

  // Bandeja
  "Bandeja": row("Inbox", "Bandeja", "Entrada", "Réception", "Eingang"),
  "Entran en tus repasos cuando las aceptas.": row(
    "They enter your reviews once you accept them.",
    "Entran en tus repasos cuando las aceptas.",
    "Elas entram nas suas revisões quando você as aceita.",
    "Elles entrent dans vos révisions une fois acceptées.",
    "Sie kommen in deine Wiederholungen, sobald du sie annimmst.",
  ),
  "Seleccionar todas": row("Select all", "Seleccionar todas", "Selecionar todas", "Tout sélectionner", "Alle auswählen"),
  "Aceptar seleccionadas": row("Accept selected", "Aceptar seleccionadas", "Aceitar selecionadas", "Accepter la sélection", "Auswahl annehmen"),
  "Archivar seleccionadas": row("Archive selected", "Archivar seleccionadas", "Arquivar selecionadas", "Archiver la sélection", "Auswahl archivieren"),
  "La bandeja está vacía": row("The inbox is empty", "La bandeja está vacía", "A caixa de entrada está vazia", "La boîte de réception est vide", "Der Eingang ist leer"),
  "{n} aceptada|{n} aceptadas": row("{n} accepted|{n} accepted", "{n} aceptada|{n} aceptadas", "{n} aceita|{n} aceitas", "{n} acceptée|{n} acceptées", "{n} angenommen|{n} angenommen"),
  "{n} archivada|{n} archivadas": row("{n} archived|{n} archived", "{n} archivada|{n} archivadas", "{n} arquivada|{n} arquivadas", "{n} archivée|{n} archivées", "{n} archiviert|{n} archiviert"),
  "Ha cambiado en otra parte. Revísala y decide otra vez.": row(
    "It changed somewhere else. Check it and decide again.",
    "Ha cambiado en otra parte. Revísala y decide otra vez.",
    "Ela mudou em outro lugar. Confira e decida de novo.",
    "Elle a changé ailleurs. Vérifiez-la et décidez à nouveau.",
    "Sie wurde woanders geändert. Prüf sie und entscheide noch einmal.",
  ),
  "Ya no está en la bandeja.": row(
    "It's no longer in the inbox.",
    "Ya no está en la bandeja.",
    "Ela não está mais na caixa de entrada.",
    "Elle n’est plus dans la boîte de réception.",
    "Sie ist nicht mehr im Eingang.",
  ),
  "Primer repaso: {date}": row("First review: {date}", "Primer repaso: {date}", "Primeira revisão: {date}", "Première révision : {date}", "Erste Wiederholung: {date}"),
  "Y {n} más en la bandeja.": row("And {n} more in the inbox.", "Y {n} más en la bandeja.", "E mais {n} na caixa de entrada.", "Et {n} de plus dans la boîte de réception.", "Und {n} weitere im Eingang."),
  "No se ha guardado nada.": row("Nothing was saved.", "No se ha guardado nada.", "Nada foi salvo.", "Rien n’a été enregistré.", "Es wurde nichts gespeichert."),
  "Sin respuesta propia: vale la rúbrica.": row(
    "No answer of its own: the rubric counts.",
    "Sin respuesta propia: vale la rúbrica.",
    "Sem resposta própria: vale a rubrica.",
    "Pas de réponse propre : la grille fait foi.",
    "Keine eigene Antwort: Es gelten die Kriterien.",
  ),

  // Progreso
  "Tu progreso": row("Your progress", "Tu progreso", "Seu progresso", "Vos progrès", "Dein Fortschritt"),
  "Racha": row("Streak", "Racha", "Sequência", "Série", "Serie"),
  "{n} día|{n} días": row("{n} day|{n} days", "{n} día|{n} días", "{n} dia|{n} dias", "{n} jour|{n} jours", "{n} Tag|{n} Tage"),
  "Hoy ya cuenta": row("Today counts", "Hoy ya cuenta", "Hoje já conta", "Aujourd’hui compte déjà", "Heute zählt schon"),
  "Falta {n} repaso para hoy|Faltan {n} repasos para hoy": row(
    "{n} more review for today|{n} more reviews for today",
    "Falta {n} repaso para hoy|Faltan {n} repasos para hoy",
    "Falta {n} revisão para hoje|Faltam {n} revisões para hoje",
    "Encore {n} révision pour aujourd’hui|Encore {n} révisions pour aujourd’hui",
    "Noch {n} Wiederholung für heute|Noch {n} Wiederholungen für heute",
  ),
  "{n} día de protección|{n} días de protección": row(
    "{n} protection day|{n} protection days",
    "{n} día de protección|{n} días de protección",
    "{n} dia de proteção|{n} dias de proteção",
    "{n} jour de protection|{n} jours de protection",
    "{n} Schutztag|{n} Schutztage",
  ),
  "La racha y las medidas por día necesitan tu zona horaria.": row(
    "The streak and daily stats need your time zone.",
    "La racha y las medidas por día necesitan tu zona horaria.",
    "A sequência e as estatísticas por dia precisam do seu fuso horário.",
    "La série et les statistiques par jour ont besoin de votre fuseau horaire.",
    "Serie und Tagesstatistik brauchen deine Zeitzone.",
  ),
  "Retención": row("Retention", "Retención", "Retenção", "Rétention", "Behaltensquote"),
  "Sin datos todavía": row("No data yet", "Sin datos todavía", "Sem dados ainda", "Pas encore de données", "Noch keine Daten"),
  "Ideas activas": row("Active ideas", "Ideas activas", "Ideias ativas", "Idées actives", "Aktive Ideen"),
  "En la bandeja": row("In the inbox", "En la bandeja", "Na caixa de entrada", "Dans la boîte de réception", "Im Eingang"),
  "Repasos": row("Reviews", "Repasos", "Revisões", "Révisions", "Wiederholungen"),
  "Esta semana": row("This week", "Esta semana", "Esta semana", "Cette semaine", "Diese Woche"),
  "Días con repasos: {n} de 7": row("Days with reviews: {n} of 7", "Días con repasos: {n} de 7", "Dias com revisões: {n} de 7", "Jours avec révisions : {n} sur 7", "Tage mit Wiederholungen: {n} von 7"),
  "Recordadas tras días sin verlas: {n}": row(
    "Recalled after days without seeing them: {n}",
    "Recordadas tras días sin verlas: {n}",
    "Lembradas depois de dias sem vê-las: {n}",
    "Rappelées après des jours sans les voir : {n}",
    "Nach Tagen ohne Wiederholung abgerufen: {n}",
  ),
  "Primeros intentos por forma, últimos 30 días": row(
    "First attempts by form, last 30 days",
    "Primeros intentos por forma, últimos 30 días",
    "Primeiras tentativas por forma, últimos 30 dias",
    "Premières tentatives par forme, 30 derniers jours",
    "Erste Versuche nach Form, letzte 30 Tage",
  ),
  "Intentos: {attempts} · {again}: {misses}": row(
    "Attempts: {attempts} · {again}: {misses}",
    "Intentos: {attempts} · {again}: {misses}",
    "Tentativas: {attempts} · {again}: {misses}",
    "Tentatives : {attempts} · {again} : {misses}",
    "Versuche: {attempts} · {again}: {misses}",
  ),
  "Te costaron esta semana": row("Hard this week", "Te costaron esta semana", "Difíceis nesta semana", "Difficiles cette semaine", "Schwer diese Woche"),
  "Practicar esa idea": row("Practice this idea", "Practicar esa idea", "Praticar essa ideia", "Travailler cette idée", "Diese Idee üben"),
  "Practicar no cambia cuándo toca cada idea.": row(
    "Practicing doesn't change when each idea is due.",
    "Practicar no cambia cuándo toca cada idea.",
    "Praticar não muda a data de revisão de cada ideia.",
    "S’entraîner ne change pas la date de révision des idées.",
    "Üben ändert nicht, wann eine Idee fällig ist.",
  ),
  "Quiero practicar la idea que me sugiere Mnemia.": row(
    "I'd like to practice the idea Mnemia suggests.",
    "Quiero practicar la idea que me sugiere Mnemia.",
    "Quero praticar a ideia que o Mnemia sugere.",
    "Je voudrais m’entraîner sur l’idée que Mnemia me suggère.",
    "Ich möchte die Idee üben, die Mnemia vorschlägt.",
  ),
  "Mensaje enviado.": row("Message sent.", "Mensaje enviado.", "Mensagem enviada.", "Message envoyé.", "Nachricht gesendet."),
};

/** Calificaciones, motivos y la pregunta de calificar: los mismos textos que el formulario y la web. */
function fromForms(): Record<string, Row> {
  const out: Record<string, Row> = {};
  const pick = (get: (t: (typeof formTexts)[AppLanguage]) => string): Row =>
    Object.fromEntries(APP_LANGUAGES.map((l) => [l, get(formTexts[l])])) as Row;
  for (const g of Grade.options) out[`grade:${g}`] = pick((t) => t.grades[g]);
  for (const r of FailureReason.options) out[`reason:${r}`] = pick((t) => t.reasons[r]);
  out["¿Cómo te ha ido? La calificación la pones tú."] = pick((t) => t.gradeMessage);
  return out;
}

const FORM_KEYS: Record<Form, string> = {
  recall: "Recordar",
  explain: "Explicar",
  apply: "Aplicar",
  connect: "Conectar",
  tell: "Contar",
};

/** Todas las claves, con sus cinco traducciones. */
export const APP_TEXTS: Readonly<Record<string, Row>> = { ...FIXED, ...fromForms() };

/** Nombre de cada forma en la tabla de textos. */
export const APP_FORM_KEYS = FORM_KEYS;

/** La tabla por idioma, como la lee la página. */
export function textsByLanguage(): Record<AppLanguage, Record<string, string>> {
  const out = Object.fromEntries(APP_LANGUAGES.map((l) => [l, {} as Record<string, string>])) as Record<
    AppLanguage,
    Record<string, string>
  >;
  for (const [key, entry] of Object.entries(APP_TEXTS)) {
    for (const l of APP_LANGUAGES) out[l][key] = entry[l];
  }
  return out;
}
