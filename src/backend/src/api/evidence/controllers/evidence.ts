/** Public evidence must not reveal a credential whose holder restricted it. */
import { factories } from '@strapi/strapi'
import {
  PUBLIC_LINK_ACTIVE_FILTER,
  PUBLIC_RECIPIENT_NAME_FILTER,
  evidencePublicQueryPolicy,
  preparePublicQuery,
  withPreparedQuery,
} from '../../../utils/public-query'

function visibilityFilter(ctx: any) {
  const visible: any[] = [
    { credential: { $null: true } },
    { credential: { $and: [PUBLIC_LINK_ACTIVE_FILTER, PUBLIC_RECIPIENT_NAME_FILTER] } },
  ]
  if (ctx.state.user) visible.push(
    { credential: { recipient: { owner: { id: ctx.state.user.id } } } },
    { credential: { issuer: { owner: { id: ctx.state.user.id } } } },
  )
  return { $or: visible }
}

export default factories.createCoreController('api::evidence.evidence', ({ strapi }) => ({
  async find(ctx) {
    const prepared = preparePublicQuery(ctx.query, evidencePublicQueryPolicy())
    if (!prepared.ok) return ctx.badRequest(prepared.error)
    const queryCtx = withPreparedQuery(ctx, prepared.query!)
    await this.validateQuery(queryCtx)
    const query = await this.sanitizeQuery(queryCtx)
    const { results, pagination } = await strapi.service('api::evidence.evidence').find({
      ...query, filters: { $and: [query.filters || {}, visibilityFilter(ctx)] },
    })
    ctx.set('Cache-Control', 'no-store')
    return this.transformResponse(await this.sanitizeOutput(results, ctx), { pagination })
  },

  async findOne(ctx) {
    const prepared = preparePublicQuery(ctx.query, evidencePublicQueryPolicy(), { single: true })
    if (!prepared.ok) return ctx.badRequest(prepared.error)
    const queryCtx = withPreparedQuery(ctx, prepared.query!)
    await this.validateQuery(queryCtx)
    const query = await this.sanitizeQuery(queryCtx)
    const { results } = await strapi.service('api::evidence.evidence').find({
      ...query,
      filters: {
        $and: [
          { documentId: ctx.params.id },
          ...(query.filters ? [query.filters] : []),
          visibilityFilter(ctx),
        ],
      },
      pagination: { pageSize: 1 },
    })
    ctx.set('Cache-Control', 'no-store')
    if (!results.length) return ctx.notFound('Evidence is not publicly available')
    return this.transformResponse(await this.sanitizeOutput(results[0], ctx))
  },
}))
