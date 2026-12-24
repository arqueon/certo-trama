/**
 * What a failed issuance left behind.
 *
 * A caller that reads "it failed" as "nothing was issued" retries, and the
 * person ends up with two live credentials. So every failure says whether the
 * credential was created, and says nothing when that cannot be proven:
 *
 *   credentialCreated false      nothing was created: 4xx, safe to retry
 *   credentialCreated true       it exists, unfinished: 500, do not retry
 *   credentialCreated undefined  unknown: 500 without the field, do not retry
 */
import { errors } from '@strapi/utils'
import { SigningNotAllowed } from './issuer-did'

const { ValidationError } = errors

const CREATED = 'The credential was created but its issuance did not finish. Check it before trying again.'
const UNKNOWN = 'The issuance failed and the credential may have been created. Check it before trying again.'

export class IssuanceError extends Error {
  /** Not a property, so that printing the error does not print them. */
  #personal: unknown[]

  constructor(readonly credentialCreated: boolean | undefined, readonly cause: any, readonly credentialId?: string, personal: unknown[] = []) {
    super(credentialCreated === false
      // Only a rejected request explains itself. Anything else (SQL, signing
      // keys, network) is internal and stays in the server log.
      ? (cause instanceof ValidationError || cause instanceof SigningNotAllowed ? cause.message : 'Failed to issue credential')
      : credentialCreated ? CREATED : UNKNOWN)
    this.name = 'IssuanceError'
    this.#personal = personal
  }

  /** Who it was for: values to keep out of the log. */
  static personalOf(error: any): unknown[] {
    return error instanceof IssuanceError ? error.#personal : []
  }
}

/**
 * Runs input checks that throw plain errors and marks them as a rejected
 * request, whose message the caller sees. Synchronous on purpose: whatever
 * needs the database or the network goes outside, or its outage would be
 * reported as the caller's mistake. A check that has to query something
 * throws a ValidationError or SigningNotAllowed itself, only when it refuses.
 */
export function rejectInvalid<T>(check: () => T): T {
  try {
    return check()
  } catch (error: any) {
    throw error?.name === 'Error' ? new ValidationError(error.message) : error
  }
}

/**
 * The HTTP answer for a failed issuance. `attempted` is whether the issuing
 * service had been called: before that nothing can have been created, and
 * after it only an IssuanceError knows.
 */
export function issuanceFailure(error: any, attempted: boolean) {
  const outcome = error instanceof IssuanceError ? error : new IssuanceError(attempted ? undefined : false, error)
  const { credentialCreated, message } = outcome
  return {
    status: credentialCreated === false ? 400 : 500,
    message,
    details: credentialCreated === undefined ? {} : { credentialCreated },
  }
}

/**
 * The internal reason, for the server log only, and without personal data:
 * drivers quote the values they reject (SQLite puts them in the statement, a
 * mail server names the mailbox). Never log the error object itself, whose
 * extra fields repeat them. `personal` are values the caller knows are personal.
 */
export function failureReason(error: any, personal: unknown[] = []): string {
  const cause = error?.cause ?? error
  let reason = String(cause?.message ?? cause)
    // `<statement with values> - <reason>`: keep the operation and its table.
    .replace(/\b(insert into|update|delete from|select)\s+(?:distinct\s+)?(["`][^\s(,]*)[\s\S]* - /i, '$1 $2 - ')
    .replace(/but the final value was:[\s\S]*/, 'but another type was sent')
    .replace(/: "[\s\S]*"$/, ': [value]')
  for (const value of [...personal, ...IssuanceError.personalOf(error)]) {
    if (typeof value === 'string' && value.trim().length > 2) reason = reason.split(value.trim()).join('[personal data]')
  }
  reason = reason.replace(/[^\s<>"'`,;:()[\]]+(?:@|%40)[^\s<>"'`,;:()[\]]*/gi, '[email]')
  const code = cause?.responseCode ?? cause?.code
  const credential = error instanceof IssuanceError && error.credentialId ? ` (credential ${error.credentialId})` : ''
  const frames = String(cause?.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 5)
  return [`${reason}${code ? ` [${code}]` : ''}${credential}`, ...frames].join('\n')
}

/**
 * Reads a row back before claiming that it was saved. Strapi's entityService
 * does not fail when the connection is cut during COMMIT (knex settles
 * `commit()` anyway), so its answer alone does not prove it.
 */
export async function confirmSaved(strapi: any, uid: string, where: Record<string, unknown>): Promise<void> {
  if (!(await strapi.db.query(uid).findOne({ where, select: ['id'] }))) {
    throw new Error(`${uid} was not saved: its transaction did not commit`)
  }
}

/**
 * Runs a step that comes after the work is already done (audit log, webhooks,
 * events): its failure is logged and must not turn a success into an error.
 */
export async function bestEffort(strapi: any, step: string, run: () => unknown): Promise<void> {
  try {
    await run()
  } catch (error) {
    strapi.log.error(`[after-commit] ${step} failed: ${failureReason(error)}`)
  }
}
