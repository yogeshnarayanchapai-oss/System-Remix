import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';

export type EditHistoryTable = 'transactions' | 'party_transactions';

export interface EditHistoryRecord {
  id: string;
  table_name: EditHistoryTable;
  record_id: string;
  edited_by: string;
  editor_name: string;
  edited_at: string;
  changes: Record<string, { old_value: unknown; new_value: unknown }>;
}

export function useEditHistory(
  tableName: EditHistoryTable,
  recordIds: string[],
  enabled = true,
) {
  const { user } = useAuth();
  const ids = [...new Set(recordIds)].sort();

  return useQuery({
    queryKey: ['edit-history', user?.id, tableName, ids],
    enabled: !!user?.id && enabled && ids.length > 0,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from('edit_history')
        .select('*')
        .eq('table_name', tableName)
        .in('record_id', ids)
        .order('edited_at', { ascending: false });
      if (error) throw error;
      return (data || []) as EditHistoryRecord[];
    },
  });
}
