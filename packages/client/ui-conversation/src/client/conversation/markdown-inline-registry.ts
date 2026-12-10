/** Effect-owned settled-Markdown inline entity rules, revision snapshot, and deterministic evaluator. */
import type {
  MarkdownInlineRule, MarkdownInlineSegment, MarkdownInlineSource, MarkdownInlineToken,
} from '../contract/markdown-inline.ts'
import { ConversationDefinitionRegistry } from './definition-registry.ts'

interface InlineCandidate {
  readonly token: MarkdownInlineToken
  readonly order: number
  readonly ruleId: string
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Observable registry of settled-Markdown inline entity rules. */
export class MarkdownInlineRegistry extends ConversationDefinitionRegistry<MarkdownInlineRule> {
  private rules: readonly MarkdownInlineRule[] = []
  private textRules: readonly MarkdownInlineRule[] = []
  private inlineCodeRules: readonly MarkdownInlineRule[] = []
  private revision = 0

  /**
   * Register a uniquely named inline rule; invalid IDs, duplicate IDs, and non-finite orders throw before publication.
   * @param rule - synchronous inline entity matcher with a nonempty ID other than the reserved `text` ID.
   * @returns idempotent disposer; disposal synchronously publishes a new revision.
   */
  register(rule: MarkdownInlineRule): () => void {
    if (rule.id.length === 0) throw new Error('markdown-inline rule ID must not be empty')
    if (rule.id === 'text') throw new Error('markdown-inline rule "text" is reserved for plain text')
    if (!Number.isFinite(rule.order)) throw new Error(`markdown-inline rule "${rule.id}" order must be finite`)
    return this.registerDefinition(
      rule.id,
      rule,
      `markdown-inline rule "${rule.id}" is already registered`,
      `uiConversation.markdownInline.register(${JSON.stringify(rule.id)})`,
    )
  }

  /**
   * Read the observable rule revision for `useSyncExternalStore`.
   * @returns monotonic revision incremented on every successful registration or disposal.
   */
  getSnapshot(): number {
    return this.revision
  }

  /**
   * Evaluate registered rules against one settled Markdown text or inline-code value.
   * For `'inlineCode'`, only full-span matches (`start === 0 && end === text.length`) are accepted.
   * Overlapping candidates resolve deterministically by `start` asc, `order` asc, span length desc, and rule `id` asc.
   * @param text - Settled Markdown text or normalized inline-code value.
   * @param source - Whether `text` came from plain text or inline code.
   * @returns ordered plain-text and token segments, or `undefined` when no rules apply or no valid tokens match.
   */
  evaluate(text: string, source: MarkdownInlineSource): readonly MarkdownInlineSegment[] | undefined {
    if (text.length === 0) return undefined
    const applicable = source === 'text' ? this.textRules : this.inlineCodeRules
    if (applicable.length === 0) return undefined

    const candidates: InlineCandidate[] = []
    for (const rule of applicable) {
      let matched: readonly MarkdownInlineToken[]
      try {
        matched = rule.match(text, source)
      } catch (error: unknown) {
        console.error(`[ui-conversation] markdown-inline rule "${rule.id}" failed:`, error)
        continue
      }
      for (const token of matched) {
        if (
          !Number.isInteger(token.start)
          || !Number.isInteger(token.end)
          || token.start < 0
          || token.end > text.length
          || token.start >= token.end
          || token.kind.length === 0
        ) continue
        if (source === 'inlineCode' && (token.start !== 0 || token.end !== text.length)) continue
        candidates.push({ token, order: rule.order, ruleId: rule.id })
      }
    }
    if (candidates.length === 0) return undefined

    candidates.sort((left, right) =>
      left.token.start - right.token.start
      || left.order - right.order
      || (right.token.end - right.token.start) - (left.token.end - left.token.start)
      || compareStrings(left.ruleId, right.ruleId))

    const segments: MarkdownInlineSegment[] = []
    let cursor = 0
    for (const candidate of candidates) {
      if (candidate.token.start < cursor) continue
      if (candidate.token.start > cursor) {
        segments.push({ kind: 'text', text: text.slice(cursor, candidate.token.start) })
      }
      segments.push({
        kind: 'token',
        text: text.slice(candidate.token.start, candidate.token.end),
        token: candidate.token,
      })
      cursor = candidate.token.end
    }
    if (cursor < text.length) {
      segments.push({ kind: 'text', text: text.slice(cursor) })
    }
    return segments.length > 0 ? segments : undefined
  }

  protected override refresh(): void {
    this.rules = [...this.definitions.values()].sort((left, right) =>
      left.order - right.order || compareStrings(left.id, right.id))
    this.textRules = this.rules.filter(rule => rule.sources === undefined || rule.sources.includes('text'))
    this.inlineCodeRules = this.rules.filter(rule => rule.sources === undefined || rule.sources.includes('inlineCode'))
    this.revision++
    super.refresh()
  }
}
