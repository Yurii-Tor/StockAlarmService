import { useEffect, useRef, useState } from 'react';
import type { CreateItemBody, DraftResponse } from '../api/types';
import { FreshnessBadge, PriceLine, QuoteProvenance } from './FreshnessBadge';
import { instrumentSubtitle } from '../lib/format';
import { decimalValuesEqual, normalizeDecimalInput } from '../lib/decimal-input';
import { localDateTimeInputForInstant, resolveLocalDateTime } from '../lib/zoned-date-time';
import { MAX_THESIS_LENGTH } from '@stockalarm/shared';

/**
 * The quick-add form (§C.1).
 *
 * Order is taken from the spec rather than chosen: selected asset card,
 * intent selector, conditional purchase section, decision summary, save.
 *
 * The governing rule is §A -- the user supplies only what the system cannot
 * know. Everything here arrives prefilled from the draft API, and every
 * purchase field stays editable because a broker fill legitimately differs
 * from a market quote (§C.1 item 3).
 */

export interface DraftFormProps {
  draft: DraftResponse;
  intent: 'watching' | 'open';
  onIntentChange: (intent: 'watching' | 'open') => void;
  onRefreshQuote: () => void;
  refreshing: boolean;
  onSave: (body: CreateItemBody) => void;
  saving: boolean;
  /** Server-side validation failures, keyed by field path. */
  fieldErrors?: Record<string, string>;
  saveError?: string | null;
}

function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-(--color-ink-muted)">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] text-(--color-ink-muted)">{hint}</span> : null}
    </label>
  );
}

const inputClass =
  'w-full rounded-lg border border-(--color-border-subtle) bg-(--color-surface-raised) px-3 py-2 text-sm outline-none focus:border-(--color-accent)';

export function DraftForm({
  draft,
  intent,
  onIntentChange,
  onRefreshQuote,
  refreshing,
  onSave,
  saving,
  fieldErrors = {},
  saveError = null,
}: DraftFormProps) {
  const item = draft.investmentItemDraft;
  const lot = draft.lotDraft;

  // Local edits start from the server's proposal. Everything is editable
  // except what identifies the instrument -- changing that means picking a
  // different listing (§B.2 editability table).
  const [quantity, setQuantity] = useState('');
  const [entryPrice, setEntryPrice] = useState(lot?.entryPrice ?? '');
  const [fees, setFees] = useState(lot?.fees ?? '0');
  const [broker, setBroker] = useState(lot?.brokerName ?? '');
  const [boughtAt, setBoughtAt] = useState(() =>
    lot ? localDateTimeInputForInstant(lot.boughtAt, item.timezone) : '',
  );
  const [thesis, setThesis] = useState('');
  const [showFormErrors, setShowFormErrors] = useState(false);
  const [dateNotice, setDateNotice] = useState<string | null>(null);
  const touchedLotFields = useRef({ entryPrice: false, fees: false, broker: false, boughtAt: false });

  // Intent and quote refreshes update the server proposal without unmounting
  // this form. Refresh an untouched field's default while retaining edits.
  useEffect(() => {
    if (!touchedLotFields.current.entryPrice) setEntryPrice(lot?.entryPrice ?? '');
    if (!touchedLotFields.current.fees) setFees(lot?.fees ?? '0');
    if (!touchedLotFields.current.broker) setBroker(lot?.brokerName ?? '');
    if (lot && !touchedLotFields.current.boughtAt) {
      setBoughtAt(localDateTimeInputForInstant(lot.boughtAt, item.timezone));
    }
  }, [item.timezone, lot?.boughtAt, lot?.entryPrice, lot?.fees, lot?.brokerName]);

  const quantityMissing = intent === 'open' && quantity.trim() === '';
  const priceMissing = intent === 'open' && entryPrice.trim() === '';
  const quantityResult = normalizeDecimalInput(quantity, { positive: true });
  const entryPriceResult = normalizeDecimalInput(entryPrice);
  const feesResult = normalizeDecimalInput(fees.trim() ? fees : '0');
  const quantityError = fieldErrors['lot.quantity'] ??
    (showFormErrors && !quantityMissing && !quantityResult.ok ? quantityResult.error : undefined);
  const entryPriceError = fieldErrors['lot.entryPrice'] ??
    (showFormErrors && !priceMissing && !entryPriceResult.ok ? entryPriceResult.error : undefined);
  const feesError = fieldErrors['lot.fees'] ??
    (showFormErrors && !feesResult.ok ? feesResult.error : undefined);
  let localBoughtAtError: string | undefined;
  if (showFormErrors) {
    if (!boughtAt.trim()) {
      localBoughtAtError = 'Choose a purchase date and time.';
    } else {
      try {
        resolveLocalDateTime(boughtAt, item.timezone);
      } catch {
        localBoughtAtError = 'Enter a valid purchase date and time.';
      }
    }
  }
  const boughtAtError = fieldErrors['lot.boughtAt'] ?? localBoughtAtError;

  function saveDraft() {
    setShowFormErrors(true);
    if (intent === 'open') {
      let resolvedPurchase: ReturnType<typeof resolveLocalDateTime> | null = null;
      try {
        if (boughtAt.trim()) resolvedPurchase = resolveLocalDateTime(boughtAt, item.timezone);
      } catch {
        // The native control supplies a plain local value. Keep validation at
        // this boundary in case a browser or stale draft supplies something else.
      }

      if (!quantityResult.ok || !entryPriceResult.ok || !feesResult.ok || !resolvedPurchase) return;

      if (resolvedPurchase.adjustedForGap) {
        setBoughtAt(resolvedPurchase.localDateTime);
        setDateNotice(`This time falls in a clock-change gap and was moved forward to ${resolvedPurchase.localDateTime.replace('T', ' ')} (${item.timezone}).`);
      } else {
        setDateNotice(null);
      }

      const normalizedPrice = entryPriceResult.value;
      onSave({
        instrumentRef: item.instrumentRef,
        intent,
        timezone: item.timezone,
        lot: {
          quantity: quantityResult.value,
          entryPrice: normalizedPrice,
          fees: feesResult.value,
          boughtAt: resolvedPurchase.epochMilliseconds,
          brokerName: broker.trim() || null,
          // Separator spelling does not change whether a quote-prefilled
          // value is still the same execution price.
          entryPriceSource:
            lot?.entryPriceSource === 'latest_quote' && lot.entryPrice !== null &&
            decimalValuesEqual(normalizedPrice, lot.entryPrice)
              ? lot.entryPriceSource
              : 'manual',
          quoteAsOf: lot?.quoteAsOf ? Date.parse(lot.quoteAsOf) : null,
        },
        ...(thesis.trim() ? { thesis: { body: thesis } } : {}),
      });
      return;
    }

    onSave({
      instrumentRef: item.instrumentRef,
      intent,
      timezone: item.timezone,
      ...(thesis.trim() ? { thesis: { body: thesis } } : {}),
    });
  }

  return (
    <div className="space-y-6">
      {/* 1. Selected asset card */}
      <section
        data-testid="asset-card"
        className="rounded-2xl border border-(--color-border-subtle) bg-(--color-surface-raised) p-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">
              {item.symbol} — {item.name}
            </h2>
            <p className="text-xs text-(--color-ink-muted)">
              {instrumentSubtitle(item.exchange, item.assetType, item.currency)}
            </p>
          </div>
          <FreshnessBadge quote={draft.quote} />
        </div>

        <div className="mt-3">
          <PriceLine quote={draft.quote} />
          <QuoteProvenance
            quote={draft.quote}
            exchange={item.exchange}
            timeZone={item.timezone}
          />
        </div>

        {draft.quote.price === null ? (
          <button
            type="button"
            onClick={onRefreshQuote}
            disabled={refreshing}
            data-testid="retry-quote"
            className="mt-3 rounded-lg border border-(--color-border-subtle) px-3 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            {refreshing ? 'Retrying…' : 'Retry price'}
          </button>
        ) : null}

        {!item.isMonitorable ? (
          <p className="mt-3 rounded-lg bg-(--color-ink-muted)/10 px-3 py-2 text-xs">
            Price alerts are unavailable for this asset — it cannot be monitored by the data
            provider. Reviews and journal notes work as normal.
          </p>
        ) : null}
      </section>

      {/* 2. Intent selector */}
      <section>
        <h3 className="mb-2 text-sm font-medium">Are you holding this?</h3>
        <div
          role="radiogroup"
          aria-label="Intent"
          className="grid grid-cols-2 gap-2"
          data-testid="intent-selector"
        >
          {(
            [
              ['watching', 'Watching'],
              ['open', 'I bought it'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={intent === value}
              data-testid={`intent-${value}`}
              onClick={() => onIntentChange(value)}
              className={`rounded-xl border px-4 py-3 text-sm font-medium ${
                intent === value
                  ? 'border-(--color-accent) bg-(--color-accent)/10'
                  : 'border-(--color-border-subtle) bg-(--color-surface-raised)'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* 3. Purchase section — only for "I bought it" */}
      {intent === 'open' && lot ? (
        <section data-testid="purchase-section" className="space-y-3">
          <h3 className="text-sm font-medium">Purchase</h3>

          <Field label="Quantity (required)" hint="Use a comma or dot for decimals. A single separator always means decimals.">
            <input
              data-testid="quantity"
              className={inputClass}
              inputMode="decimal"
              value={quantity}
              aria-required="true"
              aria-invalid={Boolean(quantityError)}
              aria-describedby={quantityError ? 'quantity-error' : undefined}
              onChange={(e) => setQuantity(e.target.value)}
              placeholder="How many?"
            />
            {quantityError ? <span id="quantity-error" role="alert" className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{quantityError}</span> : null}
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              label="Entry price"
              hint={
                `${lot.entryPriceSource === 'latest_quote'
                  ? 'Prefilled from the latest quote — correct it to your actual fill. '
                  : 'No quote was available, so enter what you paid. '}Use a comma or dot for decimals. A single separator always means decimals.`
              }
            >
              <input
                data-testid="entry-price"
                className={`${inputClass} tnum`}
                inputMode="decimal"
                value={entryPrice}
                aria-invalid={Boolean(entryPriceError)}
                aria-describedby={entryPriceError ? 'entry-price-error' : undefined}
                onChange={(e) => {
                  touchedLotFields.current.entryPrice = true;
                  setEntryPrice(e.target.value);
                }}
              />
              {entryPriceError ? <span id="entry-price-error" role="alert" className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{entryPriceError}</span> : null}
            </Field>

            <Field label="Fees" hint="Use a comma or dot for decimals. A single separator always means decimals.">
              <input
                data-testid="fees"
                className={`${inputClass} tnum`}
                inputMode="decimal"
                value={fees}
                aria-invalid={Boolean(feesError)}
                aria-describedby={feesError ? 'fees-error' : undefined}
                onChange={(e) => {
                  touchedLotFields.current.fees = true;
                  setFees(e.target.value);
                }}
              />
              {feesError ? <span id="fees-error" role="alert" className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{feesError}</span> : null}
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              label="Purchase date and time"
              hint={`Local time in ${item.timezone}. Clock-change gaps move forward; repeated times use the earlier instant.`}
            >
              <input
                data-testid="bought-at"
                type="datetime-local"
                step={60}
                required
                className={inputClass}
                value={boughtAt}
                aria-invalid={Boolean(boughtAtError)}
                aria-describedby={boughtAtError ? 'bought-at-error' : undefined}
                onChange={(e) => {
                  touchedLotFields.current.boughtAt = true;
                  setBoughtAt(e.target.value);
                  setDateNotice(null);
                }}
              />
              {boughtAtError ? <span id="bought-at-error" role="alert" className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{boughtAtError}</span> : null}
              {dateNotice ? <span role="status" className="mt-1 block text-[11px] text-(--color-ink-muted)">{dateNotice}</span> : null}
            </Field>
            <Field label="Broker">
              <input
                data-testid="broker"
                className={inputClass}
                value={broker}
                onChange={(e) => {
                  touchedLotFields.current.broker = true;
                  setBroker(e.target.value);
                }}
                placeholder="Optional"
              />
            </Field>
          </div>
        </section>
      ) : null}

      {/* 4. Decision summary */}
      <section className="space-y-3">
        <h3 className="text-sm font-medium">Why?</h3>
        <Field
          label="Thesis"
          hint={
            intent === 'open'
              ? 'Optional to save, but this is the thing you will want back in six months.'
              : 'Optional.'
          }
        >
          <textarea
            data-testid="thesis"
            className={`${inputClass} min-h-28`}
            value={thesis}
            onChange={(e) => setThesis(e.target.value)}
            placeholder="What do you expect, and what would prove you wrong?"
          />
          <span className={`mt-1 block text-[11px] ${thesis.length > MAX_THESIS_LENGTH ? 'text-red-600 dark:text-red-400' : 'text-(--color-ink-muted)'}`}>
            {thesis.length.toLocaleString()} / {MAX_THESIS_LENGTH.toLocaleString()} characters
          </span>
        </Field>

        {/* §D.1: creating an item must never require a review date or a
            notification. The default is no review planned (FR-070). */}
        <p className="rounded-lg bg-(--color-ink-muted)/8 px-3 py-2 text-xs text-(--color-ink-muted)">
          No review planned. You can add one later — reviews and notifications are entirely
          optional, and a review can be silent.
        </p>
      </section>

      {/* 5. Save */}
      <section>
        <button
          type="button"
          data-testid="save"
          disabled={quantityMissing || priceMissing || saving || thesis.length > MAX_THESIS_LENGTH}
          onClick={saveDraft}
          className="w-full rounded-xl bg-(--color-accent) px-4 py-3 text-sm font-semibold text-white disabled:opacity-40"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>

        {saveError ? (
          <p data-testid="save-error" className="mt-2 text-center text-xs text-red-600 dark:text-red-400">
            {saveError}
          </p>
        ) : null}
        {Object.entries(fieldErrors).filter(([field]) => !['lot.quantity', 'lot.entryPrice', 'lot.fees', 'lot.boughtAt'].includes(field)).map(([field, message]) => (
          <p key={field} className="mt-1 text-center text-xs text-red-600 dark:text-red-400">
            {message}
          </p>
        ))}
        {quantityMissing || priceMissing ? (
          <p data-testid="required-hint" className="mt-2 text-center text-xs text-(--color-ink-muted)">
            {quantityMissing && priceMissing
              ? 'Quantity and entry price are required.'
              : quantityMissing
                ? 'Quantity is required — everything else is filled in.'
                : 'Entry price is required because no quote was available.'}
          </p>
        ) : null}
        {thesis.length > MAX_THESIS_LENGTH ? (
          <p className="mt-2 text-center text-xs text-red-600 dark:text-red-400">
            Keep the strategy at or below {MAX_THESIS_LENGTH.toLocaleString()} characters.
          </p>
        ) : null}
      </section>
    </div>
  );
}
