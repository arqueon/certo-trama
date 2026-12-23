import { normalizeAchievementMetadata, normalizeCriteria } from '../../../utils/ob3-metadata'
/**
 * achievement controller
 */

import { factories } from '@strapi/strapi'
import { isPublicCredential, publicVerification } from '../../credential/services/holder-access'
import { creatorQueryIsPublic, narrowCreatorPopulate, publicAchievement } from '../../../utils/public-profile'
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

function attachPublicCreator(sanitized: any, raw: any) {
  if (!sanitized || !raw || !('creator' in raw)) return sanitized
  return publicAchievement({ ...sanitized, creator: raw.creator })
}

export default factories.createCoreController('api::achievement.achievement', ({ strapi }) => ({
  // Both reads are public (`auth: false`) and accept ?populate=. Strapi 5's
  // output sanitizer removes every relation when `ctx.state.auth` is empty
  // (even when a service JWT is sent), so `creator` is re-attached from the
  // same batched query result through `publicAchievement` (whitelist only).
  async find(ctx) {
    if (!creatorQueryIsPublic(ctx.query)) return ctx.badRequest('Unsupported filter on the creator')
    await this.validateQuery(ctx)
    const sanitizedQuery = narrowCreatorPopulate(await this.sanitizeQuery(ctx))
    const { results, pagination } = await strapi.service('api::achievement.achievement').find(sanitizedQuery)
    const sanitizedResults = await this.sanitizeOutput(results, ctx)
    const data = Array.isArray(sanitizedResults)
      ? sanitizedResults.map((row, index) => attachPublicCreator(row, results[index]))
      : sanitizedResults
    return this.transformResponse(data, { pagination })
  },

  async findOne(ctx) {
    if (!creatorQueryIsPublic(ctx.query)) return ctx.badRequest('Unsupported filter on the creator')
    const { id } = ctx.params
    await this.validateQuery(ctx)
    const sanitizedQuery = narrowCreatorPopulate(await this.sanitizeQuery(ctx))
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
  
  // Custom method to find achievement with credentials
  async findWithCredentials(ctx) {
    try {
      const { id } = ctx.params
      
      const achievement = await strapi.entityService.findOne('api::achievement.achievement', id, {
        status: 'published',
        populate: ['credentials', 'credentials.recipient', 'image', 'creator', 'criteria']
      }) as Achievement
      
      if (!achievement) {
        return ctx.notFound('Achievement not found')
      }
      
      achievement.creator = publicAchievement(achievement).creator
      achievement.credentials = (achievement.credentials || []).filter(isPublicCredential)
        .map(rawCredential => publicVerification({ rawCredential }).rawCredential)
      ctx.set('Cache-Control', 'no-store')
      return { data: achievement }
    } catch (err) {
      ctx.badRequest('Error fetching achievement', { error: err })
    }
  },
  
  // Custom method to find achievements by creator id
  async findByCreator(ctx) {
    try {
      const { creatorId } = ctx.params
      if (!creatorId) {
        return ctx.badRequest('Missing creatorId parameter')
      }
      const achievements = await strapi.entityService.findMany('api::achievement.achievement', {
        status: 'published',
        filters: { creator: { id: creatorId } },
        populate: ['criteria', 'image', 'alignment', 'skills', 'creator'],
      })
      return { data: achievements.map(publicAchievement) }
    } catch (err) {
      ctx.badRequest('Error fetching achievements by creator', { error: err })
    }
  }
}))
