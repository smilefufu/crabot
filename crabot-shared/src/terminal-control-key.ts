/** The raw key surface used by Crabot's interactive worker terminal. */
const named = new Set([
  'enter', 'escape', 'esc', 'tab', 'btab', 'space', 'bspace',
  'up', 'down', 'left', 'right', 'home', 'end', 'ppage', 'npage', 'dc', 'ic',
  'c-space',
])
const functionKey = /^f(?:[1-9]|1\d|2[0-4])$/i
const modified = /^(?:(?:C|M|S)-)+[\x21-\x7e]$/
const single = /^[\x01-\x1a\x1c-\x1f\x21-\x7e]$/

export function isTerminalControlKey(value: unknown): value is string {
  return typeof value === 'string' && (single.test(value) || named.has(value.toLowerCase())
    || functionKey.test(value) || modified.test(value))
}
