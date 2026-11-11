/**
 * The key of a Ctrl/Cmd shortcut, lower case, independent of the keyboard language: with a Hebrew (or any
 * non-Latin) layout `e.key` is "ב" instead of "c", so a letter that is not Latin falls back to the physical
 * key (`e.code`, "KeyC"). A Latin letter wins, so Dvorak / AZERTY users keep their own layout's shortcuts.
 */
export function shortcutKey(e: KeyboardEvent): string {
  const key = e.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return key;
  const m = /^Key([A-Z])$/.exec(e.code);
  if (m?.[1]) return m[1].toLowerCase();
  return key;
}
