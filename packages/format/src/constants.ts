/** Versión del formato. Súbela solo con cambios incompatibles. */
export const FORMAT_VERSION = 2 as const;

/**
 * Máximo de tarjetas guardadas por idea (mismo límite al crear, importar y editar).
 *
 * Nota de compatibilidad (`version: 2`): fijar este tope en 50 es un cambio
 * incompatible para archivos `version: 2` preexistentes que contuvieran alguna
 * idea con más de 50 tarjetas. Para recuperar una colección así, divide cada
 * idea afectada en dos o más ideas de como mucho 50 tarjetas (enlazándolas con
 * `related` o `contrast` si conviene) antes de validarla o importarla.
 */
export const MAX_CARDS_PER_IDEA = 50;

/** Longitud máxima (en unidades UTF-16) de cualquier identificador del formato. */
export const MAX_ID_LENGTH = 200;

/** Máximo de adjuntos multimedia por cara de una tarjeta (`media` y `answerMedia`). */
export const MAX_MEDIA_PER_CARD = 10;

/**
 * Comprueba que una cadena es texto Unicode bien formado (sin sustitutos UTF-16
 * sueltos como `\uD800` o `\uDFFF`), para que el mismo identificador nunca se
 * normalice ni colisione al pasar por UTF-8 (p. ej. SQLite sustituye sustitutos
 * sueltos por U+FFFD).
 */
export function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Comprueba que una cadena no contiene caracteres de control ASCII
 * (U+0000–U+001F ni U+007F), que rompen nombres de ruta o se truncan en NUL
 * al cruzar fronteras C (p. ej. SQLite en Node 22.13).
 */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
