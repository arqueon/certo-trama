<script setup lang="ts">
import type { Recipient } from '~/composables/useApiClient'
import type {
  BatchIssueResultRow,
  BatchSummaryTone,
  ClassifiedIssuanceRow,
  ClassifiedRequestError,
  IssuanceRowStatus,
} from '~/utils/issuance-results'
import {
  buildUncertainRows,
  classifyBatchRequestError,
  classifyBatchRow,
  extractNotIssuedRecipients,
  formatCheckBeforeRetryText,
  hasSubmittableRecipients,
  summarizeBatchResults,
  translateServerReasonKey,
} from '~/utils/issuance-results'

const websiteUrl = useWebsiteUrl()
const { t, intlLocale } = useI18n()
const pageDescription = ref('Issue badges utilizing Certo software')

useSeoMeta({
  description: pageDescription.value,
  ogDescription: pageDescription.value,
  ogUrl: `${websiteUrl}/issue`
})

useHead({
  title: t('issue.title'),
  link: [
    { rel: 'canonical', href: `${websiteUrl}/issue` }
  ]
})

definePageMeta({
  middleware: ['auth']
})

interface Template {
  id: string
  title: string
  description: string
  image?: {
    data?: {
      attributes?: {
        url?: string
      }
    }
  }
  type: 'badge' | 'certificate'
  attributes?: {
    name?: string
    description?: string
    image?: {
      data?: {
        attributes?: {
          url?: string
        }
      }
    }
    creator?: {
      data?: {
        attributes?: {
          name?: string
        }
      }
    }
  }
}

const router = useRouter()
const authStore = useAuthStore()
const apiClient = useApiClient()
const templates = ref<Template[]>([])
const selectedTemplate = ref<Template | null>(null)
const recipients = ref<Recipient[]>([{ name: '', email: '', expirationDate: '' }])
const issueDate = ref(new Date().toISOString().split('T')[0])
const isLoading = ref(false)
const error = ref<string | null>(null)
const isLoadingTemplates = ref(false)
const csvUploaded = ref(false)
const csvInputRef = ref<HTMLInputElement | null>(null)
const outcomeFocusRef = ref<HTMLElement | null>(null)
const batchResults = ref<ClassifiedIssuanceRow[]>([])
const requestOutcome = ref<ClassifiedRequestError | null>(null)
const copiedCheckList = ref(false)
const liveAnnouncement = ref('')

const batchSummary = computed(() => summarizeBatchResults(batchResults.value))
const notIssuedRows = computed(() => batchResults.value.filter(row => row.status === 'not_issued'))
const checkBeforeRetryRows = computed(() => batchResults.value.filter(row => row.status === 'check_before_retry'))
const canSubmit = computed(() =>
  !isLoading.value
  && Boolean(selectedTemplate.value)
  && hasSubmittableRecipients(recipients.value),
)
const activeRecipientCount = computed(() =>
  csvUploaded.value
    ? recipients.value.length
    : (hasSubmittableRecipients(recipients.value) ? recipients.value.length : 0),
)

// Load available badges
async function loadTemplates() {
  isLoadingTemplates.value = true
  error.value = null

  try {
    // Wait for auth store to be ready
    if (authStore.isLoading) {
      await new Promise<void>((resolve) => {
        const unwatch = watch(
          () => authStore.isLoading,
          (loading) => {
            if (!loading) {
              unwatch()
              resolve()
            }
          },
          { immediate: true }
        )
      })
    }

    // Check authentication using Pinia store
    if (!authStore.isAuthenticated) {
      router.push('/login')
      return
    }

    // Check if user is an issuer
    if (!authStore.isIssuer) {
      router.push('/dashboard')
      return
    }

    const response = await apiClient.getAvailableBadges(authStore.profile?.id?.toString())

    if (response?.data) {
      templates.value = response.data.map((badge: any) => {
        return {
          id: String(badge.id),
          title: badge.name || '',
          description: badge.description || '',
          image: {
            data: {
              attributes: {
                url: badge.image?.url,
              },
            },
          },
          type: 'badge',
          attributes: {
            name: badge.name || '',
            description: badge.description || '',
            image: {
              data: {
                attributes: {
                  url: badge.image?.url,
                },
              },
            },
            creator: badge.creator,
          },
        }
      })
    }
    else {
      console.warn('No data in response:', response)
      error.value = 'No templates available'
    }
  }
  catch (err) {
    console.error('Error loading templates:', err)
    if (err instanceof Error) {
      if (err.message === 'Authentication required' || err.message === 'Authentication failed') {
        router.push('/login')
        return
      }
      error.value = err.message
    }
    else {
      error.value = 'Failed to load available templates'
    }
  }
  finally {
    isLoadingTemplates.value = false
  }
}

onMounted(async () => {
  await loadTemplates()
})

function selectTemplate(template: Template) {
  selectedTemplate.value = template
}

// Helper function to get image URL
function getImageUrl(template: Template): string {
  const config = useRuntimeConfig()
  const apiUrl = config.public.apiUrl

  let url: string | undefined

  // Check all possible image URL paths
  if (template.attributes?.image?.data?.attributes?.url) {
    url = template.attributes.image.data.attributes.url
  }
  else if (template.image?.data?.attributes?.url) {
    url = template.image.data.attributes.url
  }
  else if (typeof template.image === 'string') {
    url = template.image
  }

  if (!url) {
    console.warn('No image URL found in template. Template data:', template)
    return '/placeholder-badge.png'
  }

  // Handle different URL formats
  if (url.startsWith('http://') || url.startsWith('https://')) {
    return url
  }

  // Ensure we have an API URL
  if (!apiUrl) {
    console.warn('No API URL configured, using default')
  }

  // Handle relative URLs
  const finalUrl = url.startsWith('/') ? `${apiUrl}${url}` : `${apiUrl}/${url}`
  return finalUrl
}

function handleFileUpload(event: Event) {
  const input = event.target as HTMLInputElement
  if (!input.files?.length) {
    return
  }

  const file = input.files[0]
  const reader = new FileReader()
  reader.onload = () => {
    try {
      const content = reader.result as string
      const lines = content.split(/\r?\n/)
      if (lines.length < 2) {
        throw new Error('CSV file is empty or invalid.')
      }
      const header = lines[0].split(',').map(h => h.trim().toLowerCase())
      const nameIdx = header.indexOf('name')
      const emailIdx = header.indexOf('email')
      const orgIdx = header.indexOf('organization')
      const expIdx = header.indexOf('expirationdate')

      const parsedRecipients: Recipient[] = []
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) {
          continue
        }
        const row = lines[i].split(',')
        const name = row[nameIdx]?.trim()
        const email = row[emailIdx]?.trim()
        const organization = orgIdx !== -1 ? row[orgIdx]?.trim() : ''
        const expirationDate = expIdx !== -1 ? row[expIdx]?.trim() : ''
        if (name && email) {
          parsedRecipients.push({
            name,
            email,
            organization,
            expirationDate
          })
        }
      }
      if (parsedRecipients.length === 0) {
        throw new Error('CSV file is empty or invalid. Please check the file and try again.')
      }
      recipients.value = parsedRecipients
      csvUploaded.value = true
      error.value = null
    }
    catch (err) {
      console.error('Error parsing CSV:', err)
      error.value = err instanceof Error ? err.message : 'Failed to parse CSV file'
      recipients.value = [{ name: '', email: '', expirationDate: '' }]
      csvUploaded.value = false
    }
  }
  reader.onerror = () => {
    console.error('Error reading file:', reader.error)
    error.value = 'Failed to read CSV file'
    csvUploaded.value = false
  }
  reader.readAsText(file)
}

function resetBatchInputs() {
  recipients.value = [{ name: '', email: '', expirationDate: '' }]
  csvUploaded.value = false
  if (csvInputRef.value) {
    csvInputRef.value.value = ''
  }
}

function clearCsvRecipients() {
  resetBatchInputs()
}

function dismissResults() {
  batchResults.value = []
  requestOutcome.value = null
  copiedCheckList.value = false
  liveAnnouncement.value = ''
}

function formatServerReason(reason?: string): string {
  if (!reason || !reason.trim()) {
    return ''
  }
  const key = translateServerReasonKey(reason)
  return key ? t(key) : reason.trim()
}

function countLabel(
  kind: 'issued' | 'issuedNoEmail' | 'notIssued' | 'checkBeforeRetry',
  count: number,
): string {
  const suffix = count === 1 ? 'One' : 'Other'
  return t(`issue.results.counts.${kind}${suffix}`, { count })
}

async function copyCheckListText() {
  const text = formatCheckBeforeRetryText(batchResults.value, {
    headerLine: t('issue.results.checkListHeader'),
    statusLabel: t('issue.results.status.checkBeforeRetry'),
  })
  if (!text) {
    return
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    }
    else if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    copiedCheckList.value = true
    liveAnnouncement.value = t('issue.results.actions.copiedCheckList')
  }
  catch (err) {
    console.error('Error copying check list:', err)
  }
}

function loadNotIssuedIntoForm() {
  const restored = extractNotIssuedRecipients(batchResults.value)
  if (restored.length === 0) {
    return
  }
  recipients.value = restored
  csvUploaded.value = false
}

async function focusOutcomeRegion(announcement: string) {
  liveAnnouncement.value = ''
  await nextTick()
  liveAnnouncement.value = announcement
  outcomeFocusRef.value?.focus()
}

async function handleIssue() {
  // Synchronous re-entry guard so programmatic requestSubmit() or rapid events
  // cannot send a duplicate batch while one is already in flight.
  if (isLoading.value) {
    return
  }
  if (!selectedTemplate.value || !hasSubmittableRecipients(recipients.value)) {
    console.warn('Cannot issue: missing template or recipients')
    return
  }

  const submittedRecipients = recipients.value.map(recipient => ({ ...recipient }))

  isLoading.value = true
  requestOutcome.value = null
  batchResults.value = []
  copiedCheckList.value = false

  let announcement = ''

  try {
    const response = await apiClient.batchIssueBadges(
      selectedTemplate.value.id,
      submittedRecipients
    )
    if (response && Array.isArray(response.results) && response.results.length > 0) {
      batchResults.value = response.results.map((row: BatchIssueResultRow, idx: number) =>
        classifyBatchRow(row, submittedRecipients[idx]),
      )
      const summary = summarizeBatchResults(batchResults.value)
      announcement = summary ? t(summary.titleKey) : ''
    }
    else {
      const classified = classifyBatchRequestError(new Error('Unexpected batch issuance response'))
      requestOutcome.value = classified
      batchResults.value = buildUncertainRows(submittedRecipients, classified.credentialCreated)
      announcement = t(classified.titleKey)
    }
    resetBatchInputs()
  }
  catch (err) {
    console.error('Error issuing badges:', err)
    const classified = classifyBatchRequestError(err)
    requestOutcome.value = classified
    announcement = t(classified.titleKey)
    if (classified.shouldClearInputs) {
      batchResults.value = buildUncertainRows(submittedRecipients, classified.credentialCreated)
      resetBatchInputs()
    }
  }
  finally {
    isLoading.value = false
  }

  if (announcement) {
    await focusOutcomeRegion(announcement)
  }
}

function rowStatusLabel(status: IssuanceRowStatus): string {
  if (status === 'issued') {
    return t('issue.results.status.issued')
  }
  if (status === 'issued_no_email') {
    return t('issue.results.status.issuedNoEmail')
  }
  if (status === 'not_issued') {
    return t('issue.results.status.notIssued')
  }
  return t('issue.results.status.checkBeforeRetry')
}

function rowStatusIcon(status: IssuanceRowStatus): string {
  if (status === 'issued') {
    return 'i-heroicons-check-circle'
  }
  if (status === 'issued_no_email') {
    return 'i-heroicons-exclamation-triangle'
  }
  if (status === 'not_issued') {
    return 'i-heroicons-x-circle'
  }
  return 'i-heroicons-question-mark-circle'
}

function rowStatusBadgeClass(status: IssuanceRowStatus): string {
  if (status === 'issued') {
    return 'bg-emerald-50 text-emerald-900 border-emerald-400 border-solid'
  }
  if (status === 'issued_no_email') {
    return 'bg-amber-50 text-amber-950 border-amber-500 border-dashed'
  }
  if (status === 'not_issued') {
    return 'bg-red-50 text-red-900 border-red-400 border-solid'
  }
  return 'bg-indigo-50 text-indigo-950 border-indigo-500 border-dotted'
}

function rowDetailText(row: ClassifiedIssuanceRow): string {
  if (row.status === 'issued') {
    return t('issue.results.detail.issued')
  }
  if (row.status === 'issued_no_email') {
    return t('issue.results.detail.issuedNoEmail')
  }
  if (row.status === 'not_issued') {
    const base = t('issue.results.detail.notIssued')
    const reason = formatServerReason(row.errorReason)
    return reason ? `${base} ${reason}` : base
  }
  return row.credentialCreated === true
    ? t('issue.results.detail.checkCreatedUnfinished')
    : t('issue.results.detail.checkUnknown')
}

function rowRecipientLabel(row: ClassifiedIssuanceRow, idx: number): string {
  return row.recipient || t('issue.results.unknownRecipient', { index: idx + 1 })
}

function summaryBannerClass(tone: BatchSummaryTone): string {
  if (tone === 'success') {
    return 'bg-emerald-50 border-emerald-400 border-solid text-emerald-950'
  }
  if (tone === 'warning') {
    return 'bg-amber-50 border-amber-500 border-dashed text-amber-950'
  }
  if (tone === 'error') {
    return 'bg-red-50 border-red-400 border-solid text-red-950'
  }
  return 'bg-indigo-50 border-indigo-500 border-dotted text-indigo-950'
}

function summaryIcon(tone: BatchSummaryTone): string {
  if (tone === 'success') {
    return 'i-heroicons-check-circle text-emerald-700'
  }
  if (tone === 'warning') {
    return 'i-heroicons-exclamation-triangle text-amber-700'
  }
  if (tone === 'error') {
    return 'i-heroicons-x-circle text-red-700'
  }
  return 'i-heroicons-question-mark-circle text-indigo-700'
}

function formatDate(date: string) {
  return new Date(date).toLocaleDateString(intlLocale.value, {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  })
}
</script>

<template>
  <div class="min-h-screen bg-gradient-to-b from-white to-[#FFE5AE]/20 py-8">
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <!-- Header -->
      <div class="mb-8">
        <h1 class="text-4xl font-bold text-text-primary">
          {{ t('issue.title') }}
        </h1>
        <p class="mt-2 text-text-secondary">
          {{ t('issue.subtitle') }}
        </p>
      </div>

      <!-- Main Content -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <!-- Form Section -->
        <div class="lg:col-span-2">
          <div class="bg-white/80 backdrop-blur-lg rounded-2xl p-8 shadow-lg">
            <!-- Loading State -->
            <div v-if="isLoadingTemplates" class="text-center py-8">
              <div class="w-12 h-12 border-4 border-[#00E5C5] border-t-transparent rounded-full animate-spin mx-auto" />
              <p class="mt-4 text-text-secondary">
                Loading available templates...
              </p>
            </div>

            <!-- Error State -->
            <div v-else-if="error" class="text-center py-8">
              <div class="w-12 h-12 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <div class="w-6 h-6 i-heroicons-exclamation-triangle text-red-500" />
              </div>
              <p class="text-red-500">
                {{ error }}
              </p>
              <button
                class="mt-4 text-[#00E5C5] hover:text-[#00E5C5]/80"
                @click="loadTemplates"
              >
                Try Again
              </button>
            </div>

            <!-- Content -->
            <form v-else class="space-y-6" @submit.prevent="handleIssue">
              <!-- Template Selection -->
              <div>
                <label class="block text-sm font-medium text-text-primary mb-2">
                  Certificate Template
                </label>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div
                    v-for="template in templates"
                    :key="template.id"
                    class="relative border rounded-lg p-4 cursor-pointer transition-all"
                    :class="[
                      selectedTemplate?.id === template.id
                        ? 'border-[#00E5C5] bg-[#00E5C5]/5'
                        : 'border-gray-200 hover:border-[#00E5C5]/50',
                    ]"
                    @click="selectTemplate(template)"
                  >
                    <div class="flex items-start">
                      <div class="w-16 h-16 bg-white rounded-lg flex items-center justify-center overflow-hidden">
                        <img
                          v-if="getImageUrl(template)"
                          :src="getImageUrl(template)"
                          :alt="template.title"
                          class="max-w-full max-h-full object-contain"
                        >
                        <div v-else class="w-8 h-8 i-heroicons-document-text text-[#00E5C5]" />
                      </div>
                      <div class="ml-4">
                        <h3 class="text-sm font-medium text-text-primary">
                          {{ template.title }}
                        </h3>
                        <p class="text-xs text-text-secondary mt-1">
                          {{ template.description }}
                        </p>
                        <p v-if="template.attributes?.creator?.data?.attributes?.name" class="text-xs text-[#00E5C5] mt-1">
                          By {{ template.attributes.creator.data.attributes.name }}
                        </p>
                      </div>
                    </div>
                    <div
                      v-if="selectedTemplate?.id === template.id"
                      class="absolute top-2 right-2 w-5 h-5 bg-[#00E5C5] rounded-full flex items-center justify-center"
                    >
                      <div class="w-3 h-3 i-heroicons-check text-white" />
                    </div>
                  </div>
                </div>

                <!-- Empty State -->
                <div v-if="templates.length === 0" class="text-center py-8">
                  <div class="w-16 h-16 bg-[#00E5C5]/10 rounded-full flex items-center justify-center mx-auto mb-4">
                    <div class="w-8 h-8 i-heroicons-document-text text-[#00E5C5]" />
                  </div>
                  <p class="text-text-secondary">
                    No templates available
                  </p>
                  <button
                    class="mt-4 text-[#00E5C5] hover:text-[#00E5C5]/80"
                    @click="loadTemplates"
                  >
                    Refresh
                  </button>
                </div>
              </div>

              <!-- Recipients -->
              <div>
                <label class="block text-sm font-medium text-text-primary mb-2">
                  Recipients
                </label>
                <div class="space-y-4">
                  <!-- CSV Upload -->
                  <div class="border-2 border-dashed border-gray-300 rounded-lg p-6 hover:border-[#00E5C5] transition-colors">
                    <div class="flex flex-col items-center">
                      <div class="w-12 h-12 bg-[#00E5C5]/10 rounded-full flex items-center justify-center mb-4">
                        <div class="w-6 h-6 i-heroicons-cloud-arrow-up text-[#00E5C5]" />
                      </div>
                      <div class="text-sm text-text-secondary">
                        <label
                          for="csv-upload"
                          class="relative cursor-pointer rounded-md font-medium text-[#00E5C5] hover:text-[#00E5C5]/80 focus-within:outline-none"
                        >
                          <span>Upload CSV</span>
                          <input
                            id="csv-upload"
                            ref="csvInputRef"
                            name="csv-upload"
                            type="file"
                            class="sr-only"
                            accept=".csv"
                            :disabled="csvUploaded"
                            @change="handleFileUpload"
                          >
                        </label>
                        <p class="pl-1">
                          or drag and drop
                        </p>
                      </div>
                      <p class="text-xs text-text-secondary mt-2">
                        Download our <a href="/recipients-template.csv" download class="text-[#00E5C5] hover:text-[#00E5C5]/80">CSV template</a>
                      </p>
                    </div>
                  </div>

                  <!-- If CSV uploaded, show summary and clear button -->
                  <div v-if="csvUploaded" class="bg-gray-50 border border-gray-200 rounded-lg p-4 mt-2">
                    <div class="flex items-center justify-between mb-2">
                      <span class="font-medium text-text-primary">{{ recipients.length }} recipients loaded from CSV</span>
                      <button type="button" class="text-red-500 hover:text-red-600 text-sm" @click="clearCsvRecipients">
                        Clear
                      </button>
                    </div>
                    <ul class="max-h-32 overflow-y-auto text-xs text-gray-600">
                      <li v-for="(recipient, i) in recipients" :key="i">
                        {{ recipient.name }} &lt;{{ recipient.email }}&gt;
                        <span v-if="recipient.expirationDate" class="ml-2 text-gray-400">
                          (expires {{ formatDate(recipient.expirationDate) }})
                        </span>
                      </li>
                    </ul>
                  </div>

                  <!-- If no CSV, show editable recipient rows (1 by default, or all restored not_issued rows) -->
                  <div v-else class="space-y-3">
                    <div
                      v-for="(recipient, idx) in recipients"
                      :key="idx"
                      data-testid="manual-recipient-row"
                      class="grid grid-cols-1 sm:grid-cols-3 gap-4"
                    >
                      <div>
                        <input
                          v-model="recipient.name"
                          type="text"
                          class="w-full px-3 py-2 border border-gray-300 rounded-lg shadow-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#00E5C5] focus:border-transparent"
                          placeholder="Recipient name"
                        >
                      </div>
                      <div>
                        <input
                          v-model="recipient.email"
                          type="email"
                          class="w-full px-3 py-2 border border-gray-300 rounded-lg shadow-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#00E5C5] focus:border-transparent"
                          placeholder="Email address"
                        >
                      </div>
                      <div>
                        <input
                          v-model="recipient.expirationDate"
                          type="date"
                          class="w-full px-3 py-2 border border-gray-300 rounded-lg shadow-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#00E5C5] focus:border-transparent"
                          placeholder="Expiration date (optional)"
                        >
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- Issue Date -->
              <div>
                <label for="issueDate" class="block text-sm font-medium text-text-primary mb-2">
                  Issue Date
                </label>
                <input
                  id="issueDate"
                  v-model="issueDate"
                  type="date"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg shadow-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#00E5C5] focus:border-transparent"
                >
              </div>

              <!-- Persistent live announcer so screen readers hear status updates -->
              <div class="sr-only" aria-live="polite" aria-atomic="true" data-testid="issue-live-announcer">
                {{ liveAnnouncement }}
              </div>

              <!-- Issuance Outcome & Batch Results -->
              <div v-if="batchSummary || requestOutcome" class="space-y-4">
                <!-- Batch Summary Banner (shown for normal 200 batch responses) -->
                <div
                  v-if="batchSummary && !requestOutcome"
                  ref="outcomeFocusRef"
                  tabindex="-1"
                  :role="batchSummary.tone === 'caution' || batchSummary.tone === 'error' ? 'alert' : 'status'"
                  :aria-live="batchSummary.tone === 'caution' || batchSummary.tone === 'error' ? 'assertive' : 'polite'"
                  data-testid="batch-summary"
                  :data-tone="batchSummary.tone"
                  class="rounded-lg border-2 p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-current"
                  :class="summaryBannerClass(batchSummary.tone)"
                >
                  <div class="flex items-start gap-3">
                    <div class="shrink-0 mt-0.5">
                      <span class="w-5 h-5" :class="summaryIcon(batchSummary.tone)" aria-hidden="true" />
                    </div>
                    <div class="min-w-0 flex-1 space-y-2">
                      <p class="text-sm font-semibold">
                        {{ t(batchSummary.titleKey) }}
                      </p>
                      <p class="text-sm">
                        {{ t(batchSummary.descriptionKey) }}
                      </p>
                      <ul class="flex flex-wrap gap-2 pt-1 text-xs font-semibold" data-testid="batch-summary-counts">
                        <li
                          v-if="batchSummary.issued > 0"
                          class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border border-emerald-400 bg-white/80 text-emerald-900"
                        >
                          <span class="w-3.5 h-3.5 i-heroicons-check-circle shrink-0" aria-hidden="true" />
                          <span>{{ countLabel('issued', batchSummary.issued) }}</span>
                        </li>
                        <li
                          v-if="batchSummary.issuedNoEmail > 0"
                          class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border border-dashed border-amber-500 bg-white/80 text-amber-950"
                        >
                          <span class="w-3.5 h-3.5 i-heroicons-exclamation-triangle shrink-0" aria-hidden="true" />
                          <span>{{ countLabel('issuedNoEmail', batchSummary.issuedNoEmail) }}</span>
                        </li>
                        <li
                          v-if="batchSummary.checkBeforeRetry > 0"
                          class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border border-dotted border-indigo-500 bg-white/80 text-indigo-950"
                        >
                          <span class="w-3.5 h-3.5 i-heroicons-question-mark-circle shrink-0" aria-hidden="true" />
                          <span>{{ countLabel('checkBeforeRetry', batchSummary.checkBeforeRetry) }}</span>
                        </li>
                        <li
                          v-if="batchSummary.notIssued > 0"
                          class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border border-red-400 bg-white/80 text-red-900"
                        >
                          <span class="w-3.5 h-3.5 i-heroicons-x-circle shrink-0" aria-hidden="true" />
                          <span>{{ countLabel('notIssued', batchSummary.notIssued) }}</span>
                        </li>
                      </ul>
                    </div>
                    <div class="shrink-0">
                      <button
                        type="button"
                        class="inline-flex items-center justify-center min-h-9 min-w-9 rounded-md p-1.5 hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                        data-testid="dismiss-results"
                        @click="dismissResults"
                      >
                        <span class="sr-only">{{ t('issue.results.dismiss') }}</span>
                        <span class="w-5 h-5 i-heroicons-x-mark" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>

                <!-- Top-level Request Error / Uncertain Outcome -->
                <div
                  v-if="requestOutcome"
                  ref="outcomeFocusRef"
                  tabindex="-1"
                  role="alert"
                  aria-live="assertive"
                  data-testid="request-outcome"
                  :data-status="requestOutcome.status"
                  class="rounded-lg border-2 p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-current"
                  :class="requestOutcome.status === 'not_issued'
                    ? 'bg-red-50 border-red-400 border-solid text-red-950'
                    : 'bg-indigo-50 border-indigo-500 border-dotted text-indigo-950'"
                >
                  <div class="flex items-start gap-3">
                    <div class="shrink-0 mt-0.5">
                      <span
                        class="w-5 h-5"
                        :class="requestOutcome.status === 'not_issued'
                          ? 'i-heroicons-x-circle text-red-700'
                          : 'i-heroicons-question-mark-circle text-indigo-700'"
                        aria-hidden="true"
                      />
                    </div>
                    <div class="min-w-0 flex-1 space-y-1.5">
                      <p class="text-sm font-semibold">
                        {{ t(requestOutcome.titleKey) }}
                      </p>
                      <p class="text-sm">
                        {{ t(requestOutcome.descriptionKey) }}
                      </p>
                      <p v-if="requestOutcome.detail" class="text-xs opacity-90 pt-0.5">
                        {{ formatServerReason(requestOutcome.detail) }}
                      </p>
                      <div v-if="requestOutcome.requiresLogin" class="pt-1">
                        <NuxtLink
                          to="/login"
                          data-testid="request-outcome-login"
                          class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-red-400 bg-white text-xs font-semibold text-red-900 hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
                        >
                          {{ t('issue.results.actions.signInAgain') }}
                        </NuxtLink>
                      </div>
                    </div>
                    <div class="shrink-0">
                      <button
                        type="button"
                        class="inline-flex items-center justify-center min-h-9 min-w-9 rounded-md p-1.5 hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                        data-testid="dismiss-request-outcome"
                        @click="dismissResults"
                      >
                        <span class="sr-only">{{ t('issue.results.dismiss') }}</span>
                        <span class="w-5 h-5 i-heroicons-x-mark" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>

                <!-- Batch Results Table (also lists attempted recipients on uncertain outcomes) -->
                <div
                  v-if="batchResults.length > 0"
                  class="rounded-lg border border-gray-200 bg-white overflow-hidden"
                >
                  <div class="px-4 py-3 bg-gray-50 border-b border-gray-200 space-y-2">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <h3 id="batch-results-heading" class="text-sm font-semibold text-text-primary">
                        {{ t('issue.results.heading') }}
                      </h3>
                      <div v-if="notIssuedRows.length > 0 || checkBeforeRetryRows.length > 0" class="flex flex-wrap items-center gap-2">
                        <button
                          v-if="notIssuedRows.length > 0"
                          type="button"
                          data-testid="load-not-issued"
                          class="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-8 rounded-md border border-red-300 bg-red-50 text-xs font-medium text-red-900 hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
                          @click="loadNotIssuedIntoForm"
                        >
                          <span class="w-3.5 h-3.5 i-heroicons-arrow-uturn-left" aria-hidden="true" />
                          <span>{{ t('issue.results.actions.loadNotIssued') }}</span>
                        </button>
                        <button
                          v-if="checkBeforeRetryRows.length > 0"
                          type="button"
                          data-testid="copy-check-list"
                          class="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-8 rounded-md border border-indigo-300 bg-indigo-50 text-xs font-medium text-indigo-950 hover:bg-indigo-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-700"
                          @click="copyCheckListText"
                        >
                          <span class="w-3.5 h-3.5 i-heroicons-clipboard-document" aria-hidden="true" />
                          <span>{{ copiedCheckList ? t('issue.results.actions.copiedCheckList') : t('issue.results.actions.copyCheckList') }}</span>
                        </button>
                      </div>
                    </div>
                    <div v-if="notIssuedRows.length > 0 || checkBeforeRetryRows.length > 0" class="space-y-1 text-xs text-gray-700" data-testid="results-group-guidance">
                      <p v-if="notIssuedRows.length > 0">
                        {{ t('issue.results.guidance.notIssued') }}
                      </p>
                      <p v-if="checkBeforeRetryRows.length > 0">
                        {{ t('issue.results.guidance.checkBeforeRetry') }}
                      </p>
                    </div>
                  </div>
                  <div
                    tabindex="0"
                    role="region"
                    aria-labelledby="batch-results-heading"
                    class="issue-results-wrapper"
                    data-testid="batch-results-region"
                  >
                    <table
                      class="issue-results-table min-w-full text-sm"
                      :style="{
                        '--label-status': JSON.stringify(t('issue.results.columns.status')),
                        '--label-details': JSON.stringify(t('issue.results.columns.details')),
                      }"
                    >
                      <caption class="sr-only">
                        {{ t('issue.results.caption') }}
                      </caption>
                      <thead>
                        <tr class="bg-gray-100 text-left text-xs font-semibold uppercase tracking-wide text-gray-700">
                          <th scope="col" class="px-4 py-2.5 w-[32%]">
                            {{ t('issue.results.columns.recipient') }}
                          </th>
                          <th scope="col" class="px-4 py-2.5 w-[28%]">
                            {{ t('issue.results.columns.status') }}
                          </th>
                          <th scope="col" class="px-4 py-2.5 w-[40%]">
                            {{ t('issue.results.columns.details') }}
                          </th>
                        </tr>
                      </thead>
                      <tbody class="divide-y divide-gray-200">
                        <tr
                          v-for="(row, idx) in batchResults"
                          :key="`${row.recipient || 'row'}-${idx}`"
                          :data-status="row.status"
                          data-testid="batch-result-row"
                          class="align-top"
                        >
                          <th scope="row" class="issue-results-recipient px-4 py-3 text-left font-medium text-gray-900">
                            <span v-if="row.recipientName" class="block font-semibold text-gray-900">
                              {{ row.recipientName }}
                            </span>
                            <span class="block text-gray-800" :class="row.recipientName ? 'text-xs font-normal mt-0.5' : ''">
                              {{ rowRecipientLabel(row, idx) }}
                            </span>
                            <span
                              v-if="row.organization || row.expirationDate"
                              class="block text-xs font-normal text-gray-600 mt-0.5"
                            >
                              <template v-if="row.organization">{{ row.organization }}</template>
                              <template v-if="row.organization && row.expirationDate"> · </template>
                              <template v-if="row.expirationDate">{{ t('issue.results.metaExpires', { date: row.expirationDate }) }}</template>
                            </span>
                          </th>
                          <td data-col="status" class="px-4 py-3">
                            <span
                              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border-2 text-xs font-semibold whitespace-nowrap"
                              :class="rowStatusBadgeClass(row.status)"
                              data-testid="row-status-badge"
                            >
                              <span class="w-4 h-4 shrink-0" :class="rowStatusIcon(row.status)" aria-hidden="true" />
                              <span>{{ rowStatusLabel(row.status) }}</span>
                            </span>
                          </td>
                          <td data-col="details" class="px-4 py-3 text-sm text-gray-800" data-testid="row-detail">
                            {{ rowDetailText(row) }}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              <!-- Submit Button -->
              <div>
                <button
                  type="submit"
                  :disabled="!canSubmit"
                  class="w-full flex justify-center py-2 px-4 border border-transparent rounded-full shadow-sm text-white bg-[#00E5C5] hover:bg-[#00E5C5]/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#00E5C5] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span v-if="!isLoading">{{ t('issue.issue') }}</span>
                  <div v-else class="w-6 h-6 border-2 border-white border-t-transparent rounded-full animate-spin" />
                </button>
              </div>
            </form>
          </div>
        </div>

        <!-- Preview Section -->
        <div class="lg:col-span-1">
          <div class="bg-white/80 backdrop-blur-lg rounded-2xl p-8 shadow-lg">
            <h2 class="text-lg font-medium text-text-primary mb-4">
              Preview
            </h2>

            <div v-if="selectedTemplate" class="space-y-4">
              <div class="aspect-[3/4] bg-white rounded-lg shadow-md p-4 flex items-center justify-center">
                <img
                  :src="getImageUrl(selectedTemplate)"
                  :alt="selectedTemplate.title"
                  class="max-w-full max-h-full object-contain"
                  @error="(e) => console.error('Image failed to load:', (e.target as HTMLImageElement)?.src)"
                >
              </div>

              <div class="space-y-2">
                <div class="flex items-center justify-between text-sm">
                  <span class="text-text-secondary">Template</span>
                  <span class="font-medium text-text-primary">{{ selectedTemplate.title }}</span>
                </div>
                <div class="flex items-center justify-between text-sm">
                  <span class="text-text-secondary">Recipients</span>
                  <span class="font-medium text-text-primary">{{ activeRecipientCount }}</span>
                </div>
                <div class="flex items-center justify-between text-sm">
                  <span class="text-text-secondary">Issue Date</span>
                  <span class="font-medium text-text-primary">{{ formatDate(issueDate) }}</span>
                </div>
                <div v-if="recipients[0]?.expirationDate" class="flex items-center justify-between text-sm">
                  <span class="text-text-secondary">Expiration Date</span>
                  <span class="font-medium text-text-primary">{{ formatDate(recipients[0].expirationDate) }}</span>
                </div>
                <div v-if="selectedTemplate.attributes?.creator?.data?.attributes?.name" class="flex items-center justify-between text-sm">
                  <span class="text-text-secondary">Issuer</span>
                  <span class="font-medium text-text-primary">{{ selectedTemplate.attributes.creator.data.attributes.name }}</span>
                </div>
              </div>
            </div>

            <div v-else class="text-center py-8">
              <div class="w-16 h-16 bg-[#00E5C5]/10 rounded-full flex items-center justify-center mx-auto mb-4">
                <div class="w-8 h-8 i-heroicons-document-text text-[#00E5C5]" />
              </div>
              <p class="text-text-secondary">
                Select a template to preview
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.issue-results-wrapper {
  overflow-x: auto;
  max-inline-size: 100%;
  container-type: inline-size;
}

.issue-results-table {
  border-collapse: separate;
  border-spacing: 0;
  inline-size: 100%;
}

.issue-results-table thead {
  position: sticky;
  inset-block-start: 0;
  z-index: 1;
}

.issue-results-recipient {
  overflow-wrap: break-word;
  word-break: normal;
}

@container (width < 600px) {
  .issue-results-recipient {
    overflow-wrap: anywhere;
  }
  .issue-results-table,
  .issue-results-table thead,
  .issue-results-table tbody,
  .issue-results-table tr,
  .issue-results-table th,
  .issue-results-table td {
    display: block;
  }

  .issue-results-table thead {
    display: none;
  }

  .issue-results-table tbody {
    padding: 0.75rem;
  }

  .issue-results-table tbody tr {
    margin-block-end: 0.75rem;
    border: 1px solid #e5e7eb;
    border-radius: 0.5rem;
    overflow: hidden;
  }

  .issue-results-table tbody tr:last-child {
    margin-block-end: 0;
  }

  .issue-results-table tbody th {
    background: #f9fafb;
    border-bottom: 1px solid #e5e7eb;
    padding: 0.625rem 0.75rem;
  }

  .issue-results-table tbody td {
    padding: 0.5rem 0.75rem;
  }

  .issue-results-table tbody td[data-col='status']::before {
    content: var(--label-status) ': ';
    display: block;
    font-size: 0.75rem;
    font-weight: 600;
    color: #4b5563;
    margin-block-end: 0.25rem;
  }

  .issue-results-table tbody td[data-col='details']::before {
    content: var(--label-details) ': ';
    display: block;
    font-size: 0.75rem;
    font-weight: 600;
    color: #4b5563;
    margin-block-end: 0.25rem;
  }
}
</style>
