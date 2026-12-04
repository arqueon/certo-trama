// @vitest-environment nuxt
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import BadgeVerifier from '@/components/BadgeVerifier.vue'

const { verifyBadge } = vi.hoisted(() => ({ verifyBadge: vi.fn() }))
vi.mock('~/api/api-client', () => ({ apiClient: { verifyBadge, validateExternalBadge: vi.fn() } }))

describe('badgeVerifier', () => {
  it('renders the verifier title', async () => {
    const wrapper = await mountSuspended(BadgeVerifier)
    expect(wrapper.text()).toContain('Verify Certificate')
  })

  it('lists what was checked and shows the first failure as the reason', async () => {
    verifyBadge.mockResolvedValueOnce({
      verified: false,
      error: 'The issuer has revoked the credential',
      checks: [
        { check: 'format', result: 'success' },
        { check: 'proof', result: 'success' },
        { check: 'issuer', result: 'success', message: 'The signing key belongs to did:key:z6Mk' },
        { check: 'valid_from', result: 'success' },
        { check: 'expiration', result: 'success' },
        { check: 'not_revoked', result: 'error', message: 'The issuer has revoked the credential' },
      ],
    })
    const wrapper = await mountSuspended(BadgeVerifier, { props: { initialIdentifier: 'urn:uuid:1', autoVerify: true } })
    await flushPromises()
    const list = wrapper.find('[data-testid="verification-checks"]')
    expect(list.exists()).toBe(true)
    expect(list.findAll('li')).toHaveLength(6)
    expect(list.text()).toContain('Signature')
    expect(list.text()).toContain('Not revoked')
    expect(list.text()).not.toContain('did:key:z6Mk')
    expect(wrapper.text()).toContain('The issuer has revoked the credential')
  })
})
