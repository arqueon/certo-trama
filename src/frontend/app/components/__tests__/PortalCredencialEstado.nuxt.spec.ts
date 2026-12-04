// @vitest-environment nuxt
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import PortalCredencial from '@/components/portal/PortalCredencial.vue'

const credential = { id: 'urn:uuid:1', name: 'Badge', issuer: { id: 'did:key:z6Mk', name: 'Other issuer' }, validFrom: '2026-01-01T00:00:00Z', credentialSubject: { achievement: { name: 'Badge' } } }
function props(checks: any[]) {
  return {
    credentialId: '1',
    credential,
    holder: null,
    imageUrl: null,
    qr: '',
    shareableUrl: '',
    dates: { issued: '', awarded: null, expires: '' },
    result: { verified: false, checks, rawCredential: { revoked: false } },
  }
}
async function estado(checks: any[]) {
  return (await mountSuspended(PortalCredencial, { props: props(checks) }))
    .find('[data-testid="estado-credencial"]')
    .text()
}

describe('portalCredencial: status label from the verification checks', () => {
  it('shows «revoked» only for a confirmed revocation', async () => {
    expect(await estado([{ check: 'not_revoked', result: 'error', reason: 'revoked' }])).toBe('Revoked')
    // Local verification has no reason field and keeps its meaning.
    expect(await estado([{ check: 'not_revoked', result: 'error' }])).toBe('Revoked')
  })

  it('an unreachable status list or a suspension is not called a revocation', async () => {
    expect(await estado([{ check: 'not_revoked', result: 'error', reason: 'unavailable' }])).toBe('Not verified')
    expect(await estado([{ check: 'not_revoked', result: 'error', reason: 'suspended' }])).toBe('Not verified')
  })
})
