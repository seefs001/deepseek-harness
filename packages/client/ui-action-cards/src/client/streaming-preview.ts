/** Zero-dependency single-pass incremental parser for streaming `action-card` JSON fences. */

/** Graphemes drawn about twice as wide as a Latin letter: CJK scripts, CJK punctuation and fullwidth forms. */
const WIDE_GRAPHEME = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-｠￠-￦]/u
/** Preview budget in Latin-letter widths, about two card lines at desktop width. */
const FOLD_WIDTH = 260

/** Incrementally extracted top-level fields of a streaming `action-card` fence. */
export interface ActionCardDraft {
  /** Complete top-level `action` kind once its JSON string closes. */
  readonly action?: string | undefined
  /** Top-level `title`, updated progressively even while its JSON string is still unclosed. */
  readonly title?: string | undefined
  /** Top-level `brief`, updated progressively and folded to the card preview width. */
  readonly brief?: string | undefined
  /** True when the fence text is complete JSON satisfying the action-card envelope. */
  readonly jsonValid: boolean
}

/**
 * Compute the width-weighted folded preview of card copy, matching `FoldedText` without layout measurement.
 * @param text - full text to inspect.
 * @returns folded text ending in `…`, or undefined when the text already fits within the preview budget.
 */
export function foldTextPreview(text: string): string | undefined {
  const compact = text.replace(/\s+/g, ' ').trim()
  const characters = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(compact), part => part.segment)
  let width = 0
  for (const [index, character] of characters.entries()) {
    width += WIDE_GRAPHEME.test(character) ? 2 : 1
    if (width > FOLD_WIDTH) return characters.slice(0, index).join('').trimEnd() + '…'
  }
  return undefined
}

function skipWhitespace(source: string, start: number): number {
  let index = start
  while (index < source.length) {
    const code = source.charCodeAt(index)
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break
    index += 1
  }
  return index
}

interface ScannedString {
  readonly value: string
  readonly closed: boolean
  readonly next: number
}

const HEX_QUAD = /^[0-9a-fA-F]{4}$/

/** Decode one JSON string literal starting at `"`, tolerating truncated tails and incomplete escapes. */
function readJsonString(source: string, start: number): ScannedString {
  let out = ''
  let chunkStart = start + 1
  let index = start + 1
  while (index < source.length) {
    const ch = source[index]
    if (ch === '"') {
      out += source.slice(chunkStart, index)
      return { value: out, closed: true, next: index + 1 }
    }
    if (ch !== '\\') {
      index += 1
      continue
    }
    out += source.slice(chunkStart, index)
    if (index + 1 >= source.length) {
      return { value: out, closed: false, next: source.length }
    }
    const escaped = source[index + 1]
    switch (escaped) {
      case '"':
      case '\\':
      case '/':
        out += escaped
        index += 2
        break
      case 'b':
        out += '\b'
        index += 2
        break
      case 'f':
        out += '\f'
        index += 2
        break
      case 'n':
        out += '\n'
        index += 2
        break
      case 'r':
        out += '\r'
        index += 2
        break
      case 't':
        out += '\t'
        index += 2
        break
      case 'u': {
        if (index + 6 > source.length) {
          return { value: out, closed: false, next: source.length }
        }
        const hex = source.slice(index + 2, index + 6)
        if (HEX_QUAD.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 6
        } else {
          out += 'u'
          index += 2
        }
        break
      }
      default:
        out += escaped ?? ''
        index += 2
        break
    }
    chunkStart = index
  }
  out += source.slice(chunkStart)
  return { value: out, closed: false, next: source.length }
}

/** Advance past one complete or truncated JSON value without recursing on the JS call stack. */
function skipJsonValue(source: string, start: number): number {
  const first = source[start]
  if (first === '"') return readJsonString(source, start).next
  if (first === '{' || first === '[') {
    let depth = 0
    let inString = false
    for (let index = start; index < source.length; index += 1) {
      const ch = source[index]
      if (inString) {
        if (ch === '\\') index += 1
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === '{' || ch === '[') {
        depth += 1
      } else if (ch === '}' || ch === ']') {
        depth -= 1
        if (depth === 0) return index + 1
      }
    }
    return source.length
  }
  let index = start
  while (index < source.length) {
    const ch = source[index]
    if (ch === ',' || ch === '}' || ch === ']' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break
    index += 1
  }
  return index
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCompleteActionCardJson(code: string): boolean {
  const trimmed = code.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isPlainRecord(parsed)) return false
    return (
      typeof parsed.action === 'string' && parsed.action.length > 0
      && typeof parsed.title === 'string' && parsed.title.trim().length > 0
      && typeof parsed.brief === 'string' && parsed.brief.trim().length > 0
      && isPlainRecord(parsed.details)
    )
  } catch {
    // Incomplete or malformed JSON is expected during streaming and settles as invalid.
    return false
  }
}

/**
 * Extract progressive top-level preview fields from a partial or complete `action-card` JSON fence.
 * Never throws on malformed or truncated input.
 * @param code - accumulated fence text.
 * @returns extracted draft fields and whether the JSON currently satisfies the action-card envelope.
 */
export function parseActionCardDraft(code: string): ActionCardDraft {
  let pos = skipWhitespace(code, 0)
  if (code[pos] !== '{') return { jsonValid: false }
  pos += 1

  let action: string | undefined
  let title: string | undefined
  let brief: string | undefined

  while (pos < code.length) {
    pos = skipWhitespace(code, pos)
    if (pos >= code.length || code[pos] === '}') break
    if (code[pos] !== '"') break
    const keyToken = readJsonString(code, pos)
    pos = keyToken.next
    if (!keyToken.closed) break
    pos = skipWhitespace(code, pos)
    if (code[pos] !== ':') break
    pos = skipWhitespace(code, pos + 1)
    if (pos >= code.length) break

    const key = keyToken.value
    const isTargetField = key === 'action' || key === 'title' || key === 'brief'
    if (isTargetField && code[pos] === '"') {
      const valueToken = readJsonString(code, pos)
      pos = valueToken.next
      if (key === 'action') {
        if (valueToken.closed && valueToken.value.length > 0) action = valueToken.value
      } else if (key === 'title') {
        const trimmed = valueToken.value.trim()
        if (trimmed.length > 0) title = trimmed
      } else {
        const trimmed = valueToken.value.trim()
        if (trimmed.length > 0) brief = foldTextPreview(trimmed) ?? trimmed
      }
      if (!valueToken.closed) break
    } else {
      pos = skipJsonValue(code, pos)
    }

    pos = skipWhitespace(code, pos)
    if (code[pos] === ',') {
      pos += 1
    } else {
      break
    }
  }

  return {
    ...(action === undefined ? {} : { action }),
    ...(title === undefined ? {} : { title }),
    ...(brief === undefined ? {} : { brief }),
    jsonValid: isCompleteActionCardJson(code),
  }
}
