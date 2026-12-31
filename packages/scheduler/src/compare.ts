/**
 * Compara dos cadenas por orden de punto de código Unicode (idéntico al orden
 * binario UTF-8 de SQLite). Copia interna para evitar importar `@silgori/format`
 * en tiempo de ejecución desde `@silgori/scheduler`.
 */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  while (i < a.length && i < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(i)!;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}
