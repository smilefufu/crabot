/** Parse the deliberately small raw-control surface exposed to Managers. */

import { isTerminalControlKey } from 'crabot-shared/dist/terminal-control-key.js'

export class InvalidRawControlInputError extends Error {
  readonly certainty = 'not_delivered' as const

  constructor() {
    super('raw input must be whitespace-separated tmux control keys, not conversation text')
    this.name = 'InvalidRawControlInputError'
  }
}

/**
 * `tmux send-keys` accepts arbitrary strings, which would turn a mistaken raw
 * message into pane text. Raw delivery is only for navigation/selection keys.
 */
export function parseRawControlKeys(text: string): string[] {
  if (text === '\r') return ['Enter']
  const keys = text.split(/\s+/).filter((key) => key.length > 0)
  if (keys.length === 0 || keys.some((key) => !isTerminalControlKey(key))) {
    throw new InvalidRawControlInputError()
  }
  return keys
}
