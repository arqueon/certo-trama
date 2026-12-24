/**
 * endorsement controller
 */

import { factories } from '@strapi/strapi'
import { publicProfileRef } from '../../../utils/public-profile'
import { endorsementPublicQueryPolicy, preparePublicQuery } from '../../../utils/public-query'

// Define interface for endorsement
interface Endorsement {
  id: any
  endorsementId: string
  name: string
  issuanceDate: Date
  endorsedObject: string
  endorser?: {
    id: any
    name: string
  }
  proof?: any[]
}

function attachPublicEndorser(sanitized: any, raw: any) {
  if (!sanitized || !raw || !('endorser' in raw)) return sanitized
  const { endorser } = raw
  return {
    ...sanitized,
    endorser: endorser && typeof endorser === 'object' ? publicProfileRef(endorser) : endorser,
  }
}

export default factories.createCoreController('api::endorsement.endorsement', ({ strapi }) => ({
  // `preparePublicQuery` validates every field/filter/sort/populate/pagination
  // against the endorsement allowlist. Skipping core `validateQuery` here lets
  // authenticated holders (who lack `api::profile.profile.find` in holder mode)
  // still receive the public `endorser` projection consistently with `achievement`.
  async find(ctx) {
    const prepared = preparePublicQuery(ctx.query, endorsementPublicQueryPolicy(strapi))
    if (!prepared.ok) return ctx.badRequest(prepared.error)
    const { results, pagination } = await strapi.service('api::endorsement.endorsement').find(prepared.query)
    const sanitizedResults = await this.sanitizeOutput(results, ctx)
    const data = Array.isArray(sanitizedResults)
      ? sanitizedResults.map((row, index) => attachPublicEndorser(row, results[index]))
      : sanitizedResults
    return this.transformResponse(data, { pagination })
  },

  async findOne(ctx) {
    const prepared = preparePublicQuery(ctx.query, endorsementPublicQueryPolicy(strapi), { single: true })
    if (!prepared.ok) return ctx.badRequest(prepared.error)
    const { id } = ctx.params
    const entity = await strapi.service('api::endorsement.endorsement').findOne(id, prepared.query)
    if (!entity) return ctx.notFound('Endorsement not found')
    const sanitizedEntity = await this.sanitizeOutput(entity, ctx)
    return this.transformResponse(attachPublicEndorser(sanitizedEntity, entity))
  },

  // Custom controller methods for endorsement
  async verifyEndorsement(ctx) {
    try {
      const { id } = ctx.params
      
      const endorsement = await strapi.entityService.findOne('api::endorsement.endorsement', id, {
        status: 'published',
        populate: ['endorser', 'proof']
      }) as Endorsement
      
      if (!endorsement) {
        return ctx.notFound('Endorsement not found')
      }
      
      // In a real implementation, we would verify the cryptographic proof here
      // This is a simplified verification that just checks basic validity
      
      return { 
        verified: true,
        endorsement: {
          id: endorsement.id,
          endorsementId: endorsement.endorsementId,
          name: endorsement.name,
          issuanceDate: endorsement.issuanceDate,
          endorser: endorsement.endorser ? {
            id: endorsement.endorser.id,
            name: endorsement.endorser.name
          } : null,
          endorsedObject: endorsement.endorsedObject
        }
      }
    } catch (err) {
      console.error('Error verifying endorsement:', err)
      return ctx.internalServerError('Error verifying endorsement')
    }
  }
})) 