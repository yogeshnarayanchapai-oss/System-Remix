import { useState } from 'react';
import { History } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { formatNPR, formatUSD } from '@/lib/format';
import {
  useEditedRecords,
  useEditHistory,
  type EditHistoryChange,
  type EditHistoryEntry,
  type EditRecordRef,
} from '@/hooks/useEditHistory';

const NEPAL_TIME_ZONE = 'Asia/Kathmandu';
const MASK = '••••••';

const FIELD_LABELS: Record<string, string> = {
  txn_date: 'Date',
  entry_date: 'Date',
  txn_type: 'Type',
  entry_type: 'Type',
  party_id: 'Party',
  paypal_account_id: 'Wallet',
  paypal_email_id: 'Email',
  nepali_account_id: 'Account',
  amount: 'Amount (USD)',
  amount_npr: 'Amount',
  total: 'NPR Total',
  rate: 'Rate',
  remark: 'Remark',
  reference_id: 'Reference',
};
const AMOUNT_FIELDS = new Set(['amount', 'amount_npr', 'total', 'rate']);

/** "13 Dec 2026, 2:23 PM" in Nepal time. */
export function formatNepalDateTime(value: string | Date): string {
  const date = new Date(value);
  const day = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: NEPAL_TIME_ZONE,
  }).format(date);
  const time = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: NEPAL_TIME_ZONE,
  }).format(date);
  return `${day}, ${time}`;
}

function formatCalendarDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return String(value ?? '—');
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(`${value}T00:00:00Z`));
}

function formatValue(change: EditHistoryChange, side: 'old' | 'new', maskAmounts: boolean): string {
  const value = change[side];
  const label = side === 'old' ? change.old_label : change.new_label;
  if (AMOUNT_FIELDS.has(change.field)) {
    if (value === null || value === undefined) return '—';
    if (maskAmounts) return MASK;
    const number = Number(value);
    if (!Number.isFinite(number)) return String(value);
    if (change.field === 'amount') return formatUSD(number);
    if (change.field === 'rate') return number.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    return formatNPR(number);
  }
  switch (change.field) {
    case 'txn_date':
    case 'entry_date':
      return formatCalendarDate(value);
    case 'txn_type':
    case 'entry_type':
      return value === 'INCOMING' ? 'Incoming' : value === 'OUTGOING' ? 'Outgoing' : String(value ?? '—');
    case 'party_id':
    case 'paypal_account_id':
    case 'paypal_email_id':
    case 'nepali_account_id':
      return value ? label || 'Unknown' : 'None';
    default:
      return value === null || value === undefined || value === '' ? "''" : `'${String(value)}'`;
  }
}

export function formatEditHistoryLine(entry: EditHistoryEntry, maskAmounts = false): string {
  const changes = (entry.changes || [])
    .map((change) => `${FIELD_LABELS[change.field] ?? change.field} ${formatValue(change, 'old', maskAmounts)} → ${formatValue(change, 'new', maskAmounts)}`)
    .join('; ');
  return `${formatNepalDateTime(entry.edited_at)} — by ${entry.edited_by_email}: ${changes}`;
}

interface EditedBadgeProps {
  /** The record itself plus any record it is linked to (e.g. a party row and its transaction). */
  records: EditRecordRef[];
  /** Hide amounts in the history when the row's amounts are hidden. */
  maskAmounts?: boolean;
}

export function EditedBadge({ records, maskAmounts = false }: EditedBadgeProps) {
  const [open, setOpen] = useState(false);
  const { isEdited } = useEditedRecords();
  const { data: entries, isLoading, isError } = useEditHistory(records, open);

  if (!records.length || !isEdited(records)) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          onClick={(event) => event.stopPropagation()}
          className="ml-1.5 inline-flex items-center gap-0.5 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-800 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-300"
          title="Show edit history"
        >
          <History className="h-2.5 w-2.5" />
          Edited
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(28rem,90vw)] p-3"
        onClick={(event) => event.stopPropagation()}
      >
        <p className="mb-2 text-xs font-semibold">Edit history</p>
        {isLoading ? (
          <div className="space-y-2"><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-3/4" /></div>
        ) : isError ? (
          <p className="text-xs text-destructive">Could not load edit history.</p>
        ) : !entries?.length ? (
          <p className="text-xs text-muted-foreground">No edits recorded.</p>
        ) : (
          <ul className="max-h-64 space-y-2 overflow-auto text-xs">
            {entries.map((entry) => (
              <li key={entry.id} className="border-b border-border pb-2 last:border-0 last:pb-0">
                {formatEditHistoryLine(entry, maskAmounts)}
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
