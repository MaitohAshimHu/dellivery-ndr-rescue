import { Icon } from './Identity.tsx'
import { useState, type FormEvent } from 'react'
import {
  opsLanguageFilters,
  opsOwnerFilters,
  opsReasons,
  opsStates,
  type OpsConversationSummary,
  type OpsLanguage,
  type OpsLanguageFilter,
  type OpsOwnerFilter,
  type OpsQueue,
  type OpsReason,
  type OpsState,
} from '../../shared/ops.ts'
import type { ListFilters } from '../api.ts'
import { conversationStatusBadge, formatWaitingAge, languageLabels, ownerLabel, queueLabels, reasonLabels, stateLabels } from '../format.ts'
import { StatusBadge } from './StatusBadge.tsx'

export function ConversationList({
  queue,
  filters,
  brands,
  items,
  selectedId,
  loading,
  loadingMore,
  hasMore,
  error,
  onChangeFilters,
  onClearFilters,
  onSelectConversation,
  onLoadMore,
  onRetry,
}: {
  queue: OpsQueue
  filters: ListFilters
  brands: string[]
  items: OpsConversationSummary[]
  selectedId: string | null
  loading: boolean
  loadingMore: boolean
  hasMore: boolean
  error: string
  onChangeFilters: (next: Partial<ListFilters>) => void
  onClearFilters: () => void
  onSelectConversation: (id: string) => void
  onLoadMore: () => void
  onRetry: () => void
}) {
  const [awbDraft, setAwbDraft] = useState(filters.awb ?? '')
  const [filtersOpen, setFiltersOpen] = useState(false)

  const hasActiveFilter = Boolean(
    filters.awb || filters.brand || filters.reason || filters.state || filters.language || filters.owner,
  )

  function applyAwb(event: FormEvent) {
    event.preventDefault()
    onChangeFilters({ awb: awbDraft.trim() || undefined })
  }

  function clearAll() {
    setAwbDraft('')
    onClearFilters()
  }

  return (
    <section className="list-pane" aria-label="Conversation inbox">
      <div className="list-header">
        <div className="list-title-row">
          <h2 className="pane-title">{queueLabels[queue]}</h2>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            aria-label={filtersOpen ? 'Hide filters' : hasActiveFilter ? 'Filters (active)' : 'Filters'}
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen(open => !open)}
          >
            <Icon name="filters" />
            {filtersOpen ? 'Hide' : hasActiveFilter ? 'Filtered' : 'Filters'}
          </button>
        </div>

        <form className="awb-search" onSubmit={applyAwb}>
          <label htmlFor="awb-search-input" className="sr-only">Search by exact AWB</label>
          <input
            id="awb-search-input"
            type="search"
            placeholder="Exact AWB…"
            value={awbDraft}
            autoComplete="off"
            spellCheck={false}
            onChange={e => setAwbDraft(e.target.value)}
          />
          <button type="submit" className="btn btn-secondary btn-xs">Find</button>
        </form>

        {filtersOpen && (
          <div className="filter-grid">
            <label className="filter-field">
              <span>Brand</span>
              <select
                value={filters.brand ?? ''}
                onChange={e => onChangeFilters({ brand: e.target.value || undefined })}
              >
                <option value="">All brands</option>
                {brands.map(brand => <option key={brand} value={brand}>{brand}</option>)}
              </select>
            </label>
            <label className="filter-field">
              <span>Reason</span>
              <select
                value={filters.reason ?? ''}
                onChange={e => onChangeFilters({ reason: (e.target.value || '') as OpsReason | '' })}
              >
                <option value="">All reasons</option>
                {opsReasons.map(r => <option key={r} value={r}>{reasonLabels[r] ?? r}</option>)}
              </select>
            </label>
            <label className="filter-field">
              <span>State</span>
              <select
                value={filters.state ?? ''}
                onChange={e => onChangeFilters({ state: (e.target.value || '') as OpsState | '' })}
              >
                <option value="">All states</option>
                {opsStates.map(s => <option key={s} value={s}>{stateLabels[s]}</option>)}
              </select>
            </label>
            <label className="filter-field">
              <span>Language</span>
              <select
                value={filters.language ?? ''}
                onChange={e => onChangeFilters({ language: (e.target.value || '') as OpsLanguageFilter | '' })}
              >
                <option value="">All languages</option>
                {opsLanguageFilters.map(lang => (
                  <option key={lang} value={lang}>
                    {lang === 'missing' ? 'Missing preference' : languageLabels[lang as OpsLanguage]}
                  </option>
                ))}
              </select>
            </label>
            <label className="filter-field">
              <span>Owner</span>
              <select
                value={filters.owner ?? ''}
                onChange={e => onChangeFilters({ owner: (e.target.value || '') as OpsOwnerFilter | '' })}
              >
                <option value="">Any owner</option>
                {opsOwnerFilters.map(owner => (
                  <option key={owner} value={owner}>
                    {owner === 'bot' ? 'Bot'
                      : owner === 'human' ? 'Any human'
                        : owner === 'human_unassigned' ? 'Unassigned handoff'
                          : owner === 'human_assigned' ? 'Assigned human'
                            : 'Mine'}
                  </option>
                ))}
              </select>
            </label>
            {hasActiveFilter && (
              <button type="button" className="btn btn-secondary btn-xs clear-filters-btn" onClick={clearAll}>
                Clear filters
              </button>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="pane-banner banner banner-danger" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-secondary btn-xs" onClick={onRetry}>Retry</button>
        </div>
      )}

      <div className="list-scroll">
        {loading && items.length === 0 ? (
          <div className="empty-state" role="status">Loading conversations…</div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <p>{hasActiveFilter ? 'No conversations match the current search or filters.' : 'No conversations in this queue.'}</p>
            {hasActiveFilter && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={clearAll}>
                Clear filters
              </button>
            )}
          </div>
        ) : (
          items.map(item => {
            const active = item.conversation_id === selectedId
            const langLabel = item.language ? languageLabels[item.language] : 'Language unset'
            const status = conversationStatusBadge(item)
            const showReviewTag = item.needs_review && status.label !== 'Needs review'
            return (
              <button
                key={item.conversation_id}
                type="button"
                className={`conv-row ${active ? 'is-selected' : ''}`}
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelectConversation(item.conversation_id)}
              >
                <div className="conv-row-top">
                  <span className="conv-awb">{item.awb}</span>
                  <span className="conv-age">{formatWaitingAge(item.last_activity_at)}</span>
                </div>
                <div className="conv-row-mid">
                  <span className="conv-brand">{item.brand || 'Unknown brand'}</span>
                  <span className="conv-sep">·</span>
                  <span>{reasonLabels[item.reason_code] ?? item.reason_code}</span>
                </div>
                <div className="conv-row-tags">
                  <StatusBadge label={status.label} tone={status.tone} />
                  {showReviewTag && <StatusBadge label="Review" tone="warning" />}
                  <StatusBadge label={ownerLabel(item)} tone={item.owned_by_me ? 'positive' : item.owner_kind === 'unassigned_human' ? 'warning' : 'neutral'} />
                  <span className="meta-chip">{langLabel}</span>
                </div>
              </button>
            )
          })
        )}

        {hasMore && (
          <div className="load-more-wrap">
            <button
              type="button"
              className="btn btn-secondary btn-sm btn-block"
              disabled={loadingMore}
              onClick={onLoadMore}
            >
              {loadingMore ? 'Loading more…' : 'Load more'}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
