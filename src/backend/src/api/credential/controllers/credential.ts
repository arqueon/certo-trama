/**
 * credential controller
 */

import { factories } from '@strapi/strapi'
import crypto from 'crypto'
import { matchesRecipient } from '../../../utils/recipient-identity'
import { isCredentialOwner, isPublicCredential, publicVerification } from '../services/holder-access'
import { credentialsRevokedTotal } from '../../../monitoring/metrics'
import { channelAlerts } from '../services/channel-alerts/index'
import { bestEffort, confirmSaved, failureReason, issuanceFailure } from '../../../utils/issuance-outcome'

// Define types to help with type assertions
interface Achievement {
  id: any
  name: string
  description: string
  image?: any
  creator?: {
    id: any
  }
}

interface Profile {
  id: any
  name: string
}

interface Credential {
  id: any
  credentialId: string
  name: string
  description: string
  issuanceDate: Date
  expirationDate?: Date
  revoked: boolean
  revocationReason?: string
  achievement?: Achievement
  issuer?: Profile
  recipient?: Profile
  evidence?: any[]
  proof?: any[]
}

/**
 * The caller must own the issuer profile that signs: issuing, batch issuing
 * and revoking use the issuer's private key or status list, so they are the
 * issuer's decisions. Profiles without an owner stay open, as elsewhere
 * (legacy resources, see multi-tenancy.userOwnsProfile).
 */
async function callerOwnsIssuer(ctx, issuerProfileId): Promise<boolean> {
  if (!ctx.state.user) return false
  if (!issuerProfileId) return false
  return strapi.service('api::profile.multi-tenancy').userOwnsProfile(ctx.state.user.id, issuerProfileId)
}

/** Nothing was created: a rejected request says so (see utils/issuance-outcome). */
const NOT_CREATED = { credentialCreated: false }

function answerIssuanceFailure(ctx, error, attempted: boolean) {
  const { status, message, details } = issuanceFailure(error, attempted)
  return status === 400 ? ctx.badRequest(message, details) : ctx.internalServerError(message, details)
}

/** An issuer sent in a create/update body must be a profile the caller may use. */
async function bodyIssuerAllowed(ctx, data: Record<string, any>): Promise<boolean> {
  if (!('issuer' in data) || data.issuer === null || data.issuer === undefined) return true
  const raw = data.issuer
  const picked = typeof raw === 'object'
    ? (raw.connect ?? raw.set ?? raw.id ?? raw.documentId)
    : raw
  const first = Array.isArray(picked) ? picked[0] : picked
  const id = Number(typeof first === 'object' && first ? first.id : first)
  if (!Number.isInteger(id)) return false
  return callerOwnsIssuer(ctx, id)
}

export default factories.createCoreController('api::credential.credential', ({ strapi }) => ({
  /**
   * Custom method to issue a new Open Badge credential
   */
  async issue(ctx) {
    let attempted = false
    try {
      // Auth is enforced by the route config (users-permissions on mutating
      // routes). No in-controller auth bypass.
      const { data } = ctx.request.body
      if (!data) {
        return ctx.badRequest('Missing required data', NOT_CREATED)
      }

      const { achievementId, recipientId, evidence = [] } = data
      
      if (!achievementId) {
        return ctx.badRequest('Achievement ID is required', NOT_CREATED)
      }

      // Find the achievement and ensure it's published
      const achievements = await strapi.entityService.findMany('api::achievement.achievement', {
        status: 'published',
        filters: {
          id: achievementId,
        },
        populate: { creator: true, image: true },
      });

      if (!achievements || achievements.length === 0) {
        return ctx.notFound('Published achievement not found');
      }
      const achievement = achievements[0];

      if (!achievement) {
        return ctx.notFound('Achievement not found')
      }
      if (!(await callerOwnsIssuer(ctx, (achievement as any).creator?.id))) {
        return ctx.forbidden('Only the owner of the issuer profile can issue this achievement')
      }

      // Add recipient data if provided in the request
      const recipientData = data.recipient || {}
      const recipient = {
        id: recipientId || 0,
        ...recipientData
      }

      // Support expirationDate at top-level or in recipient
      const expirationDate = data.expirationDate || recipient.expirationDate || undefined
      // When the learning was achieved, if that is not simply "now" - e.g.
      // recognising a 2023 workshop today. Same top-level-or-recipient shape.
      const awardedDate = data.awardedDate || recipient.awardedDate || undefined
      // Per-criterion results (OB 3.0 resultDescription + result), same shape.
      const results = {
        resultDescription: data.resultDescription || recipient.resultDescription,
        result: data.result || recipient.result,
      }

      strapi.log.debug('[credential.issue] Processing with data:', { 
        achievementId, 
        recipientId: recipient.id
      })

      // Create the credential
      attempted = true
      const credential = await strapi.service('api::credential.credential').issue(
        achievement,
        recipient,
        evidence,
        expirationDate,
        ctx.state.user?.id,
        awardedDate,
        results,
        { achievement: data.achievement, subject: data.subject }
      )

      return credential
    } catch (error) {
      // strapi.log.error only prints its first argument - see the note in
      // bootstrap/seed-data.ts for why the error is interpolated in-message.
      strapi.log.error(`[credential.issue] Error: ${failureReason(error)}`)
      return answerIssuanceFailure(ctx, error, attempted)
    }
  },

  /**
   * Verify a credential
   * @param {Object} ctx - The context object
   */
  async verify(ctx) {
    try {
      const { id } = ctx.params

      if (!id) {
        return ctx.badRequest('Credential ID is required')
      }

      ctx.set('Cache-Control', 'no-store')
      const record = await strapi.service('api::credential.holder-access').find(id)
      if (!isPublicCredential(record)) return ctx.notFound('Credential is not publicly available')
      const result = await strapi.service('api::credential.verification').verifyCredential(record.credentialId)
      return publicVerification(result)

    } catch (error) {
      console.error('Error verifying credential:', error)
      return ctx.badRequest(error.message || 'Failed to verify credential')
    }
  },

  async checkRecipient(ctx) {
    const started = performance.now()
    ctx.set('Cache-Control', 'no-store')
    const email = ctx.request.body?.email
    if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
      return ctx.badRequest('A valid email is required')
    }
    const record = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    // Same lookup, dummy comparison and response for missing and disabled links.
    // Do not serialize here: a public check must never create a signature.
    const available = isPublicCredential(record)
    const subject = available
      ? record.signedCredential?.credentialSubject ?? (record.proof?.length && record.recipient?.email
        ? { id: `mailto:${record.recipient.email}` } : null)
      : null
    const matches = matchesRecipient(subject, email)
    // Equalize the usual missing/disabled lookup costs, including relation loads.
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 75 - (performance.now() - started))))
    if (!available) return ctx.notFound('Credential is not publicly available')
    return { matches }
  },
  
  /**
   * Revoke a credential
   */
  async revoke(ctx) {
    let statusListUpdated = false
    try {
      const { id } = ctx.params
      const { reason } = ctx.request.body ?? {}

      if (!id) {
        return ctx.badRequest('Credential ID is required')
      }
      // The numeric row id, within what the database can compare it with.
      if (!/^\d+$/.test(id) || Number(id) > 2147483647) {
        return ctx.badRequest('Credential ID is not valid')
      }
      if (reason && typeof reason !== 'string') {
        return ctx.badRequest('reason must be a string')
      }

      const existing: any = await strapi.entityService.findOne('api::credential.credential', id, {
        populate: ['statusList', 'issuer'],
      })
      if (!existing) {
        return ctx.notFound('Credential not found')
      }
      if (!(await callerOwnsIssuer(ctx, existing.issuer?.id))) {
        return ctx.forbidden('Only the owner of the issuer profile can revoke this credential')
      }

      // The issuer's status list first: it is what other verifiers read. If it
      // fails, the credential is still valid everywhere, and nobody who asks
      // this server is told that a revocation is done when it is not.
      // Credentials issued before status lists existed don't have one.
      if (existing.statusList && existing.statusListIndex != null) {
        const lists = strapi.service('api::revocation-list.revocation-list')
        // Earlier versions could give several credentials the same number.
        const others = await lists.othersRevokedWith(existing)
        if (others) {
          strapi.log.error(`[credential.revoke] Credential ${id} was not revoked: ${others} other non-revoked credential(s) share its number ${existing.statusListIndex} in status list ${existing.statusList.id} (docs/numeros-de-revocacion.md)`)
          return ctx.badRequest('Not revoked: other non-revoked credentials share its revocation number and would be revoked too. Nothing was changed.', { sharedStatusListIndex: true })
        }
        await lists.revokeCredentialInStatusList(existing.statusList.id, existing.statusListIndex)
        statusListUpdated = true
      }

      const updatedCredential = await strapi.entityService.update('api::credential.credential', id, {
        data: {
          revoked: true,
          revocationReason: reason || 'No reason provided'
        },
      })
      await confirmSaved(strapi, 'api::credential.credential', { id: existing.id, revoked: true })

      // Revoked everywhere: nothing below may turn this into an error.
      await bestEffort(strapi, `credential.revoked event for credential ${id}`, () =>
        strapi.service('api::webhook-subscription.dispatch').publishEvent('credential.revoked', {
          credentialId: updatedCredential.credentialId,
          reason: reason || 'No reason provided',
        }))
      await bestEffort(strapi, `credential.revoke audit entry for credential ${id} by user ${ctx.state.user?.id}`, () =>
        strapi.service('api::audit-log-entry.audit-log').record({
          action: 'credential.revoke',
          entityType: 'credential',
          entityId: id,
          actorId: ctx.state.user?.id,
          metadata: { reason: reason || 'No reason provided' },
        }))
      credentialsRevokedTotal.inc()

      // Fan out admin channel alerts — best-effort
      channelAlerts.sendCredentialRevoked({
        credentialId: (updatedCredential as any).credentialId ?? String(id),
        recipientEmail: (existing as any)?.recipient?.email ?? '',
        reason: reason || 'No reason provided',
        revokedBy: ctx.state.user?.email,
      }).catch(() => {})

      return { success: true, credential: updatedCredential }
    } catch (error) {
      strapi.log.error(`[credential.revoke] Credential ${ctx.params.id}: ${failureReason(error)}`)
      // Other verifiers already reject it: this is not "nothing happened".
      if (statusListUpdated) {
        return ctx.internalServerError('The credential was revoked in the status list but its record was not updated. Try again to finish.', { statusListUpdated })
      }
      // It may or may not be revoked (the connection can be cut while saving),
      // so the answer claims neither.
      return ctx.internalServerError('The revocation could not be confirmed. It is safe to try again.')
    }
  },

  /**
   * Renew a credential by re-issuing it with a new expiration date.
   * The original credential is left untouched (not auto-revoked).
   * Only the issuer profile owner can renew.
   */
  async renew(ctx) {
    let attempted = false
    try {
      const { id } = ctx.params
      const { newExpirationDate } = ctx.request.body

      if (!id) {
        return ctx.badRequest('Credential ID is required', NOT_CREATED)
      }
      if (!newExpirationDate) {
        return ctx.badRequest('newExpirationDate is required', NOT_CREATED)
      }
      const parsedDate = new Date(newExpirationDate)
      if (isNaN(parsedDate.getTime()) || parsedDate <= new Date()) {
        return ctx.badRequest('newExpirationDate must be a valid future date', NOT_CREATED)
      }

      const existing: any = await strapi.entityService.findOne('api::credential.credential', id, {
        populate: ['achievement', 'issuer', 'recipient'],
      })
      if (!existing) {
        return ctx.notFound('Credential not found')
      }

      // Only the issuer profile owner (or any authenticated user if issuer has no owner — legacy)
      if (ctx.state.user) {
        const multiTenancy = strapi.service('api::profile.multi-tenancy')
        const canAccess = await multiTenancy.userOwnsProfile(ctx.state.user.id, existing.issuer?.id)
        if (!canAccess) {
          return ctx.forbidden('Only the issuer can renew this credential')
        }
        // The new credential is signed by the achievement's creator.
        const withCreator: any = existing.achievement?.id
          ? await strapi.entityService.findOne('api::achievement.achievement', existing.achievement.id, { populate: ['creator'] })
          : null
        if (withCreator?.creator?.id && !(await multiTenancy.userOwnsProfile(ctx.state.user.id, withCreator.creator.id))) {
          return ctx.forbidden('Only the issuer can renew this credential')
        }
      } else {
        return ctx.unauthorized('You must be logged in to renew credentials')
      }

      const credentialService = strapi.service('api::credential.credential')
      attempted = true
      const newCredential = await credentialService.issue(
        existing.achievement,
        existing.recipient,
        [],
        parsedDate.toISOString(),
        ctx.state.user?.id
      )

      const newCredentialId = newCredential?.credential?.credentialId
      await bestEffort(strapi, `credential.renewed event for ${newCredentialId}`, () =>
        strapi.service('api::webhook-subscription.dispatch').publishEvent('credential.renewed', {
          originalCredentialId: existing.credentialId,
          credentialId: newCredentialId,
          expirationDate: parsedDate.toISOString(),
        }))
      await bestEffort(strapi, `credential.renew audit entry for ${newCredentialId} by user ${ctx.state.user?.id}`, () =>
        strapi.service('api::audit-log-entry.audit-log').record({
          action: 'credential.renew',
          entityType: 'credential',
          entityId: String(id),
          actorId: ctx.state.user?.id,
          metadata: { newCredentialId, newExpirationDate },
        }))

      return { success: true, credential: newCredential }
    } catch (error: any) {
      strapi.log.error(`[credential.renew] Error: ${failureReason(error)}`)
      return answerIssuanceFailure(ctx, error, attempted)
    }
  },

  /**
   * Manually trigger the expiration notification scan.
   * Admin-only endpoint — useful for K8s CronJobs or system cron.
   */
  async expirationCheck(ctx) {
    try {
      const scanner = strapi.service('api::credential.expiration-scanner')
      const result = await scanner.runDailyCheck()
      return { success: true, ...result }
    } catch (error: any) {
      strapi.log.error('[credential.expirationCheck] Error:', { error: error.message })
      return ctx.internalServerError('Expiration check failed')
    }
  },

  /**
   * Export a credential as an Open Badge Verifiable Credential
   */
  async exportOpenBadge(ctx) {
    try {
      const { id } = ctx.params
      
      // Use the open-badge service to serialize the credential
      const openBadgeService = strapi.service('api::credential.open-badge')
      const openBadgeVC = await openBadgeService.serializeCredential(id)
      
      return openBadgeVC
    } catch (err) {
      console.error('Error exporting Open Badge:', err)
      return ctx.internalServerError('Error exporting Open Badge')
    }
  },

  /**
   * Import an Open Badge Verifiable Credential
   */
  async importOpenBadge(ctx) {
    try {
      const { credential } = ctx.request.body
      
      if (!credential) {
        return ctx.badRequest('Credential data is required')
      }

      // Use the open-badge service to import the credential
      const openBadgeService = strapi.service('api::credential.open-badge')
      const importedCredential = await openBadgeService.importCredential(credential)

      const auditLog = strapi.service('api::audit-log-entry.audit-log')
      await auditLog.record({
        action: 'credential.import-open-badge',
        entityType: 'credential',
        entityId: importedCredential.id,
        actorId: ctx.state.user?.id,
        metadata: { credentialId: credential.id },
      })
      
      return { 
        success: true, 
        credential: importedCredential
      }
    } catch (err) {
      console.error('Error importing Open Badge:', err)
      return ctx.badRequest('Error importing Open Badge: ' + err.message)
    }
  },

  /**
   * Validate a credential submitted in the request body
   * This is for validating external credentials not in our database
   */
  async validate(ctx) {
    try {
      const { credential } = ctx.request.body

      if (!credential) {
        return ctx.badRequest('Credential data is required')
      }

      // Use the OpenBadge service to validate the credential
      const result = await strapi.service('api::credential.open-badge').validateExternalCredential(credential)

      return result
    } catch (error) {
      console.error('Error validating credential:', error)
      return ctx.badRequest(error.message || 'Failed to validate credential')
    }
  },

  /**
   * Export a credential
   * @param {Object} ctx - The context object
   */
  async export(ctx) {
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!credential) return ctx.notFound('Credential not found')
    const publicIssuerExport = credential.publicLinkActive !== false && credential.publicRecipientName !== false
      && ctx.state.user && credential.issuer?.owner?.id === ctx.state.user.id
    if (!isCredentialOwner(credential, ctx.state.user?.id) && !publicIssuerExport) return ctx.forbidden('Only the holder may download a private credential')
    ctx.set('Cache-Control', 'private, no-store')
    return { data: await strapi.service('api::credential.open-badge').serializeCredential(credential.id), meta: { format: 'OpenBadges3.0' } }
  },

  async holder(ctx) {
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!isCredentialOwner(credential, ctx.state.user?.id)) return ctx.forbidden('Only the holder may access this credential')
    ctx.set('Cache-Control', 'private, no-store')
    return strapi.service('api::credential.verification').verifyCredential(credential.credentialId)
  },

  async privacy(ctx) {
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!isCredentialOwner(credential, ctx.state.user?.id)) return ctx.forbidden('Only the holder may change privacy')
    const data = ctx.request.body?.data
    const keys = ['publicRecipientName', 'publicLinkActive']
    if (!data || !Object.keys(data).length || Object.keys(data).some(k => !keys.includes(k) || typeof data[k] !== 'boolean')) {
      return ctx.badRequest('Expected only boolean privacy settings')
    }
    const updated = await strapi.entityService.update('api::credential.credential', credential.id, { data })
    ctx.set('Cache-Control', 'private, no-store')
    return { data: { publicRecipientName: updated.publicRecipientName !== false, publicLinkActive: updated.publicLinkActive !== false } }
  },

  async findOne(ctx) {
    ctx.set('Cache-Control', 'no-store')
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!isPublicCredential(credential)) return ctx.notFound('Credential is not publicly available')
    const result = await strapi.service('api::credential.verification').verifyCredential(credential.credentialId)
    return { data: publicVerification(result).rawCredential }
  },

  async create(ctx) {
    const data = ctx.request.body?.data || {}
    if (['publicRecipientName', 'publicLinkActive', 'signedCredential'].some(k => k in data)) {
      return ctx.badRequest('Privacy is controlled by the holder; signed documents are created internally')
    }
    if (!(await bodyIssuerAllowed(ctx, data))) return ctx.forbidden('Cannot use that issuer profile')
    return super.create(ctx)
  },

  async delete(ctx) {
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!credential) return ctx.notFound('Credential not found')
    if (!(await callerOwnsIssuer(ctx, credential.issuer?.id))) return ctx.forbidden()
    return super.delete(ctx)
  },

  async update(ctx) {
    const data = ctx.request.body?.data || {}
    if (['publicRecipientName', 'publicLinkActive', 'signedCredential'].some(k => k in data)) {
      return ctx.badRequest('Use the holder privacy endpoint; signed documents are immutable')
    }
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!credential || !(await callerOwnsIssuer(ctx, credential.issuer?.id))) return ctx.forbidden()
    if (!(await bodyIssuerAllowed(ctx, data))) return ctx.forbidden('Cannot use that issuer profile')
    return super.update(ctx)
  },

  /**
   * Import a credential
   * @param {Object} ctx - The context object
   */
  async import(ctx) {
    try {
      // Attaching external credentials to holders' profiles is a service operation.
      if (ctx.state.user?.role?.name !== 'Servicio de emision') {
        return ctx.forbidden('Only the issuing service may import credentials')
      }

      const { certificateData } = ctx.request.body

      if (!certificateData) {
        return ctx.badRequest('Certificate data is required')
      }

      // Use the OpenBadge service to import the credential
      const credential = await strapi.service('api::credential.open-badge').importCredential(certificateData)

      const auditLog = strapi.service('api::audit-log-entry.audit-log')
      await auditLog.record({
        action: 'credential.import',
        entityType: 'credential',
        entityId: credential.id,
        actorId: ctx.state.user?.id,
        metadata: { credentialId: credential.credentialId },
      })

      return {
        data: credential,
        meta: {
          message: 'Credential imported successfully',
        }
      }
    } catch (error) {
      console.error('Error importing credential:', error)
      return ctx.badRequest(error.message || 'Failed to import credential')
    }
  },

  /**
   * Get a certificate for a credential
   * @param {Object} ctx - The context object
   */
  async getCertificate(ctx) {
    ctx.set('Cache-Control', 'no-store')
    const credential = await strapi.service('api::credential.holder-access').find(ctx.params.id)
    if (!isPublicCredential(credential)) return ctx.notFound('Credential is not publicly available')
    ctx.set('Content-Type', 'image/svg+xml')
    return strapi.service('api::credential.certificate').generateCertificate(credential.id)
  },

  async getDirectCertificate(ctx) {
    return (this as any).getCertificate(ctx)
  },

  /**
   * Override the default find method to filter results based on user ownership
   * Multi-tenancy: only return credentials the user can access (owns issuer or recipient profile)
   */
  async find(ctx) {
    if (!ctx.state.user) {
      return ctx.unauthorized('You must be logged in to list credentials');
    }
    
    try {
      const credentials = await strapi.entityService.findMany('api::credential.credential', {
        filters: { $or: [{ recipient: { owner: { id: ctx.state.user.id } } }, { issuer: { owner: { id: ctx.state.user.id } } }] },
        populate: ['achievement', 'issuer', 'recipient'],
      });
      
      return { data: credentials };
    } catch (err) {
      strapi.log.error('[credential.find] Multi-tenancy error:', { error: (err as Error).message });
      return ctx.internalServerError('Error fetching credentials');
    }
  },

  /**
   * Batch issue credentials to multiple recipients
   */
  async batchIssue(ctx) {
    let attempted = false
    try {
      const { data } = ctx.request.body
      if (!data || !Array.isArray(data.recipients) || data.recipients.length === 0) {
        return ctx.badRequest('Missing or invalid recipients array', NOT_CREATED)
      }

      const { achievementId, recipients, evidence = [] } = data

      if (!achievementId) {
        return ctx.badRequest('Achievement ID is required', NOT_CREATED)
      }

      // Find the achievement
      const achievement = await strapi.entityService.findOne('api::achievement.achievement', achievementId, {
        status: 'published',
        populate: { creator: true }
      }) as Achievement

      if (!achievement) {
        return ctx.notFound('Achievement not found')
      }
      if (!achievement.creator) {
        return ctx.badRequest('Achievement creator not found', NOT_CREATED)
      }
      if (!(await callerOwnsIssuer(ctx, achievement.creator.id))) {
        return ctx.forbidden('Only the owner of the issuer profile can issue this achievement')
      }

      attempted = true
      const issuePromises = recipients.map(async (recipientData, index) => {
        try {
          const recipient = { ...recipientData }
          const expirationDate = recipientData.expirationDate || undefined
          // Per recipient, not per batch: a single load can mix people who
          // achieved the same thing on different dates.
          const awardedDate = recipientData.awardedDate || undefined
          // Also per recipient: each person reached their own levels.
          const results = {
            resultDescription: recipientData.resultDescription,
            result: recipientData.result,
          }
          const credential = await strapi.service('api::credential.credential').issue(
            achievement,
            recipient,
            evidence,
            expirationDate,
            ctx.state.user?.id,
            awardedDate,
            results
          )
          return { success: true, recipient: recipientData.email, data: credential }
        } catch (error) {
          strapi.log.error(`[credential.batchIssue] Achievement ${achievementId}, recipient #${index}: ${failureReason(error)}`)
          // Same contract as issue(), per recipient. Without an IssuanceError
          // the service was never reached (e.g. a null recipient).
          const { message, details } = issuanceFailure(error, false)
          return { success: false, recipient: recipientData?.email, error: message, ...details }
        }
      })

      const results = await Promise.all(issuePromises)

      await bestEffort(strapi, `credential.batch-issue audit entry for achievement ${achievementId} by user ${ctx.state.user?.id}`, () =>
        strapi.service('api::audit-log-entry.audit-log').record({
          action: 'credential.batch-issue',
          entityType: 'credential',
          entityId: String(achievementId),
          actorId: ctx.state.user?.id,
          metadata: {
            achievementId,
            recipientCount: recipients.length,
            succeeded: results.filter(r => r.success).length,
            failed: results.filter(r => !r.success).length,
          },
        }))

      return { results }
    } catch (error) {
      strapi.log.error(`[credential.batchIssue] General error: ${failureReason(error)}`)
      return answerIssuanceFailure(ctx, error, attempted)
    }
  }
}))
