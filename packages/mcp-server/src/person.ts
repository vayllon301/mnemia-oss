import { acceptedContent, inputRequired, inputResponse, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { FailureReason, Grade } from "@mnemia/format";

/**
 * Lo que solo puede decidir la persona (su calificación, qué ideas acepta) se le pregunta con un formulario
 * del propio asistente (elicitation por MRTR, MCP 2026-07-28) cuando el cliente lo admite. Así la escritura
 * queda atada a lo que eligió ella y no a lo que el modelo cree que eligió. Los clientes sin formularios siguen
 * con la conversación y la confirmación explícita que piden las instrucciones.
 *
 * El formulario lo lee la persona, no la IA: por eso sus textos van en el idioma del cuaderno.
 */

type Lang = "en" | "es" | "pt-BR" | "fr" | "de";

/** Idioma del formulario a partir del código del cuaderno (BCP 47); inglés para los que no tenemos. */
export function formLanguage(code: string | undefined): Lang {
  const lower = (code ?? "").toLowerCase();
  if (lower.startsWith("es")) return "es";
  if (lower.startsWith("pt")) return "pt-BR";
  if (lower.startsWith("fr")) return "fr";
  if (lower.startsWith("de")) return "de";
  return "en";
}

// Los mismos textos que la web (app/web/src/i18n), para que la persona reconozca los botones.
const TEXTS: Record<Lang, {
  gradeMessage: string;
  grade: string;
  grades: Record<Grade, string>;
  reason: string;
  reasons: Record<FailureReason, string>;
  acceptMessage: string;
  accept: string;
}> = {
  en: {
    gradeMessage: "How did it go? You give the grade.",
    grade: "Grade",
    grades: { again: "Again", hard: "Hard", good: "Good", easy: "Easy" },
    reason: "Why? (optional, only with Again)",
    reasons: {
      forgot: "I'd forgotten it",
      confused: "I mixed it up with another",
      could_not_apply: "I couldn't apply it",
      did_not_understand: "I don't really understand it",
      unclear_card: "The question isn't clear",
    },
    acceptMessage: "Which ideas do you want to start reviewing?",
    accept: "Ideas",
  },
  es: {
    gradeMessage: "¿Cómo te ha ido? La calificación la pones tú.",
    grade: "Calificación",
    grades: { again: "Otra vez", hard: "Difícil", good: "Bien", easy: "Fácil" },
    reason: "¿Por qué? (opcional, solo con «Otra vez»)",
    reasons: {
      forgot: "Lo había olvidado",
      confused: "La confundí con otra",
      could_not_apply: "No supe aplicarla",
      did_not_understand: "No la entiendo bien",
      unclear_card: "La pregunta no está clara",
    },
    acceptMessage: "¿Qué ideas quieres empezar a repasar?",
    accept: "Ideas",
  },
  "pt-BR": {
    gradeMessage: "Como você foi? Quem avalia é você.",
    grade: "Avaliação",
    grades: { again: "De novo", hard: "Difícil", good: "Bom", easy: "Fácil" },
    reason: "Por quê? (opcional, só com «De novo»)",
    reasons: {
      forgot: "Eu tinha esquecido",
      confused: "Confundi com outra",
      could_not_apply: "Não soube aplicá-la",
      did_not_understand: "Não a entendo bem",
      unclear_card: "A pergunta não está clara",
    },
    acceptMessage: "Quais ideias você quer começar a revisar?",
    accept: "Ideias",
  },
  fr: {
    gradeMessage: "Comment ça s’est passé ? C’est vous qui donnez la note.",
    grade: "Note",
    grades: { again: "À revoir", hard: "Difficile", good: "Correct", easy: "Facile" },
    reason: "Pourquoi ? (facultatif, seulement avec « À revoir »)",
    reasons: {
      forgot: "Je l’avais oubliée",
      confused: "Je l’ai confondue avec une autre",
      could_not_apply: "Je n’ai pas su l’appliquer",
      did_not_understand: "Je ne la comprends pas bien",
      unclear_card: "La question n’est pas claire",
    },
    acceptMessage: "Quelles idées voulez-vous commencer à réviser ?",
    accept: "Idées",
  },
  de: {
    gradeMessage: "Wie lief es? Die Bewertung liegt bei dir.",
    grade: "Bewertung",
    grades: { again: "Nochmal", hard: "Schwer", good: "Gut", easy: "Einfach" },
    reason: "Warum? (optional, nur bei „Nochmal“)",
    reasons: {
      forgot: "Ich hatte sie vergessen",
      confused: "Ich habe sie mit einer anderen verwechselt",
      could_not_apply: "Ich konnte sie nicht anwenden",
      did_not_understand: "Ich verstehe sie nicht richtig",
      unclear_card: "Die Frage ist unklar",
    },
    acceptMessage: "Welche Ideen möchtest du wiederholen?",
    accept: "Ideen",
  },
};

export const formTexts = TEXTS;

/**
 * Si el cliente de esta petición admite formularios por MRTR: protocolo 2026-07-28 o posterior y
 * `elicitation` declarado (vacío equivale a `form`, como dice la especificación).
 */
export function canAskPerson(ctx: ServerContext | undefined): boolean {
  const envelope = (ctx?.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const version = envelope["io.modelcontextprotocol/protocolVersion"];
  if (typeof version !== "string" || version < "2026-07-28") return false;
  const caps = envelope["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: unknown } | undefined;
  const elicitation = caps?.elicitation;
  if (!elicitation || typeof elicitation !== "object" || Array.isArray(elicitation)) return false;
  const declared = elicitation as Record<string, unknown>;
  return Object.keys(declared).length === 0 || (typeof declared.form === "object" && declared.form !== null);
}

/** Lo que devolvió la persona a un formulario: sin respuesta todavía, rechazado o aceptado con su contenido. */
export type PersonAnswer<T> = { kind: "ask" } | { kind: "declined" } | { kind: "answered"; value: T };

const GRADE_KEY = "mnemia_grade";
const ACCEPT_KEY = "mnemia_accept";

function answered<T>(ctx: ServerContext | undefined, key: string, read: (content: Record<string, unknown>) => T | undefined): PersonAnswer<T> {
  const view = inputResponse(ctx?.mcpReq.inputResponses, key);
  if (view.kind !== "elicit") return { kind: "ask" };
  if (view.action !== "accept") return { kind: "declined" };
  const content = acceptedContent(ctx?.mcpReq.inputResponses, key) ?? view.content;
  const value = content ? read(content) : undefined;
  // Un contenido que no encaja con el formulario no cuenta como respuesta: se vuelve a preguntar.
  return value === undefined ? { kind: "ask" } : { kind: "answered", value };
}

export interface GradeAnswer {
  grade: Grade;
  failureReason?: FailureReason;
}

export function gradeAnswer(ctx: ServerContext | undefined): PersonAnswer<GradeAnswer> {
  return answered(ctx, GRADE_KEY, (content) => {
    const grade = Grade.safeParse(content.grade);
    if (!grade.success) return undefined;
    const reason = FailureReason.safeParse(content.reason);
    // El motivo solo vale con «Otra vez»; con otra calificación se ignora en lugar de rechazar el formulario.
    return { grade: grade.data, ...(grade.data === "again" && reason.success ? { failureReason: reason.data } : {}) };
  });
}

/** Formulario de calificación. El motivo solo aparece si la idea ya falló antes, como piden las instrucciones. */
export function askGrade(language: string | undefined, offerReason: boolean): InputRequiredResult {
  const t = TEXTS[formLanguage(language)];
  const properties: Record<string, unknown> = {
    grade: {
      type: "string",
      title: t.grade,
      oneOf: Grade.options.map((g) => ({ const: g, title: t.grades[g] })),
    },
  };
  if (offerReason) {
    properties.reason = {
      type: "string",
      title: t.reason,
      oneOf: FailureReason.options.map((r) => ({ const: r, title: t.reasons[r] })),
    };
  }
  return inputRequired({
    inputRequests: {
      [GRADE_KEY]: inputRequired.elicit({
        message: t.gradeMessage,
        requestedSchema: { type: "object", properties, required: ["grade"] } as never,
      }),
    },
  });
}

export function acceptAnswer(ctx: ServerContext | undefined, offered: readonly string[]): PersonAnswer<string[]> {
  const allowed = new Set(offered);
  return answered(ctx, ACCEPT_KEY, (content) => {
    const ideas = content.ideas;
    if (!Array.isArray(ideas) || !ideas.every((id) => typeof id === "string")) return undefined;
    return [...new Set(ideas as string[])].filter((id) => allowed.has(id));
  });
}

/** Formulario para elegir qué ideas de la bandeja se aceptan; salen marcadas las que propuso la IA. */
export function askAccept(language: string | undefined, ideas: readonly { id: string; title: string }[]): InputRequiredResult {
  const t = TEXTS[formLanguage(language)];
  return inputRequired({
    inputRequests: {
      [ACCEPT_KEY]: inputRequired.elicit({
        message: t.acceptMessage,
        requestedSchema: {
          type: "object",
          properties: {
            ideas: {
              type: "array",
              title: t.accept,
              items: { anyOf: ideas.map((i) => ({ const: i.id, title: i.title.slice(0, 300) })) },
              default: ideas.map((i) => i.id),
            },
          },
          required: ["ideas"],
        } as never,
      }),
    },
  });
}
