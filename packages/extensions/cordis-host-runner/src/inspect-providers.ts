/** First-party Host inspect providers that the runner registers into its inspection registry. */

import type { Context } from '@deepseek-ai/cordis'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { projectToolSchema, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { EVENT_API, queryEventApi, queryServiceApi, SERVICE_API } from './api-catalog.ts'
import type { EventApiEntry, ServiceApiEntry } from './api-catalog.ts'
import { queryLiveConfig } from './inspect-config.ts'
import { InspectError, type HostCordisInspectProviderRegistration } from './inspect-registry.ts'

const DEFAULT_CATALOG_LIMIT = 25
const MAX_CATALOG_LIMIT = 100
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
const CONFIG_INPUT: JsonValue = {
  type: 'object',
  properties: {
    entry: { type: 'string', description: 'Exact Loader entry id from the directory; returns that entry\'s projected Config schema.' },
    name: { type: 'string', description: 'Exact plugin package name; limits the directory to its entries.' },
    offset: { type: 'number', description: 'Zero-based directory offset; defaults to 0.' },
    limit: { type: 'number', description: 'Directory page size, from 1 to 100; defaults to 25.' },
  },
  additionalProperties: false,
}
const CONFIG_OUTPUT = {
  description: 'One directory page of live entries with patch ids, Config status, total, and nextOffset, or one entry\'s projected JSON Schema with shared definitions, omission acceptance, and projection limitations.',
} as const
const RUNTIME_OUTPUT = {
  description: 'Object whose version field is the exact running DSH version.',
} as const
const HOST_EVENTS = EVENT_API.filter(event => !event.name.startsWith('cordis/'))

/**
 * Construct Host providers over generated Catalogs, evaluator declarations, and live Tool scope.
 * @param ctx - Host context used for live Loader Config and Agent-scoped Tool queries.
 * @returns registrations for static catalogs and live Host capabilities.
 */
export function hostInspectProviders(ctx: Context): HostCordisInspectProviderRegistration[] {
  return [
    registration(
      'Service',
      'Progressive Host Service discovery: paged/filterable directory, then one exact coding contract.',
      'listService',
      input => readExact(input, 'service') !== undefined
        ? queryServiceApi(readExact(input, 'service')) as unknown as JsonValue
        : queryServiceCatalog(input, SERVICE_API),
      SERVICE_INPUT,
      SERVICE_OUTPUT,
    ),
    registration(
      'Event',
      'Progressive Host Event discovery: paged/filterable listener directory, then one exact event contract.',
      'listEvents',
      input => readExact(input, 'event') !== undefined
        ? queryEventApi(readExact(input, 'event'), HOST_EVENTS) as unknown as JsonValue
        : queryEventCatalog(input, HOST_EVENTS),
      EVENT_INPUT,
      EVENT_OUTPUT,
    ),
    registration(
      'Config',
      'Progressive live plugin Config discovery: paged entry directory with schema status, then one entry\'s exact JSON Schema.',
      'listConfigs',
      input => queryLiveConfig(ctx, input),
      CONFIG_INPUT,
      CONFIG_OUTPUT,
    ),
    registration(
      'Runtime',
      'Running DSH version, the version that plugin engines.dsh ranges and DSH peer dependencies are checked against.',
      'getVersion',
      () => ({ version: getDshRuntimeVersion() }),
      undefined,
      RUNTIME_OUTPUT,
    ),
    {
      manifest: {
        id: 'Tool',
        description: 'Tools the requesting Agent can call directly: under a native root, every tool it sees, including scoped and dynamic registrations; under a PTC root, only the program entry.',
        methods: [{
          name: 'listTools',
          description: 'Return the schema of every Tool this Agent can call directly now.',
          inputSchema: EMPTY_INPUT,
          outputSchema: ANY_OUTPUT,
        }],
      },
      query(method, _input, context) {
        if (method !== 'listTools') throw new InspectError(`unknown Tool inspect method "${method}"`, 'INSPECT_METHOD_NOT_FOUND')
        // Detached projection: parameters are lossless JSON Schema.
        const tools = ctx.tools.getAll(context.agent).map((tool) => {
          const schema = projectToolSchema(tool, true)
          return { ...schema, parameters: schema.parameters as Record<string, JsonValue> }
        })
        return Promise.resolve({ tools })
      },
    },
  ]
}

function registration(
  id: string,
  description: string,
  method: string,
  query: (input: JsonValue | undefined) => JsonValue | Promise<JsonValue>,
  inputSchema: JsonValue = EMPTY_INPUT,
  outputSchema: JsonValue = ANY_OUTPUT,
): HostCordisInspectProviderRegistration {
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
      if (requested !== method) throw new InspectError(`unknown ${id} inspect method "${requested}"`, 'INSPECT_METHOD_NOT_FOUND')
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

function readOptionalText(fields: Record<string, JsonValue>, key: string): string | undefined {
  const value = fields[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') throw new ToolArgsError([`${key} must be a non-empty string`])
  return value
}

function readBoundedInteger(
  fields: Record<string, JsonValue>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  message: string,
): number {
  const value = fields[key] ?? fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolArgsError([message])
  }
  return value
}

function parseCatalogQuery(input: JsonValue | undefined): CatalogQuery {
  const fields = input !== undefined && input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const offset = readBoundedInteger(fields, 'offset', 0, 0, Number.MAX_SAFE_INTEGER, 'offset must be a non-negative integer')
  const limit = readBoundedInteger(
    fields,
    'limit',
    DEFAULT_CATALOG_LIMIT,
    1,
    MAX_CATALOG_LIMIT,
    `limit must be an integer from 1 to ${MAX_CATALOG_LIMIT}`,
  )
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
  // Flattened decorator comments (`@Remote // ... async name(...)`) precede the signature.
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
