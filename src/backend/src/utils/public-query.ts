/**
 * Allowlist and page-size caps for public Strapi content-API read routes
 * (achievements, evidences, endorsements).
 *
 * Strapi 5's `plugin::upload.file` exposes a polymorphic `related` relation
 * without `private: true`, so unguarded `populate` on media fields (or on
 * `endorsement.endorser`) enables multi-megabyte amplification and profile
 * data leaks. This module enforces per-route allowlists before querying the DB
 * while letting Strapi's own `validateQuery` handle operator syntax where used.
 *
 * Policy:
 * - Unknown top-level keys, `locale`, and `publicationState`: ignored (stripped
 *   before reaching Strapi/DB, no 400).
 * - `populate=*`: expanded to a flat depth-1 allowlist (no nested media/component
 *   relations; public profile fields only on `creator`/`endorser`).
 * - Disallowed `populate`, `fields`, `filters`, `sort`, or invalid pagination
 *   (`<= 0`, non-integer, malformed): rejected with 400.
 * - `pagination[pageSize]` / `pagination[limit]` > `PUBLIC_MAX_PAGE_SIZE` (50):
 *   clamped to 50 (same silent-clamp convention Strapi applies at its global
 *   `maxLimit` of 100 in `config/api.ts`, reflected in `meta.pagination`).
 * - Direct level-2 keys on `creator`/`endorser` keep #52's narrowing to public
 *   profile fields (+ optional `image.url`).
 */

import { PROFILE_FIELDS } from './public-profile'

export const PUBLIC_DEFAULT_PAGE_SIZE = 25
export const PUBLIC_MAX_PAGE_SIZE = 50
export const PUBLIC_MAX_SEARCH_LENGTH = 200
export const PUBLIC_MAX_FILTER_DEPTH = 6
export const PUBLIC_MAX_FILTER_NODES = 50
export const PUBLIC_MAX_IN_ITEMS = 50

export const PUBLIC_MEDIA_FIELDS = [
  'id', 'documentId', 'name', 'alternativeText', 'caption', 'width', 'height',
  'formats', 'hash', 'ext', 'mime', 'size', 'url', 'previewUrl', 'provider',
  'provider_metadata', 'createdAt', 'updatedAt', 'publishedAt',
] as const

export const PUBLIC_PROFILE_FILTER_FIELDS = ['id', 'documentId', 'name', 'did', 'didSlug'] as const

// SQL filter matching `isPublicCredential` (NULL is treated as public).
export const PUBLIC_LINK_ACTIVE_FILTER = {
  $or: [{ publicLinkActive: true }, { publicLinkActive: { $null: true } }],
}
export const PUBLIC_RECIPIENT_NAME_FILTER = {
  $or: [{ publicRecipientName: true }, { publicRecipientName: { $null: true } }],
}

const LOGICAL_OPS = new Set(['$and', '$or', '$not'])
const LEAF_OPS = new Set([
  '$eq', '$eqi', '$ne', '$nei', '$lt', '$lte', '$gt', '$gte', '$in', '$notIn',
  '$contains', '$notContains', '$containsi', '$notContainsi', '$null', '$notNull',
  '$between', '$startsWith', '$startsWithi', '$endsWith', '$endsWithi',
])
const SORT_DIRS = new Set(['asc', 'desc'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface PublicPopulateTarget {
  kind: 'media' | 'component' | 'public-profile'
  fields: readonly string[]
}

export interface PublicQueryPolicy {
  scalarFields: readonly string[]
  filterScalarFields?: readonly string[]
  sortScalarFields?: readonly string[]
  filterComponents?: Record<string, readonly string[]>
  profileFilterFields?: Record<string, readonly string[]>
  populate: Record<string, PublicPopulateTarget>
  maxPageSize?: number
}

export interface PreparePublicQueryResult {
  ok: boolean
  query?: Record<string, any>
  error?: string
}

const isObj = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isPrim = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
const isTrue = (v: unknown) => v === true || v === 'true' || v === '1'
const isFalse = (v: unknown) => v === false || v === 'false' || v === '0'
const fail = (error: string) => ({ ok: false, error })

function parseStrictInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

function splitList(value: unknown, label: string): { ok: boolean; items?: string[]; error?: string } {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : null
  if (!raw) return fail(`Unsupported ${label} parameter`)
  const items: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') return fail(`Unsupported ${label} entry`)
    for (const part of entry.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) return fail(`Empty ${label} entry`)
      items.push(trimmed)
    }
  }
  return { ok: true, items }
}

/** Resolve public profile fields present on the running Strapi schema (`didSlug` on certo-trama). */
export function availablePublicProfileFields(strapi?: any): string[] {
  const attrs = strapi?.contentType?.('api::profile.profile')?.attributes
  if (!isObj(attrs)) return PROFILE_FIELDS.filter((f) => f !== 'didSlug')
  return PROFILE_FIELDS.filter((f) => f === 'id' || Object.prototype.hasOwnProperty.call(attrs, f))
}

export function availablePublicProfileFilterFields(strapi?: any): string[] {
  const attrs = strapi?.contentType?.('api::profile.profile')?.attributes
  if (!isObj(attrs)) return PUBLIC_PROFILE_FILTER_FIELDS.filter((f) => f !== 'didSlug')
  return PUBLIC_PROFILE_FILTER_FIELDS.filter(
    (f) => f === 'id' || f === 'documentId' || Object.prototype.hasOwnProperty.call(attrs, f),
  )
}

function checkFields(
  raw: unknown,
  allowedList: readonly string[],
  label: string,
): { ok: boolean; fields?: string[]; error?: string } {
  if (raw === undefined || raw === '*') return { ok: true }
  const parsed = splitList(raw, label)
  if (!parsed.ok) return fail(parsed.error!)
  const allowed = new Set(allowedList)
  const fields: string[] = []
  for (const f of parsed.items!) {
    if (f === '*') return { ok: true }
    if (!allowed.has(f)) return fail(`Field "${f}" is not allowed in ${label}`)
    if (!fields.includes(f)) fields.push(f)
  }
  return { ok: true, fields }
}

function checkLeafPopulate(
  name: string,
  raw: unknown,
  allowedFields: readonly string[],
): { ok: boolean; option?: any; error?: string } {
  if (isFalse(raw)) return { ok: true }
  if (isTrue(raw)) return { ok: true, option: true }
  if (raw === '*') return fail(`Nested wildcard populate on "${name}" is not allowed`)
  if (!isObj(raw)) return fail(`Unsupported populate option for "${name}"`)
  for (const k of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(k) || k !== 'fields') return fail(`Nested populate option "${k}" on "${name}" is not allowed`)
  }
  const f = checkFields(raw.fields, allowedFields, `populate.${name}.fields`)
  return f.ok ? { ok: true, option: f.fields ? { fields: f.fields } : true } : fail(f.error!)
}

function checkProfilePopulate(
  name: string,
  raw: unknown,
  target: PublicPopulateTarget,
): { ok: boolean; option?: any; error?: string } {
  const defaults = [...target.fields]
  if (isFalse(raw)) return { ok: true }
  if (isTrue(raw)) return { ok: true, option: { fields: defaults } }
  if (raw === '*') return { ok: true, option: { fields: defaults, populate: { image: { fields: ['url'] } } } }
  if (!isObj(raw)) return fail(`Unsupported populate option for "${name}"`)

  for (const k of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(k) || (k !== 'fields' && k !== 'populate')) {
      return fail(`Nested option "${k}" on "${name}" is not allowed`)
    }
  }

  let fields = defaults
  if (raw.fields !== undefined && raw.fields !== '*') {
    const parsed = splitList(raw.fields, `populate.${name}.fields`)
    if (!parsed.ok) return fail(parsed.error!)
    const allowed = new Set(target.fields)
    // Preserve PR #52 narrowing: private profile fields fall back to ['id'].
    const kept = Array.from(new Set(parsed.items!.filter((f) => allowed.has(f))))
    fields = kept.length ? kept : ['id']
  }

  let includeImage = false
  const nested = raw.populate
  if (nested !== undefined && !isFalse(nested)) {
    if (nested === '*' || isTrue(nested)) {
      includeImage = true
    } else if (typeof nested === 'string' || Array.isArray(nested)) {
      const parsed = splitList(nested, `populate.${name}.populate`)
      if (!parsed.ok) return fail(parsed.error!)
      for (const item of parsed.items!) {
        if (item.includes('.') || item === 'related' || item === 'on') {
          return fail(`Nested populate "${item}" on "${name}" is not allowed`)
        }
        if (item === '*' || item === 'image') includeImage = true
      }
    } else if (isObj(nested)) {
      for (const [k, v] of Object.entries(nested)) {
        if (FORBIDDEN_KEYS.has(k) || k === 'related' || k === 'on') {
          return fail(`Nested populate "${k}" on "${name}" is not allowed`)
        }
        if (k === 'image') {
          const img = checkLeafPopulate(`${name}.image`, v, ['id', 'url'])
          if (!img.ok) return fail(img.error!)
          includeImage = img.option !== undefined
        } else if (isObj(v) && ('populate' in v || 'on' in v || 'filters' in v || 'sort' in v)) {
          return fail(`Nested populate under "${name}.${k}" is not allowed`)
        }
      }
    } else {
      return fail(`Unsupported nested populate on "${name}"`)
    }
  }

  return { ok: true, option: { fields, ...(includeImage ? { populate: { image: { fields: ['url'] } } } : {}) } }
}

function expandWildcard(policy: PublicQueryPolicy): Record<string, any> {
  return Object.fromEntries(
    Object.entries(policy.populate).map(([k, t]) => [k, t.kind === 'public-profile' ? { fields: [...t.fields] } : true]),
  )
}

function checkPopulate(raw: unknown, policy: PublicQueryPolicy): { ok: boolean; populate?: Record<string, any>; error?: string } {
  if (raw === undefined || isFalse(raw)) return { ok: true }
  if (raw === '*' || isTrue(raw)) return { ok: true, populate: expandWildcard(policy) }

  if (typeof raw === 'string' || Array.isArray(raw)) {
    const parsed = splitList(raw, 'populate')
    if (!parsed.ok) return fail(parsed.error!)
    const out: Record<string, any> = {}
    for (const entry of parsed.items!) {
      if (entry === '*') { Object.assign(out, expandWildcard(policy)); continue }
      const segs = entry.split('.')
      if (segs.some((s) => !s || FORBIDDEN_KEYS.has(s))) return fail(`Invalid populate path "${entry}"`)
      const [root, second, ...rest] = segs
      const target = policy.populate[root]
      if (!target) return fail(`Populate target "${root}" is not allowed`)
      if (segs.length === 1) {
        out[root] = out[root] ?? (target.kind === 'public-profile' ? { fields: [...target.fields] } : true)
        continue
      }
      if (target.kind !== 'public-profile' || rest.length > 0 || second === 'related' || second === 'on') {
        return fail(`Nested populate "${entry}" is not allowed`)
      }
      const next = second === 'image' || second === '*'
        ? { fields: [...target.fields], populate: { image: { fields: ['url'] } } }
        : { fields: [...target.fields] }
      out[root] = isObj(out[root]) ? { ...out[root], ...next, ...(out[root].populate || next.populate ? { populate: { ...(out[root].populate || {}), ...(next.populate || {}) } } : {}) } : next
    }
    return Object.keys(out).length ? { ok: true, populate: out } : { ok: true }
  }

  if (!isObj(raw)) return fail('Unsupported populate parameter')
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k) || k === 'on') return fail(`Invalid populate key "${k}"`)
    const target = policy.populate[k]
    if (!target) return fail(`Populate target "${k}" is not allowed`)
    const res = target.kind === 'public-profile'
      ? checkProfilePopulate(k, v, target)
      : checkLeafPopulate(k, v, target.fields)
    if (!res.ok) return fail(res.error!)
    if (res.option !== undefined) out[k] = res.option
  }
  return Object.keys(out).length ? { ok: true, populate: out } : { ok: true }
}

function checkFilters(raw: unknown, policy: PublicQueryPolicy): { ok: boolean; error?: string } {
  if (raw === undefined) return { ok: true }
  const scalars = new Set(policy.filterScalarFields ?? policy.scalarFields)
  const nested = new Map<string, Set<string>>([
    ...Object.entries(policy.filterComponents ?? {}).map(([k, v]) => [k, new Set(v)] as const),
    ...Object.entries(policy.profileFilterFields ?? {}).map(([k, v]) => [k, new Set(v)] as const),
  ])
  let nodes = 0
  const bump = (depth: number) =>
    ++nodes > PUBLIC_MAX_FILTER_NODES ? fail('Filter query exceeds maximum complexity')
      : depth > PUBLIC_MAX_FILTER_DEPTH ? fail('Filter query exceeds maximum nesting depth') : null

  const walkLeaf = (val: unknown, depth: number): { ok: boolean; error?: string } => {
    const err = bump(depth); if (err) return err
    if (val === null || isPrim(val)) return { ok: true }
    if (!isObj(val)) return fail('Unsupported filter value')
    for (const [op, opVal] of Object.entries(val)) {
      if (FORBIDDEN_KEYS.has(op)) return fail('Invalid filter operator')
      if (LOGICAL_OPS.has(op)) {
        const branch = walkBranch(op, opVal, depth + 1, walkLeaf)
        if (!branch.ok) return branch
        continue
      }
      if (!LEAF_OPS.has(op)) return fail(`Unsupported filter operator "${op}"`)
      if (op === '$in' || op === '$notIn' || op === '$between') {
        if (!Array.isArray(opVal) || opVal.length > PUBLIC_MAX_IN_ITEMS || !opVal.every((x) => x === null || isPrim(x))) {
          return fail(`Operator "${op}" expects a bounded list of scalar values`)
        }
        if (op === '$between' && opVal.length !== 2) return fail('Operator "$between" expects exactly two values')
      } else if (opVal !== null && !isPrim(opVal)) {
        return fail(`Operator "${op}" expects a scalar value`)
      }
    }
    return { ok: true }
  }

  const walkBranch = (
    op: string,
    val: unknown,
    depth: number,
    recurse: (node: unknown, d: number) => { ok: boolean; error?: string },
  ): { ok: boolean; error?: string } => {
    if (op === '$not') return recurse(val, depth)
    if (!Array.isArray(val) || val.length > PUBLIC_MAX_IN_ITEMS) return fail(`Operator "${op}" expects a bounded array`)
    for (const item of val) {
      const r = recurse(item, depth)
      if (!r.ok) return r
    }
    return { ok: true }
  }

  const walkMap = (
    node: unknown,
    depth: number,
    allowed: Set<string>,
    subMaps?: Map<string, Set<string>>,
    prefix = '',
  ): { ok: boolean; error?: string } => {
    const err = bump(depth); if (err) return err
    if (!isObj(node)) return fail(prefix ? `Unsupported filter on "${prefix}"` : 'Filters must be an object')
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(k)) return fail('Invalid filter key')
      if (LOGICAL_OPS.has(k)) {
        const r = walkBranch(k, v, depth + 1, (n, d) => walkMap(n, d, allowed, subMaps, prefix))
        if (!r.ok) return r
        continue
      }
      if (allowed.has(k)) {
        const r = walkLeaf(v, depth + 1)
        if (!r.ok) return r
        continue
      }
      const sub = subMaps?.get(k)
      if (sub) {
        const r = walkMap(v, depth + 1, sub, undefined, k)
        if (!r.ok) return r
        continue
      }
      return fail(`Filtering on "${prefix ? `${prefix}.${k}` : k}" is not allowed`)
    }
    return { ok: true }
  }

  return walkMap(raw, 0, scalars, nested)
}

function checkSort(raw: unknown, policy: PublicQueryPolicy): { ok: boolean; error?: string } {
  if (raw === undefined) return { ok: true }
  const scalars = new Set(policy.sortScalarFields ?? policy.scalarFields)
  const profiles = new Map(Object.entries(policy.profileFilterFields ?? {}).map(([k, v]) => [k, new Set(v)]))
  const items = Array.isArray(raw) ? raw : [raw]
  if (items.length > 10) return fail('Too many sort clauses')

  for (const item of items) {
    if (typeof item === 'string') {
      for (const part of item.split(',').map((p) => p.trim())) {
        if (!part) return fail('Empty sort entry')
        const [field, dir, extra] = part.split(':')
        if (extra !== undefined || (dir !== undefined && !SORT_DIRS.has(dir.trim().toLowerCase()))) {
          return fail(`Invalid sort entry "${part}"`)
        }
        const segs = field.trim().split('.')
        if (segs.some((s) => !s || FORBIDDEN_KEYS.has(s))) return fail(`Invalid sort field "${field}"`)
        const ok = segs.length === 1 ? scalars.has(segs[0])
          : segs.length === 2 ? Boolean(profiles.get(segs[0])?.has(segs[1])) : false
        if (!ok) return fail(`Sorting on "${field.trim()}" is not allowed`)
      }
    } else if (isObj(item)) {
      for (const [k, v] of Object.entries(item)) {
        if (FORBIDDEN_KEYS.has(k)) return fail('Invalid sort key')
        if (typeof v === 'string') {
          if (!SORT_DIRS.has(v.trim().toLowerCase()) || !scalars.has(k)) return fail(`Sorting on "${k}" is not allowed`)
        } else if (isObj(v) && profiles.has(k)) {
          for (const [sk, sv] of Object.entries(v)) {
            if (FORBIDDEN_KEYS.has(sk) || !profiles.get(k)!.has(sk) || typeof sv !== 'string' || !SORT_DIRS.has(sv.trim().toLowerCase())) {
              return fail(`Sorting on "${k}.${sk}" is not allowed`)
            }
          }
        } else {
          return fail(`Sorting on "${k}" is not allowed`)
        }
      }
    } else {
      return fail('Unsupported sort parameter')
    }
  }
  return { ok: true }
}

/** Validate and clamp Strapi `pagination` object for collection and helper routes. */
export function parsePublicPagination(
  raw: unknown,
  opts: { defaultPageSize?: number; maxPageSize?: number } = {},
): { ok: boolean; pagination?: Record<string, any>; error?: string } {
  const maxPageSize = opts.maxPageSize ?? PUBLIC_MAX_PAGE_SIZE
  const defaultPageSize = opts.defaultPageSize ?? PUBLIC_DEFAULT_PAGE_SIZE
  if (raw === undefined) return { ok: true }
  if (!isObj(raw)) return fail('Pagination must be an object')
  const out: Record<string, any> = {}

  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k) || !['page', 'pageSize', 'start', 'limit', 'withCount'].includes(k)) {
      return fail(`Unsupported pagination parameter "${k}"`)
    }
    if (k === 'withCount') {
      if (isTrue(v)) out.withCount = true
      else if (isFalse(v)) out.withCount = false
      else return fail('Invalid pagination.withCount value')
      continue
    }
    const n = parseStrictInt(v)
    if (n === null) return fail(`Invalid pagination.${k} value`)
    if (k === 'start') {
      if (n < 0) return fail('pagination.start must be >= 0')
      out.start = n
    } else if (k === 'page') {
      if (n < 1) return fail('pagination.page must be >= 1')
      out.page = n
    } else {
      if (n < 1) return fail(`pagination.${k} must be >= 1`)
      out[k] = Math.min(n, maxPageSize)
    }
  }

  if (out.start !== undefined && out.limit === undefined && out.pageSize === undefined) {
    out.limit = defaultPageSize
  }
  return { ok: true, pagination: out }
}

/**
 * Validate and normalize `ctx.query` for a public content-API read route.
 * Unknown top-level keys (including `locale` and `publicationState`) are
 * ignored without error and never forwarded to Strapi or the database.
 */
export function preparePublicQuery(
  rawQuery: unknown,
  policy: PublicQueryPolicy,
  options: { single?: boolean } = {},
): PreparePublicQueryResult {
  if (rawQuery === undefined || rawQuery === null) return { ok: true, query: {} }
  if (!isObj(rawQuery)) return fail('Invalid query parameters')

  const out: Record<string, any> = {}

  if (rawQuery.status !== undefined) {
    if (typeof rawQuery.status !== 'string' || !['published', 'draft'].includes(rawQuery.status)) {
      return fail('Unsupported status parameter')
    }
    out.status = rawQuery.status
  }

  if (rawQuery._q !== undefined) {
    if (typeof rawQuery._q !== 'string' || rawQuery._q.length > PUBLIC_MAX_SEARCH_LENGTH) {
      return fail('Invalid search query parameter')
    }
    out._q = rawQuery._q
  }

  const fields = checkFields(rawQuery.fields, policy.scalarFields, 'fields')
  if (!fields.ok) return fail(fields.error!)
  if (fields.fields) out.fields = fields.fields

  const filters = checkFilters(rawQuery.filters, policy)
  if (!filters.ok) return fail(filters.error!)
  // Keep validated filters on both find and findOne (never discard silently).
  if (rawQuery.filters !== undefined) out.filters = rawQuery.filters

  const sort = checkSort(rawQuery.sort, policy)
  if (!sort.ok) return fail(sort.error!)
  if (rawQuery.sort !== undefined && !options.single) out.sort = rawQuery.sort

  const populate = checkPopulate(rawQuery.populate, policy)
  if (!populate.ok) return fail(populate.error!)
  if (populate.populate) out.populate = populate.populate

  const pagination = parsePublicPagination(rawQuery.pagination, { maxPageSize: policy.maxPageSize })
  if (!pagination.ok) return fail(pagination.error!)
  if (pagination.pagination && !options.single) out.pagination = pagination.pagination

  return { ok: true, query: out }
}

/** Shadow `ctx.query` on a view without triggering Koa's setter (keeps access logs intact). */
export function withPreparedQuery<T extends object>(ctx: T, query: Record<string, any>): T {
  const view = Object.create(ctx)
  Object.defineProperty(view, 'query', { value: query, enumerable: true, configurable: true, writable: true })
  return view
}

// ── Per-content-type policies ──────────────────────────────────────────────

export function achievementPublicQueryPolicy(strapi?: any): PublicQueryPolicy {
  const filterScalars = [
    'id', 'documentId', 'name', 'description', 'achievementType',
    'achievementId', 'createdAt', 'updatedAt', 'publishedAt',
  ] as const
  return {
    // `tags` is JSON (PostgreSQL `$contains` raises 500 on jsonb), so it is readable but not filterable/sortable.
    scalarFields: [...filterScalars, 'tags'],
    filterScalarFields: filterScalars,
    sortScalarFields: filterScalars,
    filterComponents: {
      criteria: ['narrative', 'url'],
      alignment: ['targetName', 'targetUrl', 'targetDescription', 'targetFramework', 'targetCode'],
      skills: ['skillName', 'skillDescription', 'skillUrl', 'skillType', 'level'],
    },
    profileFilterFields: { creator: availablePublicProfileFilterFields(strapi) },
    populate: {
      image: { kind: 'media', fields: PUBLIC_MEDIA_FIELDS },
      criteria: { kind: 'component', fields: ['id', 'narrative', 'url'] },
      alignment: { kind: 'component', fields: ['id', 'targetName', 'targetUrl', 'targetDescription', 'targetFramework', 'targetCode'] },
      skills: { kind: 'component', fields: ['id', 'skillName', 'skillDescription', 'skillUrl', 'skillType', 'level'] },
      creator: { kind: 'public-profile', fields: availablePublicProfileFields(strapi) },
    },
    maxPageSize: PUBLIC_MAX_PAGE_SIZE,
  }
}

export function evidencePublicQueryPolicy(): PublicQueryPolicy {
  return {
    scalarFields: [
      'id', 'documentId', 'name', 'description', 'narrative', 'genre',
      'audience', 'url', 'evidenceId', 'createdAt', 'updatedAt', 'publishedAt',
    ],
    populate: { image: { kind: 'media', fields: PUBLIC_MEDIA_FIELDS } },
    maxPageSize: PUBLIC_MAX_PAGE_SIZE,
  }
}

export function endorsementPublicQueryPolicy(strapi?: any): PublicQueryPolicy {
  const filterScalars = [
    'id', 'documentId', 'endorsementId', 'name', 'description',
    'issuanceDate', 'endorsedObject', 'createdAt', 'updatedAt', 'publishedAt',
  ] as const
  return {
    // `type` and `claim` are JSON columns: readable in `fields`, excluded from `filters`/`sort` to avoid PG jsonb 500.
    scalarFields: [...filterScalars, 'type', 'claim'],
    filterScalarFields: filterScalars,
    sortScalarFields: filterScalars,
    filterComponents: { proof: ['type', 'created', 'verificationMethod', 'proofPurpose', 'cryptosuite'] },
    profileFilterFields: { endorser: availablePublicProfileFilterFields(strapi) },
    populate: {
      proof: { kind: 'component', fields: ['id', 'type', 'created', 'verificationMethod', 'proofPurpose', 'proofValue', 'jws', 'cryptosuite'] },
      endorser: { kind: 'public-profile', fields: availablePublicProfileFields(strapi) },
    },
    maxPageSize: PUBLIC_MAX_PAGE_SIZE,
  }
}
