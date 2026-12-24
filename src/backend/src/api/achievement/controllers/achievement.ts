import { normalizeAchievementMetadata, normalizeCriteria } from '../../../utils/ob3-metadata'
/**
 * achievement controller
 */

import { factories } from '@strapi/strapi'
import { isPublicCredential, publicVerification } from '../../credential/services/holder-access'
import { narrowCreatorPopulate, publicAchievement } from '../../../utils/public-profile'
import {
  PUBLIC_LINK_ACTIVE_FILTER,
  PUBLIC_MAX_PAGE_SIZE,
  PUBLIC_MEDIA_FIELDS,
  achievementPublicQueryPolicy,
  availablePublicProfileFields,
  parsePublicPagination,
  preparePublicQuery,
  withPreparedQuery,
} from '../../../utils/public-query'
import { achievementsCreatedTotal } from '../../../monitoring/metrics'

interface Achievement {
  id: any
  name: string
  description: string
  credentials?: any[]
  image?: any
  creator?: any
  tags?: any
}

function extractMetadata(data: Record<string, any>) {
  const metadata = normalizeAchievementMetadata(data.achievement)
  delete data.achievement
  delete data.metadata0023
  if (data.criteria !== undefined) {
    const criteria = normalizeCriteria(data.criteria, 'criteria')
    data.criteria = { ...(criteria.narrative ? { narrative: criteria.narrative } : {}), ...(criteria.id ? { url: criteria.id } : {}) }
  }
  return metadata
}

/**
 * Strapi 5's content-API relation validator (throw-restricted-relations,
 * @strapi/utils) rejects ANY relation key (e.g. "creator") sent in a
 * create/update body for a request authenticated via the users-permissions
 * JWT strategy - it needs ctx.state.auth.strategy.verify, which that
 * strategy never populates (auth queda como {} para peticiones JWT de
 * content-API, confirmado empiricamente contra Strapi 5.15). No es un bug
 * nuestro: afecta a cualquier relacion manyToOne/oneToOne enviada asi,
 * pase lo que pase con los permisos del rol. Se evita quitando la relacion
 * del payload antes de super.create()/super.update() y aplicandola despues
 * con una llamada interna al document service, que no pasa por ese
 * validador (mismo patron ya usado en clr.ts/credential.ts de este fork).
 */
function extraerCreator(data: Record<string, any>): number | string | undefined {
  const { creator } = data
  delete data.creator
  if (creator === undefined || creator === null) return undefined
  if (typeof creator === 'object' && 'connect' in creator) {
    const conectados = creator.connect
    return Array.isArray(conectados) ? (conectados[0]?.id ?? conectados[0]) : undefined
  }
  if (typeof creator === 'object' && 'set' in creator) {
    return Array.isArray(creator.set) ? creator.set[0] : creator.set
  }
  return creator
}

async function aplicarCreator(strapi: any, documentId: string, creatorId: number | string | undefined) {
  if (creatorId === undefined) return
  await strapi.documents('api::achievement.achievement').update({
    documentId,
    data: { creator: creatorId },
  })
}

/**
 * An achievement is what every credential pointing at it asserts, so only
 * the owner of its issuer profile (creator) may create it under that
 * issuer, change it or delete it. Unowned profiles stay open, as elsewhere.
 */
async function callerOwnsCreator(strapi: any, ctx: any, creatorId: number | string | undefined): Promise<boolean> {
  if (creatorId === undefined || creatorId === null) return true
  if (!ctx.state.user) return false
  return strapi.service('api::profile.multi-tenancy').userOwnsProfile(ctx.state.user.id, Number(creatorId))
}

async function callerOwnsAchievement(strapi: any, ctx: any): Promise<boolean | null> {
  const existing: any = await strapi.documents('api::achievement.achievement').findOne({
    documentId: ctx.params.id,
    populate: ['creator'],
  })
  if (!existing) return null
  return callerOwnsCreator(strapi, ctx, existing.creator?.id)
}

const MAX_INT32 = 2_147_483_647

function parsePositiveInt32(value: unknown): number | null {
  const raw = String(value ?? '')
  if (!/^[1-9]\d{0,9}$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n <= MAX_INT32 ? n : null
}

function attachPublicCreator(sanitized: any, raw: any) {
  if (!sanitized || !raw || !('creator' in raw)) return sanitized
  return publicAchievement({ ...sanitized, creator: raw.creator })
}

export default factories.createCoreController('api::achievement.achievement', ({ strapi }) => ({
  // Both reads are public (`auth: false`) and accept ?populate=. Queries are
  // validated and normalized against an explicit allowlist + pagination cap
  // before hitting Strapi's query engine (preventing media `image.related`
  // amplification, private-field filter/sort oracles, and unbounded pages).
  // Strapi 5's output sanitizer removes every relation when `ctx.state.auth`
  // is empty (even when a service JWT is sent), so `creator` is re-attached
  // from the same batched query result through `publicAchievement`.
  async find(ctx) {
    const prepared = preparePublicQuery(ctx.query, achievementPublicQueryPolicy(strapi))
    if (!prepared.ok) return ctx.badRequest(prepared.error)
    const queryCtx = withPreparedQuery(ctx, prepared.query!)
    await this.validateQuery(queryCtx)
    const sanitizedQuery = narrowCreatorPopulate(await this.sanitizeQuery(queryCtx))
    const { results, pagination } = await strapi.service('api::achievement.achievement').find(sanitizedQuery)
    const sanitizedResults = await this.sanitizeOutput(results, ctx)
    const data = Array.isArray(sanitizedResults)
      ? sanitizedResults.map((row, index) => attachPublicCreator(row, results[index]))
      : sanitizedResults
    return this.transformResponse(data, { pagination })
  },

  async findOne(ctx) {
    const prepared = preparePublicQuery(ctx.query, achievementPublicQueryPolicy(strapi), { single: true })
    if (!prepared.ok) return ctx.badRequest(prepared.error)
    const queryCtx = withPreparedQuery(ctx, prepared.query!)
    const { id } = ctx.params
    await this.validateQuery(queryCtx)
    const sanitizedQuery = narrowCreatorPopulate(await this.sanitizeQuery(queryCtx))
    const entity = await strapi.service('api::achievement.achievement').findOne(id, sanitizedQuery)
    const sanitizedEntity = await this.sanitizeOutput(entity, ctx)
    return this.transformResponse(attachPublicCreator(sanitizedEntity, entity))
  },

  async update(ctx) {
    const owns = await callerOwnsAchievement(strapi, ctx)
    if (owns === null) return ctx.notFound('Achievement not found')
    if (!owns) return ctx.forbidden('Only the owner of the issuer profile can change this achievement')

    const data = ctx.request.body?.data || {}
    let metadata
    try { metadata = extractMetadata(data) } catch (error) { return ctx.badRequest(error.message) }
    const creatorId = extraerCreator(data)
    if (!(await callerOwnsCreator(strapi, ctx, creatorId))) {
      return ctx.forbidden('Cannot move an achievement to an issuer profile you do not own')
    }
    const response = await super.update(ctx)
    await aplicarCreator(strapi, ctx.params.id, creatorId)
    if (metadata !== undefined) await strapi.documents('api::achievement.achievement').update({ documentId: ctx.params.id, data: { metadata0023: metadata } })
    return response
  },

  async delete(ctx) {
    const owns = await callerOwnsAchievement(strapi, ctx)
    if (owns === null) return ctx.notFound('Achievement not found')
    if (!owns) return ctx.forbidden('Only the owner of the issuer profile can delete this achievement')
    return super.delete(ctx)
  },

  // Custom controller method to handle creation with empty tags
  async create(ctx) {
    try {
      // Get the data from the request body
      const { data } = ctx.request.body;
      ctx.query = { ...ctx.query, populate: { criteria: true } };
      
      // Handle empty tags
      if (data.tags === '' || data.tags === undefined || data.tags === null) {
        data.tags = [];
      }

      let metadata
      try { metadata = extractMetadata(data) } catch (error) { return ctx.badRequest(error.message) }
      const creatorId = extraerCreator(data)
      if (!(await callerOwnsCreator(strapi, ctx, creatorId))) {
        return ctx.forbidden('Cannot create an achievement under an issuer profile you do not own')
      }

      // Use the core controller's create which enforces Strapi RBAC
      const response = await super.create(ctx);
      const entity = response.data ?? response;

      await aplicarCreator(strapi, entity.documentId, creatorId)
      if (metadata !== undefined) await strapi.documents('api::achievement.achievement').update({ documentId: entity.documentId, data: { metadata0023: metadata } })
      if (creatorId !== undefined) {
        entity.creator = creatorId
      }

      const auditLog = strapi.service('api::audit-log-entry.audit-log')
      await auditLog.record({
        action: 'achievement.create',
        entityType: 'achievement',
        entityId: entity.id,
        actorId: ctx.state.user?.id,
        metadata: { name: entity.name },
      })
      achievementsCreatedTotal.inc()

      await strapi.service('api::webhook-subscription.dispatch').dispatch('achievement.created', {
        achievementId: entity.id,
        name: entity.name,
        actorId: ctx.state.user?.id,
      })

      // Return the created entity
      return response;
    } catch (error) {
      console.error('Error creating achievement:', error);
      return ctx.badRequest('Failed to create achievement', { error: error.message });
    }
  },
  
  // Custom method to find achievement with paginated public credentials
  async findWithCredentials(ctx) {
    try {
      const id = parsePositiveInt32(ctx.params.id)
      if (id === null) {
        return ctx.badRequest('Invalid achievement id parameter')
      }
      const pag = parsePublicPagination(ctx.query?.pagination, {
        defaultPageSize: PUBLIC_MAX_PAGE_SIZE,
        maxPageSize: PUBLIC_MAX_PAGE_SIZE,
      })
      if (!pag.ok) return ctx.badRequest(pag.error)

      const profileFields = availablePublicProfileFields(strapi)
      const scalarFields = [...achievementPublicQueryPolicy(strapi).scalarFields]

      const achievement = await (strapi.entityService as any).findOne('api::achievement.achievement', id, {
        status: 'published',
        fields: scalarFields,
        populate: {
          image: { fields: [...PUBLIC_MEDIA_FIELDS] },
          creator: { fields: profileFields, populate: { image: { fields: ['url'] } } },
          criteria: true,
        },
      }) as Achievement

      if (!achievement) {
        return ctx.notFound('Achievement not found')
      }

      const credFilters = {
        $and: [
          { achievement: { id: achievement.id } },
          PUBLIC_LINK_ACTIVE_FILTER,
        ],
      }
      const pageSize = pag.pagination?.pageSize ?? pag.pagination?.limit ?? PUBLIC_MAX_PAGE_SIZE
      const page = pag.pagination?.page ?? 1
      const start = pag.pagination?.start ?? (page - 1) * pageSize
      const total = await strapi.documents('api::credential.credential').count({
        filters: credFilters as any,
      })
      const rawCredentials = await (strapi.entityService as any).findMany('api::credential.credential', {
        status: 'published',
        filters: credFilters,
        sort: ['id:asc'],
        populate: { recipient: { fields: ['id', 'name'] } },
        start,
        limit: pageSize,
      })
      const pagination = pag.pagination?.start !== undefined || pag.pagination?.limit !== undefined
        ? { start, limit: pageSize, total }
        : { page, pageSize, pageCount: Math.ceil(total / pageSize), total }

      achievement.creator = publicAchievement(achievement).creator
      achievement.credentials = (rawCredentials || []).filter(isPublicCredential)
        .map((rawCredential: any) => publicVerification({ rawCredential }).rawCredential)
      ctx.set('Cache-Control', 'no-store')
      return { data: achievement, meta: { pagination } }
    } catch (err) {
      strapi.log.error(`[achievement.findWithCredentials] Error: ${(err as Error)?.message || err}`)
      return ctx.internalServerError('Error fetching achievement credentials')
    }
  },

  // Custom method to find achievements by creator id with deterministic order & pagination
  async findByCreator(ctx) {
    try {
      const creatorId = parsePositiveInt32(ctx.params.creatorId)
      if (creatorId === null) {
        return ctx.badRequest('Invalid creatorId parameter')
      }
      const pag = parsePublicPagination(ctx.query?.pagination, {
        defaultPageSize: PUBLIC_MAX_PAGE_SIZE,
        maxPageSize: PUBLIC_MAX_PAGE_SIZE,
      })
      if (!pag.ok) return ctx.badRequest(pag.error)

      const profileFields = availablePublicProfileFields(strapi)
      const scalarFields = [...achievementPublicQueryPolicy(strapi).scalarFields]
      const paginationParams = pag.pagination
        ? pag.pagination
        : { page: 1, pageSize: PUBLIC_MAX_PAGE_SIZE }

      const { results: achievements, pagination } = await strapi.service('api::achievement.achievement').find({
        status: 'published',
        fields: scalarFields,
        filters: { creator: { id: creatorId } },
        sort: ['id:asc'],
        populate: {
          criteria: true,
          image: { fields: [...PUBLIC_MEDIA_FIELDS] },
          alignment: true,
          skills: true,
          creator: { fields: profileFields, populate: { image: { fields: ['url'] } } },
        },
        pagination: paginationParams,
      })
      return { data: (achievements || []).map(publicAchievement), meta: { pagination } }
    } catch (err) {
      strapi.log.error(`[achievement.findByCreator] Error: ${(err as Error)?.message || err}`)
      return ctx.internalServerError('Error fetching achievements by creator')
    }
  }
}))
