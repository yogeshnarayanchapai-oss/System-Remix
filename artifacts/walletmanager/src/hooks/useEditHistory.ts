import { useMemo } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';

export type EditHistoryTable = 'transactions' | 'party_transactions';

export interface EditRecordRef {
  table_name: EditHistoryTable;
  record_id: string;
}

export interface EditHistoryChange {
  field: string;
  old: unknown;
  new: unknown;
  old_label?: string | null;
  new_label?: string | null;
}

export interface EditHistoryEntry {
  id: string;
  table_name: EditHistoryTable;
  record_id: string;
  edited_by: string;
  edited_by_email: string;
  edited_at: string;
  changes: EditHistoryChange[];
}

export const EDITED_RECORDS_QUERY_KEY = ['edited-records'] as const;
export const EDIT_HISTORY_QUERY_KEY = ['edit-history'] as const;

const recordKey = (record: EditRecordRef) => `${record.table_name}:${record.record_id}`;

export function invalidateEditHistory(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: EDITED_RECORDS_QUERY_KEY });
  queryClient.invalidateQueries({ queryKey: EDIT_HISTORY_QUERY_KEY });
}

/** Every record (the user may see) that has been edited at least once. */
export function useEditedRecords() {
  const { user } = useAuth();
  const query = useQuery({
    queryKey: [...EDITED_RECORDS_QUERY_KEY, user?.id],
    enabled: !!user?.id,
    staleTime: 30 * 1000,
    queryFn: async (): Promise<EditRecordRef[]> => {
      const { data, error } = await (supabase as any).rpc('walletmanager_edited_records');
      if (error) throw error;
      return (data || []) as EditRecordRef[];
    },
  });
  const editedKeys = useMemo(() => new Set((query.data || []).map(recordKey)), [query.data]);
  return {
    ...query,
    isEdited: (records: EditRecordRef[]) => records.some((record) => editedKeys.has(recordKey(record))),
  };
}

/** All edits for the given records, newest first. Loaded only when needed. */
export function useEditHistory(records: EditRecordRef[], enabled: boolean) {
  const { user } = useAuth();
  const keys = records.map(recordKey).sort();
  return useQuery({
    queryKey: [...EDIT_HISTORY_QUERY_KEY, user?.id, keys],
    enabled: enabled && !!user?.id && records.length > 0,
    queryFn: async (): Promise<EditHistoryEntry[]> => {
      const { data, error } = await (supabase as any).rpc('walletmanager_edit_history', { _records: records });
      if (error) throw error;
      return (data || []) as EditHistoryEntry[];
    },
  });
}
