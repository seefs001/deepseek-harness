/** Pure settled-Markdown inline entity matcher and segment contracts. */

/** Markdown inline node origin inspected by inline entity rules. */
export type MarkdownInlineSource = 'text' | 'inlineCode'

/** One half-open UTF-16 token span matched inside settled Markdown text or inline code. */
export interface MarkdownInlineToken {
  /** Inclusive UTF-16 start offset in the input string. */
  readonly start: number
  /** Exclusive UTF-16 end offset in the input string. */
  readonly end: number
  /** Nonempty keyed slot entry key dispatching the token renderer. */
  readonly kind: string
  /** Optional rule-supplied payload forwarded to the slot renderer. */
  readonly data?: Readonly<Record<string, unknown>>
}

/** Synchronous matcher rule contributing inline entity tokens for settled Markdown. */
export interface MarkdownInlineRule {
  /** Unique rule identifier; must be nonempty and not the reserved `text` ID. */
  readonly id: string
  /** Finite ascending priority used to break overlapping-match ties before span length and ID. */
  readonly order: number
  /** Markdown inline sources inspected by this rule; defaults to both `'text'` and `'inlineCode'`. */
  readonly sources?: readonly MarkdownInlineSource[]
  /**
   * Scan one settled Markdown text or inline-code value for candidate entity tokens.
   * @param text - Settled Markdown text or normalized inline-code content.
   * @param source - Whether `text` originated in plain text or inline code.
   * @returns Candidate tokens within `[0, text.length]`; invalid or overlapping spans are resolved by the registry.
   */
  match(text: string, source: MarkdownInlineSource): readonly MarkdownInlineToken[]
}

/** Ordered output slice produced when evaluating inline rules over one Markdown node. */
export type MarkdownInlineSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'token'; readonly text: string; readonly token: MarkdownInlineToken }
