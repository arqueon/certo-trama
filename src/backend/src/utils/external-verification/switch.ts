/**
 * Instance switch for verifying other issuers' credentials on the server.
 *
 * EXTERNAL_VERIFICATION_ENABLED, off unless set to true/1/yes/on. Read on every
 * call, so a restart with the new value is all it takes. Anything else, a typo
 * included, leaves it off. Credentials of this instance's own DID never depend
 * on it.
 */
export const EXTERNAL_VERIFICATION_DISABLED = 'external_verification_disabled'
export const EXTERNAL_VERIFICATION_DISABLED_MESSAGE = 'Verification of external credentials is disabled on this instance'

export function externalVerificationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['true', '1', 'yes', 'on'].includes(String(env.EXTERNAL_VERIFICATION_ENABLED ?? '').trim().toLowerCase())
}
