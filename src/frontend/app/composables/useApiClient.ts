import { useRuntimeConfig } from '#app'
import { useAuthStore } from '~/stores/auth'
import { BatchIssueRequestError, parseBatchIssueErrorPayload } from '~/utils/issuance-results'

interface StrapiImage {
  data?: {
    id: number
    attributes?: {
      url?: string
      formats?: {
        thumbnail?: { url: string }
        small?: { url: string }
        medium?: { url: string }
        large?: { url: string }
      }
    }
  }
}

interface StrapiCreator {
  data?: {
    id: number
    attributes?: {
      name?: string
      email?: string
    }
  }
}

interface BadgeAttributes {
  name?: string
  description?: string
  image?: StrapiImage
  creator?: StrapiCreator
  criteria?: string
  criteriaUrl?: string
  skills?: Array<{ name: string, level: string }>
  tags?: string[]
  type?: string
  createdAt?: string
  updatedAt?: string
}

interface Badge {
  id: number
  attributes?: BadgeAttributes
}

interface StrapiResponse<T> {
  data: T
  meta: {
    pagination?: {
      page: number
      pageSize: number
      pageCount: number
      total: number
    }
  }
}

interface Recipient {
  name: string
  email: string
  organization?: string
  expirationDate?: string
}

export default () => {
  const config = useRuntimeConfig()
  const apiUrl = config.public.apiUrl
  const authStore = useAuthStore()

  async function getHeaders(): Promise<HeadersInit> {
    const token = authStore.token
    if (!token) {
      console.warn('No authentication token found')
      throw new Error('Authentication required')
    }
    return {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    }
  }

  async function getAvailableBadges(creatorId?: string): Promise<StrapiResponse<Badge[]>> {
    try {
      const headers = await getHeaders()
      const basePath = creatorId
        ? `${apiUrl}/api/achievements/creator/${encodeURIComponent(creatorId)}`
        : `${apiUrl}/api/achievements`
      const pageSize = 50
      // Strictly below both Strapi's defaultLimit (25) and pageSize (50): if an
      // older Certo backend omits `meta` (e.g. /api/achievements/creator/:id
      // during a staged frontend-before-backend rollout), only a shorter page-1
      // array can be guaranteed not to have been silently truncated.
      const legacyUnpaginatedSafeLimit = 25
      const maxPages = 100
      const allBadges: Badge[] = []
      const seenIds = new Set<string | number>()
      let page = 1
      let pageCount = 1
      let total = 0

      // Walk every page in deterministic id:asc order so organizations with
      // multiple pages see every badge without duplicates or silent truncation.
      while (page <= pageCount) {
        if (page > maxPages) {
          throw new Error(`Too many badge pages to load (exceeded ${maxPages} pages)`)
        }

        const params = new URLSearchParams({
          'populate': '*',
          ...(!creatorId ? { sort: 'id:asc' } : {}),
          'pagination[page]': String(page),
          'pagination[pageSize]': String(pageSize),
        })
        const response = await fetch(`${basePath}?${params.toString()}`, {
          headers,
          credentials: 'include' // Include cookies if needed
        })

        if (!response.ok) {
          const errorText = await response.text()
          console.error('Failed to fetch badges:', {
            status: response.status,
            statusText: response.statusText,
            error: errorText
          })
          throw new Error(`Failed to fetch badges: ${response.status} ${response.statusText}`)
        }

        const payload = await response.json()
        const isArrayData = Array.isArray(payload?.data)
        const items: Badge[] = isArrayData ? payload.data : []
        for (const item of items) {
          if (item?.id !== undefined && seenIds.has(item.id)) {
            continue
          }
          if (item?.id !== undefined) {
            seenIds.add(item.id)
          }
          allBadges.push(item)
        }

        const hasMetaPagination = payload?.meta !== undefined
          && payload?.meta !== null
          && typeof payload.meta === 'object'
          && 'pagination' in payload.meta
        if (!hasMetaPagination) {
          if (page === 1 && isArrayData && items.length < legacyUnpaginatedSafeLimit) {
            total = allBadges.length
            break
          }
          throw new Error('Incomplete badge listing: missing pagination metadata')
        }

        const pagination = payload.meta.pagination
        if (
          !pagination
          || typeof pagination.pageCount !== 'number'
          || !Number.isInteger(pagination.pageCount)
          || pagination.pageCount < 0
          || (pagination.pageCount === 0 && items.length > 0)
        ) {
          throw new Error('Incomplete badge listing: missing pagination metadata')
        }

        total = typeof pagination.total === 'number' ? pagination.total : allBadges.length
        if (pagination.pageCount === 0) {
          break
        }
        if (pagination.pageCount > maxPages) {
          throw new Error(`Too many badge pages to load (exceeded ${maxPages} pages)`)
        }

        pageCount = pagination.pageCount
        page += 1
      }

      return {
        data: allBadges,
        meta: {
          pagination: {
            page: 1,
            pageSize: allBadges.length,
            pageCount: allBadges.length > 0 ? 1 : 0,
            total,
          },
        },
      }
    }
    catch (error) {
      console.error('Error in getAvailableBadges:', error)
      throw error
    }
  }

  async function issueBadge(badgeId: string, recipient: Recipient, evidence: any[] = []): Promise<void> {
    try {
      const headers = await getHeaders()

      const response = await fetch(`${apiUrl}/api/credentials/issue`, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          data: {
            achievementId: badgeId,
            recipient,
            evidence
          }
        }),
      })

      if (!response.ok) {
        const errorText = await response.text()
        console.error('Failed to issue badge:', {
          status: response.status,
          statusText: response.statusText,
          error: errorText
        })
        throw new Error(`Failed to issue badge: ${response.status} ${response.statusText}`)
      }
    }
    catch (error) {
      console.error('Error in issueBadge:', error)
      throw error
    }
  }

  async function batchIssueBadges(badgeId: string, recipients: Recipient[]): Promise<any> {
    try {
      const headers = await getHeaders()

      const response = await fetch(`${apiUrl}/api/credentials/batch-issue`, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          data: {
            achievementId: badgeId,
            recipients
          }
        }),
      })

      if (!response.ok) {
        const errorText = await response.text()
        const contentType = response.headers?.get?.('content-type') ?? null
        const { credentialCreated, serverMessage, isStrapiPreCreationError } = parseBatchIssueErrorPayload(
          errorText,
          { httpStatus: response.status, contentType },
        )
        console.error('Failed to issue badges:', {
          status: response.status,
          statusText: response.statusText,
          error: errorText
        })
        throw new BatchIssueRequestError(
          `Failed to issue badges: ${response.status} ${response.statusText}`,
          {
            httpStatus: response.status,
            credentialCreated,
            serverMessage,
            isStrapiPreCreationError,
          },
        )
      }
      // Return the parsed response for per-recipient feedback
      return await response.json()
    }
    catch (error) {
      console.error('Error in batchIssueBadges:', error)
      throw error
    }
  }

  return {
    getAvailableBadges,
    issueBadge,
    batchIssueBadges,
  }
}

// Export types for use in other files
export type { Badge, BadgeAttributes, Recipient, StrapiCreator, StrapiImage }
