/** Built-in Client inspect providers over live Client-owned services. */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import { EVENT_API, queryEventApi, queryServiceApi, SERVICE_API } from './api-catalog.ts'
import type { EventApiEntry, ServiceApiEntry } from './api-catalog.ts'
import type { ClientCordisInspectProviderRegistration } from './inspect-registry.ts'
import { CLIENT_SLOT_API } from './slot-catalog.ts'
import type { ClientSlotEntry } from './slot-catalog.ts'

/* jscpd:ignore-start */
const DEFAULT_CATALOG_LIMIT = 25
const MAX_CATALOG_LIMIT = 100
const DEFAULT_SLOT_NODE_LIMIT = 30
const MAX_SLOT_NODE_LIMIT = 200
const EMPTY_INPUT = { type: 'object', properties: {}, additionalProperties: false } as const
const ANY_OUTPUT = { description: 'JSON data owned by this inspect provider.' } as const
const SERVICE_INPUT = catalogInput('service', 'Exact Service key for full method signatures and referenced types. Omit for a paged directory.')
const EVENT_INPUT = catalogInput('event', 'Exact Event name for full listener contract and referenced types. Omit for a paged directory.')
const SERVICE_OUTPUT = {
  description: 'Paged Service directory with total/nextOffset, or one exact Service contract with only its referenced type declarations.',
} as const
const EVENT_OUTPUT = {
  description: 'Paged Event directory with total/nextOffset, or one exact Event contract with only its referenced type declarations.',
} as const
/* jscpd:ignore-end */
const SUBTREE_OUTPUT = {
  description: 'Compact topology trees bounded by limit. An exact Slot includes its catalog and occupants; an exact Factory includes identity, scope, and registrant.',
} as const
const SUBTREE_INPUT = {
  type: 'object',
  properties: {
    root: {
      type: 'string',
      description: 'Exact live Slot key or factory:<name>. When supplied, selected contains that declaration.',
    },
    prefix: {
      type: 'string',
      description: 'Case-insensitive prefix filter on Slot or Factory name when root is omitted.',
    },
    filter: {
      type: 'string',
      description: 'Case-insensitive substring filter on Slot/Factory name or purpose when root is omitted.',
    },
    limit: {
      type: 'number',
      description: `Maximum nodes returned in trees, from 1 to ${MAX_SLOT_NODE_LIMIT}; defaults to ${DEFAULT_SLOT_NODE_LIMIT}.`,
    },
  },
  additionalProperties: false,
} as const

/** Exact Client closure symbols exposed by the evaluator and guard. */
export const CLIENT_BUILTIN_INSPECTION: readonly JsonValue[] = [
  {
    name: 'ctx',
    description: 'Restricted Cordis Context. Prefer ctx.get(name) with an undefined check; use inject only for hard dependencies.',
    signatures: [
      'ctx.get(name: string): unknown | undefined',
      'ctx.on(name: string, listener: Function): () => void',
      'ctx.provide(name: string, value: unknown): () => void',
      'ctx.effect(callback: Function, label?: string): () => void',
    ],
  },
  {
    name: 'React',
    description: 'React runtime exposed without JSX transformation.',
    signatures: ['React.createElement(type, props, ...children): ReactElement', 'React.useState(initial)', 'React.useEffect(effect, deps)'],
  },
  {
    name: 'host',
    description: 'Package-private JSON RPC from Client to this Package\'s Host half.',
    signatures: ['host.call(method: string, args?: JsonValue): Promise<JsonValue>'],
  },
  {
    name: 'styles',
    description: 'Package-owned stylesheet insertion cleaned up with the Client run.',
    signatures: ['styles.insert(css: string): () => void'],
  },
  {
    name: 'console',
    description: 'Package-tagged browser logging.',
    signatures: ['console.log(...values): void', 'console.error(...values): void'],
  },
]

/**
 * Construct the first-party Client provider registrations.
 * @param ctx - Client context used for live Service-backed queries.
 * @returns registrations for static catalogs and live Client capabilities.
 */
export function clientInspectProviders(ctx: Context): ClientCordisInspectProviderRegistration[] {
  return [
    registration(
      'Service',
      'Progressive Client Service discovery: paged/filterable directory, then one exact coding contract.',
      'listService',
      input => readExact(input, 'service') !== undefined
        ? queryServiceApi(readExact(input, 'service')) as unknown as JsonValue
        : queryServiceCatalog(input, SERVICE_API),
      SERVICE_INPUT,
      SERVICE_OUTPUT,
    ),
    registration(
      'Event',
      'Progressive Client Event discovery: paged/filterable listener directory, then one exact event contract.',
      'listEvents',
      input => readExact(input, 'event') !== undefined
        ? queryEventApi(readExact(input, 'event')) as unknown as JsonValue
        : queryEventCatalog(input, EVENT_API),
      EVENT_INPUT,
      EVENT_OUTPUT,
    ),
    registration('Builtin', 'Plain-JavaScript symbols available to a dynamic Client half.', 'listBuiltins', () => ({
      builtins: [...CLIENT_BUILTIN_INSPECTION],
      referencedTypes: [],
    })),
    {
      manifest: {
        id: 'Slots',
        description: 'Progressive live Slot inspection with explicit Slot and Factory topology nodes.',
        methods: [{
          name: 'listSubTree',
          description: 'Return compact live Slot and Factory trees, plus available detail for one exact root.',
          inputSchema: SUBTREE_INPUT,
          outputSchema: SUBTREE_OUTPUT,
        }],
      },
      query(method, input) {
        if (method !== 'listSubTree') throw new Error(`unknown Slots inspect method "${method}"`)
        const slots = ctx.get('slots')
        if (slots === undefined) throw new Error('Client Slots service is not running')
        const query = parseSubTreeQuery(input)
        const rawTrees = slots.snapshot(query.root)
        const selected = rawTrees[0]
        const filteredTrees = query.root === undefined && (query.prefix !== undefined || query.filter !== undefined)
          ? rawTrees
            .map(node => filterSlotTree(node, query.prefix, query.filter))
            .filter((node): node is LiveCompositionNode => node !== undefined)
          : rawTrees
        const totalNodes = countSlotNodes(filteredTrees)
        const { trees, emitted } = compactSlotTrees(filteredTrees, query.limit)
        return Promise.resolve({
          ...query.root === undefined ? {} : { requestedRoot: { name: query.root, available: rawTrees.length > 0 } },
          trees,
          ...query.root === undefined || selected === undefined ? {} : { selected: inspectLiveSlot(selected) },
          ...emitted < totalNodes
            ? {
              totalNodes,
              returnedNodes: emitted,
              truncated: true,
              hint: `Pass prefix, filter, or limit (up to ${MAX_SLOT_NODE_LIMIT}) to narrow trees; pass root for full slot registration, keyDomain, and ownerProps.`,
            }
            : {},
          referencedTypes: [],
        })
      },
    },
    registration('Theme', 'Current theme token names and light/dark override requirements.', 'listTokens', () => {
      const theme = ctx.get('theme')
      if (theme === undefined) throw new Error('Client Theme service is not running')
      return { tokens: theme.exportInspectTokens(), referencedTypes: [] } as unknown as JsonValue
    }),
  ]
}

/* jscpd:ignore-start */
function registration(
  id: string,
  description: string,
  method: string,
  query: (input: JsonValue | undefined) => JsonValue | Promise<JsonValue>,
  inputSchema: JsonValue = EMPTY_INPUT,
  outputSchema: JsonValue = ANY_OUTPUT,
): ClientCordisInspectProviderRegistration {
  return {
    manifest: {
      id,
      description,
      methods: [{
        name: method,
        description,
        inputSchema,
        outputSchema,
      }],
    },
    async query(requested, input) {
      if (requested !== method) throw new Error(`unknown ${id} inspect method "${requested}"`)
      return await query(input)
    },
  }
}

function catalogInput(field: string, description: string): JsonValue {
  return {
    type: 'object',
    properties: {
      [field]: { type: 'string', description },
      prefix: { type: 'string', description: 'Case-insensitive prefix filter in directory mode.' },
      filter: { type: 'string', description: 'Case-insensitive substring filter across name, description, and signatures in directory mode.' },
      offset: { type: 'number', description: 'Zero-based directory offset; defaults to 0.' },
      limit: { type: 'number', description: `Directory page size, from 1 to ${MAX_CATALOG_LIMIT}; defaults to ${DEFAULT_CATALOG_LIMIT}.` },
    },
    additionalProperties: false,
  }
}

interface CatalogQuery {
  prefix: string | undefined
  filter: string | undefined
  offset: number
  limit: number
}

function readExact(input: JsonValue | undefined, field: string): string | undefined {
  if (input === undefined || input === null || Array.isArray(input) || typeof input !== 'object') return undefined
  const value = input[field]
  return typeof value === 'string' ? value : undefined
}

function inputFields(input: JsonValue | undefined): Record<string, JsonValue> {
  return input !== undefined && input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
}

function readOptionalText(fields: Record<string, JsonValue>, key: string): string | undefined {
  const value = fields[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') throw new Error(`${key} must be a non-empty string`)
  return value
}

function parseCatalogQuery(input: JsonValue | undefined): CatalogQuery {
  const fields = inputFields(input)
  const offset = fields.offset ?? 0
  const limit = fields.limit ?? DEFAULT_CATALOG_LIMIT
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw new Error('offset must be a non-negative integer')
  }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_CATALOG_LIMIT) {
    throw new Error(`limit must be an integer from 1 to ${MAX_CATALOG_LIMIT}`)
  }
  return {
    prefix: readOptionalText(fields, 'prefix')?.toLowerCase(),
    filter: readOptionalText(fields, 'filter')?.toLowerCase(),
    offset,
    limit,
  }
}

const MEMBER_NAME_PATTERN = new RegExp(
  String.raw`^(?:(?:declare|public|abstract|override|readonly|async|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*|\[[^\]]+\])\s*(?:\?|:|<|\()`,
)

function methodName(signature: string): string {
  const withoutDecorators = signature.replace(/^(?:@\w+(?:\([^)]*\))?\s+)+/, '')
  const member = MEMBER_NAME_PATTERN.exec(withoutDecorators)
  if (member?.[1] !== undefined) return member[1]
  const call = /\b(?:async\s+\*?|get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(withoutDecorators)
  return call?.[1] ?? signature
}

function queryServiceCatalog(input: JsonValue | undefined, services: readonly ServiceApiEntry[]): JsonValue {
  const { prefix, filter, offset, limit } = parseCatalogQuery(input)
  const matching = services.filter((service) => {
    if (prefix !== undefined && !service.key.toLowerCase().startsWith(prefix)) return false
    if (filter === undefined) return true
    return service.key.toLowerCase().includes(filter)
      || service.summary.toLowerCase().includes(filter)
      || service.methods.some(method => method.signature.toLowerCase().includes(filter))
  })
  const page = matching.slice(offset, offset + limit)
  const end = offset + page.length
  return {
    mode: 'catalog',
    services: page.map(service => ({
      key: service.key,
      description: service.summary,
      methods: service.methods.map(method => methodName(method.signature)),
    })),
    total: matching.length,
    nextOffset: end < matching.length ? end : null,
    ...end < matching.length
      ? { hint: 'Use prefix, filter, or offset/limit to browse; pass service for full method signatures and referenced types.' }
      : {},
  }
}

function queryEventCatalog(input: JsonValue | undefined, events: readonly EventApiEntry[]): JsonValue {
  const { prefix, filter, offset, limit } = parseCatalogQuery(input)
  const matching = events.filter((event) => {
    if (prefix !== undefined && !event.name.toLowerCase().startsWith(prefix)) return false
    if (filter === undefined) return true
    return event.name.toLowerCase().includes(filter)
      || event.summary.toLowerCase().includes(filter)
      || event.signature.toLowerCase().includes(filter)
  })
  const page = matching.slice(offset, offset + limit)
  const end = offset + page.length
  return {
    mode: 'catalog',
    events: page.map(event => ({
      name: event.name,
      description: event.summary,
      mode: event.mode,
      signature: event.signature,
    })),
    total: matching.length,
    nextOffset: end < matching.length ? end : null,
    ...end < matching.length
      ? { hint: 'Use prefix, filter, or offset/limit to browse; pass event for full listener contract and referenced types.' }
      : {},
  }
}
/* jscpd:ignore-end */

type LiveCompositionNode = ReturnType<SlotRegistry['snapshot']>[number]
type LiveSlotNode = Extract<LiveCompositionNode, { type: 'slot' }>

const SLOT_CATALOG = new Map(CLIENT_SLOT_API.map(entry => [entry.key, entry]))
const GUARDED_SLOT_KEYS = new Map<string, {
  description: string
  values: readonly { value: string; description: string }[]
}>([
  ['tool.view.cordis', {
    description: 'fixed by the dynamic Client Guard',
    values: [{
      value: 'self',
      description: 'The only accepted key. The Guard binds it to this Package\'s pluginId and packageId.',
    }],
  }],
])

function parseSubTreeQuery(input: JsonValue | undefined): {
  root: string | undefined
  prefix: string | undefined
  filter: string | undefined
  limit: number
} {
  const fields = inputFields(input)
  const limit = fields.limit ?? DEFAULT_SLOT_NODE_LIMIT
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_SLOT_NODE_LIMIT) {
    throw new Error(`limit must be an integer from 1 to ${MAX_SLOT_NODE_LIMIT}`)
  }
  return {
    root: readOptionalText(fields, 'root'),
    prefix: readOptionalText(fields, 'prefix')?.toLowerCase(),
    filter: readOptionalText(fields, 'filter')?.toLowerCase(),
    limit,
  }
}

function matchesSlotNode(
  node: LiveCompositionNode,
  prefix: string | undefined,
  filter: string | undefined,
): boolean {
  const name = node.name.toLowerCase()
  if (prefix !== undefined && !name.startsWith(prefix)) return false
  if (filter === undefined) return true
  if (name.includes(filter)) return true
  const summary = node.type === 'slot' ? SLOT_CATALOG.get(node.name)?.summary.toLowerCase() : undefined
  return summary !== undefined && summary.includes(filter)
}

function filterSlotChildren(
  children: readonly LiveSlotNode[],
  prefix: string | undefined,
  filter: string | undefined,
): LiveSlotNode[] {
  return children
    .map(child => filterSlotNode(child, prefix, filter))
    .filter((child): child is LiveSlotNode => child !== undefined)
}

function filterSlotNode(
  node: LiveSlotNode,
  prefix: string | undefined,
  filter: string | undefined,
): LiveSlotNode | undefined {
  if (matchesSlotNode(node, prefix, filter)) return node
  const children = filterSlotChildren(node.children, prefix, filter)
  return children.length === 0 ? undefined : { ...node, children }
}

function filterSlotTree(
  node: LiveCompositionNode,
  prefix: string | undefined,
  filter: string | undefined,
): LiveCompositionNode | undefined {
  if (node.type === 'slot') return filterSlotNode(node, prefix, filter)
  if (matchesSlotNode(node, prefix, filter)) return node
  const children = filterSlotChildren(node.children, prefix, filter)
  return children.length === 0 ? undefined : { ...node, children }
}

function countSlotNodes(nodes: readonly LiveCompositionNode[]): number {
  let count = 0
  for (const node of nodes) count += 1 + countSlotNodes(node.children)
  return count
}

function compactSlotTrees(
  nodes: readonly LiveCompositionNode[],
  limit: number,
): { trees: JsonValue[]; emitted: number } {
  const budget = { remaining: limit, emitted: 0 }
  const trees: JsonValue[] = []
  for (const node of nodes) {
    if (budget.remaining <= 0) break
    trees.push(compactSlotTree(node, budget))
  }
  return { trees, emitted: budget.emitted }
}

function compactSlotTree(
  node: LiveCompositionNode,
  budget: { remaining: number; emitted: number },
): JsonValue {
  budget.remaining -= 1
  budget.emitted += 1
  const children: JsonValue[] = []
  for (const child of node.children) {
    if (budget.remaining <= 0) break
    children.push(compactSlotTree(child, budget))
  }
  if (node.type === 'factory') {
    return {
      type: node.type,
      name: node.name,
      scope: node.scope,
      children,
    }
  }
  const catalog = SLOT_CATALOG.get(node.name)
  return {
    type: node.type,
    name: node.name,
    kind: node.kind,
    scope: node.scope,
    ...catalog === undefined ? {} : {
      purpose: catalog.summary,
      replaceRisk: catalog.replaceRisk,
    },
    children,
  }
}

function inspectLiveSlot(node: LiveCompositionNode): JsonValue {
  if (node.type === 'factory') {
    return {
      type: node.type,
      name: node.name,
      scope: node.scope,
      ...node.registrant === undefined ? {} : { registrant: node.registrant },
    }
  }
  const catalog = SLOT_CATALOG.get(node.name)
  return {
    type: node.type,
    name: node.name,
    kind: node.kind,
    scope: node.scope,
    ...node.declaredBy === undefined ? {} : { declaredBy: node.declaredBy },
    occupants: node.occupants.map(occupant => ({ ...occupant })),
    ...catalog === undefined ? {} : { catalog: inspectSlotCatalog(catalog) },
  }
}

function inspectSlotCatalog(entry: ClientSlotEntry): JsonValue {
  const guardedKeys = GUARDED_SLOT_KEYS.get(entry.key)
  return {
    description: entry.doc,
    registration: entry.registerOptions.map(option => ({
      name: option.name,
      type: option.type,
      required: option.requirement === 'required',
      description: option.doc,
    })),
    ownerProps: [...entry.ownerProps],
    ownerPropsReferences: [...entry.ownerPropsReferences],
    standardProps: [...entry.standardProps],
    keyDomain: guardedKeys?.description ?? entry.keyDomain,
    ...guardedKeys === undefined ? {} : { allowedKeys: guardedKeys.values.map(value => ({ ...value })) },
    hookContext: entry.hookContext,
    slotInject: entry.slotInject,
    replaceRisk: entry.replaceRisk,
  }
}
