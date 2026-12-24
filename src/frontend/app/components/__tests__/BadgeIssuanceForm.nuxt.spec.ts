// @vitest-environment nuxt
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/api-client'
import BadgeIssuanceForm from '@/components/BadgeIssuanceForm.vue'

describe('badgeIssuanceForm', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders the form title', async () => {
    const wrapper = await mountSuspended(BadgeIssuanceForm)
    expect(wrapper.text()).toContain('Select Badge')
  })

  it('shows an error alert with retry action when loading badges fails mid-pagination (R2)', async () => {
    const spy = vi.spyOn(apiClient, 'getAvailableBadges')
      .mockRejectedValueOnce(new Error('API request failed with status 500'))
      .mockResolvedValueOnce({
        data: [{ id: 42, name: 'Recovered Badge', description: 'Loaded on retry' }],
        meta: { pagination: { page: 1, pageSize: 1, pageCount: 1, total: 1 } },
      })

    const wrapper = await mountSuspended(BadgeIssuanceForm)
    await flushPromises()

    expect(wrapper.text()).toContain('Failed to load badges')
    const retryBtn = wrapper.find('[data-testid="retry-load-badges"]')
    expect(retryBtn.exists()).toBe(true)

    await retryBtn.trigger('click')
    await flushPromises()

    expect(spy).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('Failed to load badges')
    expect(wrapper.text()).toContain('Recovered Badge')
  })
})
