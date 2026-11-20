import { useQuery } from '@tanstack/react-query';
import { supabase, withMaskedActivityRows } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';
import { startOfDay, endOfDay, subDays, startOfMonth, endOfMonth, subMonths, parseISO } from 'date-fns';

export interface NprTransfer {
  id: string;
  source_id: string;
  from_account_id: string | null;
  from_account_name: string;
  to_account_id: string | null;
  to_account_name: string;
  amount_npr: number | null;
  transfer_date: string;
  created_at: string;
  remark: string | null;
  can_view_amount?: boolean;
  is_orphaned?: boolean;
}

export type DatePreset = 'today' | 'last7' | 'last30' | 'thisMonth' | 'lastMonth' | 'custom';

interface UseNprTransfersParams {
  datePreset: DatePreset;
  customDateFrom?: string;
  customDateTo?: string;
  nepaliAccountId?: string;
  remarkSearch?: string;
}

function getDateRange(preset: DatePreset, customFrom?: string, customTo?: string) {
  const now = new Date();
  
  switch (preset) {
    case 'today':
      return { from: startOfDay(now), to: endOfDay(now) };
    case 'last7':
      return { from: startOfDay(subDays(now, 6)), to: endOfDay(now) };
    case 'last30':
      return { from: startOfDay(subDays(now, 29)), to: endOfDay(now) };
    case 'thisMonth':
      return { from: startOfMonth(now), to: endOfMonth(now) };
    case 'lastMonth':
      const lastMonth = subMonths(now, 1);
      return { from: startOfMonth(lastMonth), to: endOfMonth(lastMonth) };
    case 'custom':
      return {
        from: customFrom ? parseISO(customFrom) : startOfDay(subDays(now, 29)),
        to: customTo ? endOfDay(parseISO(customTo)) : endOfDay(now),
      };
    default:
      return { from: startOfDay(subDays(now, 6)), to: endOfDay(now) };
  }
}

export function useNprTransfers(params: UseNprTransfersParams) {
  const { user } = useAuth();
  const { datePreset, customDateFrom, customDateTo, nepaliAccountId, remarkSearch } = params;

  return useQuery({
    queryKey: ['npr-transfers', user?.id, 'with-source-id', datePreset, customDateFrom, customDateTo, nepaliAccountId, remarkSearch],
    queryFn: async () => {
      const { from, to } = getDateRange(datePreset, customDateFrom, customDateTo);
      const fromStr = from.toISOString().split('T')[0];
      const toStr = to.toISOString().split('T')[0];

      // Fetch all TRANSFER_OUT entries (represents the "from" side of transfers)
      let outQuery = withMaskedActivityRows(supabase
        .from('nepali_account_ledger')
        .select('id, nepali_account_id, entry_date, amount_npr, remark, source_id, created_at, nepali_accounts(name)')
        .eq('entry_type', 'TRANSFER_OUT')
        .eq('source_type', 'TRANSFER')
        .gte('entry_date', fromStr)
        .lte('entry_date', toStr)
        .order('entry_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }));

      if (remarkSearch) {
        outQuery = outQuery.ilike('remark', `%${remarkSearch}%`);
      }

      // Fetch all TRANSFER_IN entries
      let inQuery = withMaskedActivityRows(supabase
        .from('nepali_account_ledger')
        .select('id, nepali_account_id, entry_date, amount_npr, remark, source_id, created_at, nepali_accounts(name)')
        .eq('entry_type', 'TRANSFER_IN')
        .eq('source_type', 'TRANSFER')
        .gte('entry_date', fromStr)
        .lte('entry_date', toStr)
        .order('entry_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }));

      if (remarkSearch) {
        inQuery = inQuery.ilike('remark', `%${remarkSearch}%`);
      }

      const [{ data: transferOutEntries, error: outError }, { data: transferInEntries, error: inError }] = await Promise.all([outQuery, inQuery]);
      if (outError) throw outError;
      if (inError) throw inError;

      // Fetch account names
      const { data: accounts, error: accountsError } = await supabase
        .from('nepali_accounts')
        .select('id, name');

      if (accountsError) throw accountsError;

      const accountMap = new Map(accounts?.map(a => [a.id, a.name]) || []);

      // Group by source_id for paired matching
      const transfers: NprTransfer[] = [];
      const usedSourceIds = new Set<string>();

      // Build source_id maps
      const outBySource = new Map<string, typeof transferOutEntries extends (infer T)[] | null ? T : never>();
      const inBySource = new Map<string, typeof transferInEntries extends (infer T)[] | null ? T : never>();

      for (const entry of transferOutEntries || []) {
        if (entry.source_id) outBySource.set(entry.source_id, entry);
      }
      for (const entry of transferInEntries || []) {
        if (entry.source_id) inBySource.set(entry.source_id, entry);
      }

      // Paired transfers (both OUT and IN with same source_id)
      for (const [sourceId, outEntry] of outBySource) {
        const inEntry = inBySource.get(sourceId);
        if (inEntry) {
          transfers.push({
            id: outEntry.id,
            source_id: sourceId,
            from_account_id: outEntry.nepali_account_id,
            from_account_name: accountMap.get(outEntry.nepali_account_id) || (outEntry as any).nepali_accounts?.name || 'Restricted account',
            to_account_id: inEntry.nepali_account_id,
            to_account_name: accountMap.get(inEntry.nepali_account_id) || (inEntry as any).nepali_accounts?.name || 'Restricted account',
            amount_npr: outEntry.amount_npr == null ? inEntry.amount_npr == null ? null : Number(inEntry.amount_npr) : Number(outEntry.amount_npr),
            can_view_amount: !!(outEntry as any).can_view_amount || !!(inEntry as any).can_view_amount,
            transfer_date: outEntry.entry_date,
            created_at: outEntry.created_at,
            remark: outEntry.remark,
          });
          usedSourceIds.add(sourceId);
        }
      }

      // Unpaired TRANSFER_OUT (Account → None)
      for (const [sourceId, outEntry] of outBySource) {
        if (!usedSourceIds.has(sourceId)) {
          transfers.push({
            id: outEntry.id,
            source_id: sourceId,
            from_account_id: outEntry.nepali_account_id,
            from_account_name: accountMap.get(outEntry.nepali_account_id) || (outEntry as any).nepali_accounts?.name || 'Restricted account',
            to_account_id: null,
            to_account_name: 'None',
            amount_npr: outEntry.amount_npr == null ? null : Number(outEntry.amount_npr),
            can_view_amount: !!(outEntry as any).can_view_amount,
            transfer_date: outEntry.entry_date,
            created_at: outEntry.created_at,
            remark: outEntry.remark,
          });
        }
      }

      // Unpaired TRANSFER_IN (None → Account)
      for (const [sourceId, inEntry] of inBySource) {
        if (!usedSourceIds.has(sourceId)) {
          transfers.push({
            id: inEntry.id,
            source_id: sourceId,
            from_account_id: null,
            from_account_name: 'None',
            to_account_id: inEntry.nepali_account_id,
            to_account_name: accountMap.get(inEntry.nepali_account_id) || (inEntry as any).nepali_accounts?.name || 'Restricted account',
            amount_npr: inEntry.amount_npr == null ? null : Number(inEntry.amount_npr),
            can_view_amount: !!(inEntry as any).can_view_amount,
            transfer_date: inEntry.entry_date,
            created_at: inEntry.created_at,
            remark: inEntry.remark,
          });
        }
      }

      // Legacy transfer rows without a source id still belong in the activity list.
      for (const entry of transferOutEntries || []) {
        if (entry.source_id) continue;
        transfers.push({
          id: entry.id,
          source_id: `orphan-${entry.id}`,
          from_account_id: entry.nepali_account_id,
          from_account_name: accountMap.get(entry.nepali_account_id) || (entry as any).nepali_accounts?.name || 'Restricted account',
          to_account_id: null,
          to_account_name: 'None',
          amount_npr: entry.amount_npr == null ? null : Number(entry.amount_npr),
          can_view_amount: !!(entry as any).can_view_amount,
          is_orphaned: true,
          transfer_date: entry.entry_date,
          created_at: entry.created_at,
          remark: entry.remark,
        });
      }
      for (const entry of transferInEntries || []) {
        if (entry.source_id) continue;
        transfers.push({
          id: entry.id,
          source_id: `orphan-${entry.id}`,
          from_account_id: null,
          from_account_name: 'None',
          to_account_id: entry.nepali_account_id,
          to_account_name: accountMap.get(entry.nepali_account_id) || (entry as any).nepali_accounts?.name || 'Restricted account',
          amount_npr: entry.amount_npr == null ? null : Number(entry.amount_npr),
          can_view_amount: !!(entry as any).can_view_amount,
          is_orphaned: true,
          transfer_date: entry.entry_date,
          created_at: entry.created_at,
          remark: entry.remark,
        });
      }

      // Sort by date desc
      transfers.sort((a, b) => b.transfer_date.localeCompare(a.transfer_date)
        || b.created_at.localeCompare(a.created_at)
        || b.source_id.localeCompare(a.source_id));

      // Filter by account if specified
      if (nepaliAccountId && nepaliAccountId !== 'all') {
        return transfers.filter(t =>
          t.from_account_id === nepaliAccountId ||
          t.to_account_id === nepaliAccountId
        );
      }

      return transfers;
    },
  });
}
