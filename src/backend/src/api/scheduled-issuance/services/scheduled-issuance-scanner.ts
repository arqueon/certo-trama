import { bestEffort, failureReason, issuanceFailure } from '../../../utils/issuance-outcome';

const UID = 'api::scheduled-issuance.scheduled-issuance' as any;

/** What an item says while it is being issued, and for good if the process stops halfway. */
export const STARTED = 'The issuance started but its result was not saved. Check whether the credential exists before scheduling it again.';

/**
 * Moves an item out of `pending` in a single statement, so that of several
 * scans, or a scan and a cancellation, only one gets it.
 */
export async function takePending(id: number | string, data: Record<string, unknown>): Promise<boolean> {
  const { count } = await strapi.db.query(UID).updateMany({
    where: { id, status: 'pending' },
    data: { ...data, updatedAt: new Date() },
  });
  return count === 1;
}

/**
 * Scheduled Issuance Scanner
 *
 * Processes pending scheduled issuances whose scheduledDate has arrived.
 * Called daily from bootstrap (setInterval) and on-demand via the
 * POST /api/scheduled-issuances/run-check endpoint.
 */

export default () => ({
  /**
   * Find all pending issuances whose scheduledDate is now or in the past.
   */
  async findDue(): Promise<any[]> {
    return strapi.entityService.findMany('api::scheduled-issuance.scheduled-issuance' as any, {
      filters: {
        status: 'pending',
        scheduledDate: { $lte: new Date().toISOString() },
      } as any,
    });
  },

  /**
   * Process a single scheduled issuance: issue the credential and update status.
   * Returns null when another scan, or a cancellation, got to it first.
   */
  async processOne(item: any): Promise<boolean | null> {
    // Before anything else. If the process stops or the result cannot be
    // saved, the item is no longer pending and no scan issues it again.
    try {
      const taken = await takePending(item.id, {
        status: 'failed',
        failureReason: STARTED,
      });
      if (!taken) return null;
    } catch (err: any) {
      // Not ours to touch: it is still pending, or another scan has it.
      strapi.log.error(`[scheduled-issuance] Could not take item #${item.id}: ${failureReason(err)}`);
      return false;
    }

    let attempted = false;
    const update = (data: Record<string, unknown>) =>
      strapi.entityService.update(UID, item.id, { data: data as any });
    try {
      const achievement = await strapi.entityService.findOne('api::achievement.achievement', item.achievementId, {
        populate: ['creator'],
      });

      if (!achievement) {
        await update({ status: 'failed', failureReason: `Achievement ${item.achievementId} not found` });
        return false;
      }

      const creatorId = (achievement as any).creator?.id;
      if (item.scheduledById && creatorId
        && !(await strapi.service('api::profile.multi-tenancy').userOwnsProfile(item.scheduledById, creatorId))) {
        await update({ status: 'failed', failureReason: 'The scheduling user may no longer use the issuer profile' });
        return false;
      }

      const credentialService = strapi.service('api::credential.credential');
      const recipient = await (credentialService as any).findOrCreateRecipientProfile({
        email: item.recipientEmail,
        name: item.recipientName || item.recipientEmail.split('@')[0],
      });

      attempted = true;
      const { credential } = await credentialService.issue(
        achievement,
        recipient,
        [],
        item.expirationDate ? new Date(item.expirationDate).toISOString() : undefined,
        item.scheduledById ?? undefined,
      );

      // The credential is complete: nothing below makes this a failed issuance.
      await bestEffort(strapi, `saving scheduled item #${item.id} as issued (${credential.credentialId})`, () =>
        update({ status: 'issued', issuedCredentialId: credential.credentialId, failureReason: null }));

      await bestEffort(strapi, `scheduled_issuance.issued audit entry for item #${item.id}`, () =>
        strapi.service('api::audit-log-entry.audit-log').record({
          action: 'scheduled_issuance.issued',
          entityType: 'scheduled-issuance',
          entityId: String(item.id),
          metadata: { credentialId: credential.credentialId },
        }));

      strapi.log.info(`[scheduled-issuance] Issued credential ${credential.credentialId} (scheduled item #${item.id})`);
      return true;
    } catch (err: any) {
      strapi.log.error(`[scheduled-issuance] Failed to process item #${item.id}: ${failureReason(err)}`);
      await bestEffort(strapi, `saving scheduled item #${item.id} as failed`, () =>
        update({ status: 'failed', failureReason: issuanceFailure(err, attempted).message }));
      return false;
    }
  },

  /**
   * Run the full daily check — finds all due issuances and processes them.
   */
  async runDailyCheck(): Promise<{ processed: number; issued: number; failed: number }> {
    const due = await this.findDue();
    let issued = 0;
    let failed = 0;

    for (const item of due) {
      const success = await this.processOne(item);
      if (success) issued++;
      else if (success === false) failed++;
    }

    strapi.log.info(`[scheduled-issuance] Daily check: ${due.length} due, ${issued} issued, ${failed} failed`);
    return { processed: issued + failed, issued, failed };
  },
});
