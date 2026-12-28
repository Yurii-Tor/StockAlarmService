import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { isRecoverableAlphaSplitsResponseRejection } from '../../../packages/shared/src/index';
import { ApiError, api } from '../api/client';
import type { ItemDetail, PriceRule, PriceRuleInput, PriceRulesResponse } from '../api/types';
import { normalizeDecimalInput } from '../lib/decimal-input';

type ChannelMode = 'inherit' | 'custom' | 'silent';

function channelsFor(mode: ChannelMode, channels: string[]): string[] | null {
  return mode === 'inherit' ? null : mode === 'silent' ? [] : channels;
}

function priceLabel(rule: PriceRule): string {
  return `${rule.direction === 'upper' ? 'High at or above' : 'Low at or below'} ${rule.threshold} ${rule.currency}`;
}

function providerLabel(provider: string | null, feed?: string | null, basis?: string | null): string {
  if (!provider) return 'Unavailable';
  const names: Record<string, string> = {
    'alpha-vantage': 'Alpha Vantage',
    alpaca: 'Alpaca',
    twelvedata: 'Twelve Data',
  };
  const name = names[provider] ?? provider;
  const selectedFeed = feed && feed !== 'unknown' ? feed.toUpperCase() : provider === 'alpaca' ? 'SIP' : null;
  const selectedBasis = basis && basis !== 'unknown' ? basis : null;
  return `${name}${selectedFeed ? ` · ${selectedFeed}` : ''}${selectedBasis ? ` (${selectedBasis})` : ''}`;
}

function localDateTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp);
}

const LEGACY_ALPHA_ACCESS_BLOCK = 'Alpha Vantage rejected the configured key or endpoint entitlement.';

export function PriceRules({
  item,
  strategySaved,
  onEditStrategy,
}: {
  item: ItemDetail;
  strategySaved: boolean;
  onEditStrategy: () => void;
}) {
  const [data, setData] = useState<PriceRulesResponse | null>(null);
  const [direction, setDirection] = useState<'upper' | 'lower'>('upper');
  const [threshold, setThreshold] = useState('');
  const [thresholdError, setThresholdError] = useState<string | null>(null);
  const [channelMode, setChannelMode] = useState<ChannelMode>('inherit');
  const [channels, setChannels] = useState<string[]>(['in_app']);
  const [editing, setEditing] = useState<PriceRule | null>(null);
  const [rearming, setRearming] = useState(false);
  const [rebindToCurrent, setRebindToCurrent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const createAttempt = useRef<{ signature: string; key: string } | null>(null);
  const retryAttempts = useRef(new Map<string, string>());
  const [retryConfirmationRuleId, setRetryConfirmationRuleId] = useState<string | null>(null);
  const [retryingRuleId, setRetryingRuleId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setUnavailable(false);
      setData(null);
      setData(await api.priceRules(item.id));
    } catch (e) {
      if (e instanceof ApiError && e.code === 'price_feature_unavailable') {
        setNotice(null);
        setEditing(null);
        setRearming(false);
        setUnavailable(true);
        return;
      }
      setError(e instanceof Error ? e.message : 'Could not load price conditions');
    }
  }, [item.id]);

  useEffect(() => { void load(); }, [load]);

  function beginEdit(rule: PriceRule, rearm = false) {
    setEditing(rule);
    setRearming(rearm);
    setRebindToCurrent(false);
    setDirection(rule.direction);
    setThreshold(rule.threshold);
    setThresholdError(null);
    if (rule.channels === null) {
      setChannelMode('inherit');
      setChannels(['in_app']);
    } else if (rule.channels.length === 0) {
      setChannelMode('silent');
      setChannels([]);
    } else {
      setChannelMode('custom');
      setChannels(rule.channels);
    }
    setError(null);
    setNotice(null);
  }

  function clearForm() {
    setEditing(null);
    setRearming(false);
    setRebindToCurrent(false);
    setDirection('upper');
    setThreshold('');
    setThresholdError(null);
    setChannelMode('inherit');
    setChannels(['in_app']);
    createAttempt.current = null;
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || retryingRuleId !== null || !item.thesis || !strategySaved) return;
    const normalizedThreshold = normalizeDecimalInput(threshold, {
      positive: true,
      maxIntegerDigits: 24,
      maxFractionDigits: 12,
    });
    if (!normalizedThreshold.ok) {
      setThresholdError(normalizedThreshold.error);
      return;
    }
    setThresholdError(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    const body: PriceRuleInput = {
      direction,
      threshold: normalizedThreshold.value,
      currency: item.currency,
      versionId: editing && !rebindToCurrent ? editing.versionId : item.thesis.currentVersionId,
      channels: channelsFor(channelMode, [...channels].sort()),
    };
    try {
      if (editing) {
        const mutation = { ...body, revision: editing.revision };
        if (rearming) await api.rearmPriceRule(editing.id, mutation);
        else await api.updatePriceRule(editing.id, mutation);
        setNotice(rearming ? 'A new one-shot revision was armed.' : 'Price condition updated with a new eligible-session start.');
      } else {
        const signature = JSON.stringify({ itemId: item.id, ...body });
        const attempt = createAttempt.current?.signature === signature
          ? createAttempt.current
          : { signature, key: crypto.randomUUID() };
        createAttempt.current = attempt;
        await api.createPriceRule(item.id, body, attempt.key);
        setNotice('Price condition saved.');
      }
      clearForm();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save this price condition');
    } finally {
      setBusy(false);
    }
  }

  async function disable(rule: PriceRule) {
    if (busy || retryingRuleId !== null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.disablePriceRule(rule.id, rule.revision);
      setNotice('Price condition disabled.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not disable this price condition');
    } finally {
      setBusy(false);
    }
  }

  async function retryBlockedRule(rule: PriceRule) {
    if (busy || retryingRuleId !== null) return;
    const attemptKey = `${rule.id}:${rule.revision}`;
    let requestId = retryAttempts.current.get(attemptKey);
    if (!requestId) {
      requestId = crypto.randomUUID();
      retryAttempts.current.set(attemptKey, requestId);
    }

    setRetryingRuleId(rule.id);
    setError(null);
    setNotice(null);
    try {
      const result = await api.retryBlockedPriceRule(rule.id, rule.revision, requestId);
      retryAttempts.current.delete(attemptKey);
      setRetryConfirmationRuleId(null);
      const otherRules = Math.max(0, result.affectedRuleCount - 1);
      setNotice(otherRules > 0
        ? `One technical retry was queued for this condition and ${otherRules} other blocked condition${otherRules === 1 ? '' : 's'} sharing the same listing.`
        : 'One technical retry was queued for this condition.');
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        retryAttempts.current.delete(attemptKey);
        setRetryConfirmationRuleId(null);
        setError(null);
        await load();
        setNotice('This condition changed. Its current state was refreshed; review it and confirm again before retrying.');
      } else {
        setError(e instanceof Error ? e.message : 'Could not queue a retry for this price condition');
      }
    } finally {
      setRetryingRuleId(null);
    }
  }

  return (
    <section data-testid="price-rules" className="space-y-4 border-t border-(--color-border-subtle) pt-5">
      <div>
        <h2 className="text-sm font-medium">Daily price conditions</h2>
        <p className="mt-1 text-xs text-(--color-ink-muted)">
          Compares completed regular-session daily highs or lows. It does not report an exact crossing time or place a trade.
        </p>
      </div>

      {error ? <p role="alert" className="break-words text-xs text-red-600 dark:text-red-400">{error}</p> : null}
      {unavailable ? <p data-testid="price-feature-unavailable" role="status" className="rounded-lg border border-dashed border-(--color-border-subtle) p-3 text-xs text-(--color-ink-muted)">Daily price alerts are not active yet.</p> : null}
      {notice ? <p role="status" className="break-words text-xs text-green-700 dark:text-green-400">{notice}</p> : null}
      {data?.simulation ? <p className="rounded-lg bg-amber-100 p-3 text-xs text-amber-900 dark:bg-amber-900/30 dark:text-amber-100">Simulation data — these results are fixtures, not live prices.</p> : null}
      {data?.supported ? (
        <p data-testid="price-provider-selection" className="text-[11px] text-(--color-ink-muted)">
          Primary source: {providerLabel(data.provider)}.
          {data.fallbackProvider ? ` Fallback source: ${providerLabel(data.fallbackProvider)}.` : ''}
        </p>
      ) : null}
      {data?.fallbackBlockedReason ? <p data-testid="price-fallback-block" className="rounded-lg border border-dashed border-(--color-border-subtle) p-3 text-xs text-(--color-ink-muted)">Fallback is not available: {data.fallbackBlockedReason}</p> : null}
      {data?.blockedReason ? <p data-testid="price-provider-block" className="rounded-lg border border-dashed border-(--color-border-subtle) p-3 text-xs text-(--color-ink-muted)">Price monitoring is not active: {data.blockedReason}</p> : null}

      {data && !data.supported ? (
        <p className="rounded-lg border border-dashed border-(--color-border-subtle) p-3 text-xs text-(--color-ink-muted)">{data.unsupportedReason}</p>
      ) : null}
      {data?.supported && data.calendar ? (
        <p className="text-[11px] text-(--color-ink-muted)">
          {data.calendar.regularSession} First eligible session if saved now: {data.calendar.firstEligibleSession ?? 'not covered'}. Calendar: {data.calendar.supportedFrom}–{data.calendar.supportedThrough}.
        </p>
      ) : null}

      {data?.supported && (!item.thesis || !strategySaved) ? (
        <p className="rounded-lg border border-dashed border-(--color-border-subtle) p-3 text-xs text-(--color-ink-muted)">
          {!item.thesis ? 'Save a strategy version before creating a price condition.' : 'Save your current strategy edits as a new version before pinning them to a price condition.'}
          <button type="button" onClick={onEditStrategy} className="ml-2 min-h-9 underline">Edit strategy</button>
        </p>
      ) : null}

      {data?.supported && item.thesis && strategySaved ? (
        <form onSubmit={(event) => void save(event)} className="space-y-3 rounded-xl border border-(--color-border-subtle) p-3">
          <h3 className="text-xs font-medium">{editing ? (rearming ? 'Rearm as a new revision' : 'Edit price condition') : 'Add a one-shot condition'}</h3>
          {editing ? (
            <div className="space-y-1 text-[11px] text-(--color-ink-muted)">
              <p>{rebindToCurrent
                ? `This new revision will use current saved strategy version ${item.thesis.currentVersionNo}.`
                : `This new revision stays linked to strategy version ${editing.versionNo}.`}</p>
              {editing.versionId !== item.thesis.currentVersionId ? (
                <label className="flex min-h-8 items-center gap-2 text-xs">
                  <input data-testid="rebind-price-strategy" type="checkbox" checked={rebindToCurrent} onChange={(event) => setRebindToCurrent(event.target.checked)} />
                  Rebind this condition to current saved strategy version {item.thesis.currentVersionNo}
                </label>
              ) : null}
              <p>New sessions become eligible from {data.calendar.firstEligibleSession ?? 'the next covered session'}.</p>
            </div>
          ) : (
            <p className="text-[11px] text-(--color-ink-muted)">
              Pins current saved strategy version {item.thesis.currentVersionNo}. New sessions become eligible from {data.calendar.firstEligibleSession ?? 'the next covered session'}.
            </p>
          )}
          <label className="block text-xs">Condition
            <select value={direction} onChange={(event) => setDirection(event.target.value as 'upper' | 'lower')} className="mt-1 w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm">
              <option value="upper">Daily high at or above</option>
              <option value="lower">Daily low at or below</option>
            </select>
          </label>
          <label className="block text-xs">Threshold ({item.currency})
            <input aria-label={`Threshold in ${item.currency}`} data-testid="price-threshold" inputMode="decimal" required value={threshold} aria-invalid={Boolean(thresholdError)} aria-describedby={thresholdError ? 'price-threshold-error price-threshold-help' : 'price-threshold-help'} onChange={(event) => { setThreshold(event.target.value); setThresholdError(null); }} className="mt-1 w-full min-w-0 rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm" placeholder="e.g. 125.50" />
            <span id="price-threshold-help" className="mt-1 block text-[11px] text-(--color-ink-muted)">Use a comma or dot for decimals. A single separator always means decimals; up to 24 whole and 12 fractional digits.</span>
            {thresholdError ? <span id="price-threshold-error" role="alert" className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{thresholdError}</span> : null}
          </label>
          <fieldset className="space-y-2">
            <legend className="text-xs font-medium">Notifications</legend>
            <p className="text-xs text-(--color-ink-muted)">
              These channels also warn you if price checks stop or repeatedly fail.
            </p>
            <label className="flex min-h-8 items-center gap-2 text-xs"><input type="radio" name="price-channel-mode" checked={channelMode === 'inherit'} onChange={() => setChannelMode('inherit')} />Use account price-alert defaults</label>
            <label className="flex min-h-8 items-center gap-2 text-xs"><input type="radio" name="price-channel-mode" checked={channelMode === 'custom'} onChange={() => setChannelMode('custom')} />Choose channels</label>
            {channelMode === 'custom' ? (
              <div className="ml-6 flex flex-wrap gap-x-4 gap-y-1">
                {(['push', 'in_app', 'email'] as const).map((channel) => (
                  <label key={channel} className="flex min-h-8 items-center gap-2 text-xs">
                    <input type="checkbox" checked={channels.includes(channel)} onChange={(event) => setChannels((current) => event.target.checked ? [...new Set([...current, channel])] : current.filter((value) => value !== channel))} />
                    {channel === 'push' ? 'Push (OS notification)' : channel === 'in_app' ? 'In app' : 'Email'}
                  </label>
                ))}
              </div>
            ) : null}
            <label className="flex min-h-8 items-center gap-2 text-xs"><input type="radio" name="price-channel-mode" checked={channelMode === 'silent'} onChange={() => setChannelMode('silent')} />Silent</label>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={busy || retryingRuleId !== null || !threshold.trim()} className="min-h-10 rounded-lg bg-(--color-accent) px-4 py-2 text-xs font-semibold text-white disabled:opacity-40">{busy ? 'Saving…' : editing ? (rearming ? 'Rearm condition' : 'Save new revision') : 'Save condition'}</button>
            {editing ? <button type="button" disabled={busy || retryingRuleId !== null} onClick={clearForm} className="min-h-10 px-2 text-xs underline">Cancel</button> : null}
          </div>
        </form>
      ) : null}

      {data?.rules.length ? (
        <ul className="space-y-2">
          {data.rules.map((rule) => {
            const canRetryBlockedAlphaRule = data.supported && !data.simulation && !rule.simulation &&
              data.provider === 'alpha-vantage' && rule.provider === 'alpha-vantage' &&
              rule.state === 'blocked' && (
                rule.blockedReason === LEGACY_ALPHA_ACCESS_BLOCK ||
                isRecoverableAlphaSplitsResponseRejection({
                  provider: rule.provider,
                  blockedReason: rule.blockedReason,
                  errorCode: rule.providerErrorCode,
                  errorSummary: rule.providerErrorSummary,
                })
              );
            const retryConfirmationOpen = retryConfirmationRuleId === rule.id && canRetryBlockedAlphaRule;
            const mutationPending = busy || retryingRuleId !== null;
            return (
              <li key={rule.id} className="min-w-0 rounded-xl border border-(--color-border-subtle) p-3">
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 break-words">
                  <p className="text-sm font-medium">{priceLabel(rule)}</p>
                  <p className="mt-1 text-[11px] text-(--color-ink-muted)">Version {rule.versionNo} · eligible from {rule.firstSessionDate} · {rule.state}{rule.simulation ? ' · simulation' : ''}</p>
                  {rule.provider ? <p data-testid="active-price-provider" className="mt-1 text-[11px] text-(--color-ink-muted)">Saved primary provider: {providerLabel(rule.provider)}</p> : null}
                  {rule.providerNextCheckAt !== null && rule.providerWorkStatus === 'active' ? <p className="mt-1 text-[11px] text-(--color-ink-muted)">Next scheduled check: {localDateTime(rule.providerNextCheckAt)}.</p> : null}
                  {rule.providerErrorSummary ? <p data-testid="price-provider-status" className="mt-1 break-words text-[11px] text-amber-700 dark:text-amber-300">{rule.providerErrorSummary}</p> : null}
                  {rule.lastCheckedSessionDate ? <p className="mt-1 text-[11px] text-(--color-ink-muted)">Last successfully checked: {rule.lastCheckedSessionDate}</p> : null}
                  {rule.gapFrom ? <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">Coverage gap begins {rule.gapFrom}.</p> : null}
                  {rule.blockedReason ? <p className="mt-1 break-words text-[11px] text-amber-700 dark:text-amber-300">{rule.blockedReason}</p> : null}
                </div>
                <div className="flex shrink-0 flex-wrap gap-3">
                  {canRetryBlockedAlphaRule && !retryConfirmationOpen ? (
                    <button
                      type="button"
                      data-testid="retry-price-check"
                      disabled={mutationPending}
                      onClick={() => { setRetryConfirmationRuleId(rule.id); setError(null); setNotice(null); }}
                      className="min-h-9 px-1 text-xs underline disabled:opacity-40"
                    >Retry price check</button>
                  ) : null}
                  {['active', 'blocked'].includes(rule.state) ? <button type="button" disabled={mutationPending} onClick={() => beginEdit(rule)} className="min-h-9 px-1 text-xs underline disabled:opacity-40">Edit</button> : null}
                  {['active', 'blocked'].includes(rule.state) ? <button type="button" disabled={mutationPending} onClick={() => void disable(rule)} className="min-h-9 px-1 text-xs text-red-600 underline disabled:opacity-40 dark:text-red-400">Disable</button> : null}
                  {['disabled', 'triggered', 'paused', 'blocked'].includes(rule.state) ? <button type="button" disabled={mutationPending || !item.thesis || !strategySaved} onClick={() => beginEdit(rule, true)} className="min-h-9 px-1 text-xs underline disabled:opacity-40">Rearm</button> : null}
                </div>
              </div>
              {retryConfirmationOpen ? (
                <div data-testid="price-retry-confirmation" className="mt-3 space-y-2 rounded-lg border border-amber-500/40 bg-amber-50 p-3 text-xs text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
                  <p>Provider readiness is unknown. Confirming requests one technical retry; normal provider pacing or cooldown may delay it. The original eligible date and strategy version {rule.versionNo} stay unchanged. If the daily condition matches, its selected notifications may be created. Other blocked Alpha conditions for this listing in your account resume too.</p>
                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      data-testid="confirm-price-retry"
                      disabled={mutationPending}
                      onClick={() => void retryBlockedRule(rule)}
                      className="min-h-9 rounded-lg bg-amber-700 px-3 font-semibold text-white disabled:opacity-40 dark:bg-amber-200 dark:text-amber-950"
                    >{retryingRuleId === rule.id ? 'Requesting retry…' : 'Confirm one retry'}</button>
                    <button
                      type="button"
                      disabled={retryingRuleId !== null}
                      onClick={() => setRetryConfirmationRuleId(null)}
                      className="min-h-9 px-2 underline disabled:opacity-40"
                    >Cancel</button>
                  </div>
                </div>
              ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {data?.gaps.length ? (
        <section className="space-y-2">
          <h3 className="text-xs font-medium">Coverage history</h3>
          <ul className="space-y-1 text-[11px] text-(--color-ink-muted)">
            {data.gaps.map((gap) => <li key={gap.sessionDate} className="break-words">{gap.sessionDate} · {gap.state} · {gap.reason}</li>)}
          </ul>
        </section>
      ) : null}

      {data?.events.length ? (
        <section className="space-y-2">
          <h3 className="text-xs font-medium">Observed events</h3>
          <ul className="space-y-2">
            {data.events.map((event) => (
              <li key={event.id}>
                <Link to={`/price-events/${encodeURIComponent(event.id)}`} className="block min-w-0 break-words rounded-lg border border-(--color-border-subtle) p-3 text-xs underline">
                  {event.sessionDate} · {providerLabel(event.provider, event.providerFeed, event.priceBasis)} · version {event.versionNo} · observed high {event.observedHigh} / low {event.observedLow} {event.currency}{event.simulation ? ' · simulation' : ''}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
