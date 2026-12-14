import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase, withMaskedActivityRows } from '@/integrations/supabase/client';
import { Transaction, TxnType } from '@/lib/types';
import { toast } from 'sonner';
import { useAuth } from './useAuth';
import { NPR_ACCOUNT_BALANCE_HISTORY_QUERY_KEY, USD_ACCOUNT_BALANCE_HISTORY_QUERY_KEY } from './useAccountBalanceHistory';
import { invalidateEditHistory } from './useEditHistory';

interface TransactionFilters {
  dateFrom?: string;
  dateTo?: string;
  txnType?: TxnType;
  paypalAccountId?: string;
  partyId?: string;
  search?: string;
  isSettled?: boolean;
  includeAllActivity?: boolean;
  enabled?: boolean;
}

export function useTransactions(filters: TransactionFilters = {}) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['transactions', user?.id, filters],
    enabled: !!user?.id && filters.enabled !== false,
    queryFn: async () => {
      const { includeAllActivity, enabled: _enabled, ...queryFilters } = filters;
      let query = supabase
        .from('transactions')
        .select(`
          *,
          parties(*),
          paypal_accounts(*),
          paypal_emails(*)
        `)
        .order('txn_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false });

      if (includeAllActivity) query = withMaskedActivityRows(query);
      
      if (queryFilters.dateFrom) {
        query = query.gte('txn_date', queryFilters.dateFrom);
      }
      if (queryFilters.dateTo) {
        query = query.lte('txn_date', queryFilters.dateTo);
      }
      if (queryFilters.txnType) {
        query = query.eq('txn_type', queryFilters.txnType);
      }
      if (queryFilters.paypalAccountId) {
        query = query.eq('paypal_account_id', queryFilters.paypalAccountId);
      }
      if (queryFilters.partyId) {
        query = query.eq('party_id', queryFilters.partyId);
      }
      if (queryFilters.isSettled !== undefined) {
        query = query.eq('is_settled', queryFilters.isSettled);
      }
      
      const { data, error } = await query;
      
      if (error) throw error;
      
      let result = data as Transaction[];
      
      // Client-side search filter
      if (queryFilters.search) {
        const searchLower = queryFilters.search.toLowerCase();
        result = result.filter(txn => 
          txn.parties?.party_name?.toLowerCase().includes(searchLower) ||
          txn.paypal_accounts?.paypal_name?.toLowerCase().includes(searchLower) ||
          txn.paypal_emails?.email?.toLowerCase().includes(searchLower) ||
          txn.remark?.toLowerCase().includes(searchLower) ||
          txn.reference_id?.toLowerCase().includes(searchLower) ||
          txn.amount?.toString().includes(queryFilters.search!)
        );
      }
      
      return result;
    },
  });
}

export function useTransaction(id: string) {
  return useQuery({
    queryKey: ['transactions', id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('transactions')
        .select(`
          *,
          parties(*),
          paypal_accounts(*),
          paypal_emails(*)
        `)
        .eq('id', id)
        .single();
      
      if (error) throw error;
      return data as Transaction;
    },
    enabled: !!id,
  });
}

export function useCreateTransaction() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  
  return useMutation({
    mutationFn: async (data: {
      txn_date: string;
      txn_type: TxnType;
      party_id: string;
      paypal_account_id: string;
      paypal_email_id: string | null;
      amount: number;
      rate: number;
      total: number;
      remark?: string;
      reference_id?: string;
    }) => {
      const { data: result, error } = await supabase
        .from('transactions')
        .insert(data)
        .select()
        .single();
      
      if (error) throw error;

      // Log activity
      if (user) {
        await supabase.from('user_activity_logs').insert([{
          user_id: user.id,
          user_email: user.email || 'unknown',
          action: 'TRANSACTION_CREATE',
          entity_type: 'transaction',
          entity_id: result.id,
          meta: { amount: data.amount, rate: data.rate, total: data.total, txn_type: data.txn_type },
        }]);
      }

      return result as Transaction;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      queryClient.invalidateQueries({ queryKey: USD_ACCOUNT_BALANCE_HISTORY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['user-activity-logs'] });
      toast.success('Transaction saved');
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });
}

export function useCreateBulkTransactions() {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: async (transactions: Array<{
      txn_date: string;
      txn_type: TxnType;
      party_id: string;
      paypal_account_id: string;
      paypal_email_id: string | null;
      amount: number;
      rate: number;
      total: number;
      remark?: string;
    }>) => {
      const { data: result, error } = await supabase
        .from('transactions')
        .insert(transactions)
        .select();
      
      if (error) throw error;
      return result as Transaction[];
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      queryClient.invalidateQueries({ queryKey: USD_ACCOUNT_BALANCE_HISTORY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(`${data.length} transactions saved`);
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });
}

export function useUpdateTransaction() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  
  return useMutation({
    // One server call updates the transaction, its linked party ledger row and any
    // NPR ledger mirror together, checks account access and writes edit history.
    mutationFn: async ({ id, ...data }: {
      id: string;
      txn_date: string;
      txn_type: TxnType;
      party_id: string;
      paypal_account_id: string;
      paypal_email_id: string | null;
      amount: number;
      rate: number;
      remark: string | null;
    }) => {
      const { data: result, error } = await (supabase as any).rpc('walletmanager_edit_transaction', {
        _id: id,
        ...data,
      });
      if (error) throw new Error(error.message);

      const { before, after } = result as {
        before: Record<string, unknown>;
        after: Record<string, unknown>;
      };

      // Log activity with changes
      if (user) {
        await supabase.from('user_activity_logs').insert([{
          user_id: user.id,
          user_email: user.email || 'unknown',
          action: 'TRANSACTION_UPDATE',
          entity_type: 'transaction',
          entity_id: id,
          changes: {
            before: { amount: Number(before.amount), rate: Number(before.rate), total: Number(before.total) },
            after: { amount: Number(after.amount), rate: Number(after.rate), total: Number(after.total) },
          },
        }]);
      }

      return result;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      queryClient.invalidateQueries({ queryKey: USD_ACCOUNT_BALANCE_HISTORY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: NPR_ACCOUNT_BALANCE_HISTORY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['party-transactions'] });
      queryClient.invalidateQueries({ queryKey: ['all-party-transactions'] });
      queryClient.invalidateQueries({ queryKey: ['party-ledger-summary'] });
      queryClient.invalidateQueries({ queryKey: ['nepali-accounts-with-balances'] });
      queryClient.invalidateQueries({ queryKey: ['user-activity-logs'] });
      invalidateEditHistory(queryClient);
      toast.success('Transaction updated');
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });
}

export function useSettleTransaction() {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: async ({ id, settle, note }: { id: string; settle: boolean; note?: string }) => {
      const updateData = settle 
        ? { is_settled: true, settled_at: new Date().toISOString(), settlement_note: note || null }
        : { is_settled: false, settled_at: null, settlement_note: null };
      
      const { data: result, error } = await supabase
        .from('transactions')
        .update(updateData)
        .eq('id', id)
        .select()
        .single();
      
      if (error) throw error;
      return result as Transaction;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(variables.settle ? 'Transaction settled' : 'Transaction unsettled');
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });
}

export function useDeleteTransaction() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  
  return useMutation({
    mutationFn: async (id: string) => {
      // Fetch txn before deleting (needed for backward-compatible ledger delete)
      const { data: txn, error: txnErr } = await supabase
        .from('transactions')
        .select('party_id, txn_date, txn_type, total, amount, rate')
        .eq('id', id)
        .single();

      if (txnErr) throw txnErr;

      // First delete the linked party_transaction entry
      const { error: partyError } = await supabase
        .from('party_transactions')
        .delete()
        .eq('source_transaction_id', id);
      
      if (partyError) {
        console.error('Failed to delete party transaction:', partyError);
      }

      // Backward-compatible: delete any old matching row that has NULL source_transaction_id
      const oldEntryType = txn.txn_type === 'INCOMING' ? 'INCOMING' : 'OUTGOING';
      const { error: partyFallbackError } = await supabase
        .from('party_transactions')
        .delete()
        .is('source_transaction_id', null)
        .eq('party_id', txn.party_id)
        .eq('entry_date', txn.txn_date)
        .eq('entry_type', oldEntryType)
        .eq('amount_npr', txn.total);

      if (partyFallbackError) {
        console.error('Failed to fallback-delete party transaction:', partyFallbackError);
      }
      
      // Then delete the transaction
      const { error } = await supabase
        .from('transactions')
        .delete()
        .eq('id', id);
      
      if (error) throw error;

      // Log activity
      if (user) {
        await supabase.from('user_activity_logs').insert([{
          user_id: user.id,
          user_email: user.email || 'unknown',
          action: 'TRANSACTION_DELETE',
          entity_type: 'transaction',
          entity_id: id,
          meta: { amount: txn.amount, rate: txn.rate, total: txn.total, txn_type: txn.txn_type },
        }]);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      queryClient.invalidateQueries({ queryKey: USD_ACCOUNT_BALANCE_HISTORY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['party-transactions'] });
      queryClient.invalidateQueries({ queryKey: ['party-ledger-summary'] });
      queryClient.invalidateQueries({ queryKey: ['user-activity-logs'] });
      toast.success('Transaction deleted');
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });
}
