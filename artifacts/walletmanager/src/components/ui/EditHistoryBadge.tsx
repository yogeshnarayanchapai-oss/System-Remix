import { Badge } from '@/components/ui/badge';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { EditHistoryRecord } from '@/hooks/useEditHistory';
import { formatNPR, formatUSD, formatDate } from '@/lib/format';

interface EditHistoryBadgeProps {
  records: EditHistoryRecord[];
}

const fieldLabels: Record<string, string> = {
  txn_date: 'Date',
  entry_date: 'Date',
  txn_type: 'Type',
  entry_type: 'Type',
  party_id: 'Party',
  paypal_account_id: 'Wallet',
  paypal_email_id: 'Email',
  amount: 'Amount (USD)',
  rate: 'Rate',
  total: 'Amount (NPR)',
  amount_npr: 'Amount (NPR)',
  remark: 'Remark',
  reference_id: 'Reference',
  nepali_account_id: 'NPR account',
};

function displayValue(field: string, value: unknown): string {
  if (value == null || value === '') return '—';
  if (field === 'amount') return formatUSD(Number(value));
  if (field === 'total' || field === 'amount_npr') return formatNPR(Number(value));
  if (field === 'txn_date' || field === 'entry_date') return formatDate(String(value));
  if (field === 'rate') return Number(value).toFixed(2);
  if (field === 'remark') return `'${String(value)}'`;
  return String(value);
}

function editedAtInNepal(value: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kathmandu',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(value));
}

export function EditHistoryBadge({ records }: EditHistoryBadgeProps) {
  if (!records.length) return null;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="inline-flex align-middle" aria-label={`Show ${records.length} edit history records`}>
          <Badge variant="outline" className="h-5 cursor-pointer px-1.5 text-[10px] font-medium">
            Edited
          </Badge>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-80 w-[min(26rem,calc(100vw-2rem))] overflow-y-auto p-3">
        <div className="space-y-3">
          <h4 className="text-sm font-semibold">Edit history</h4>
          {records.map((record) => {
            const details = Object.entries(record.changes || {}).map(([field, change]) =>
              `${fieldLabels[field] || field}: ${displayValue(field, change.old_value)} → ${displayValue(field, change.new_value)}`,
            );
            return (
              <div key={record.id} className="border-t pt-2 text-xs">
                <p className="font-medium">
                  {editedAtInNepal(record.edited_at)} — by {record.editor_name}
                </p>
                <p className="mt-1 text-muted-foreground">{details.join('; ')}</p>
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
