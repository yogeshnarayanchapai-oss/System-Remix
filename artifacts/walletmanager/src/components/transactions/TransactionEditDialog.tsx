import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useActivePaypalAccounts } from '@/hooks/usePaypalAccounts';
import { usePaypalEmails } from '@/hooks/usePaypalEmails';
import { useParties } from '@/hooks/useParties';
import { useUpdateTransaction } from '@/hooks/useTransactions';
import { Transaction } from '@/lib/types';
import { formatNumber } from '@/lib/format';

interface TransactionEditDialogProps {
  transaction: Transaction | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function TransactionEditDialog({ transaction, open, onOpenChange }: TransactionEditDialogProps) {
  const { data: accounts = [] } = useActivePaypalAccounts();
  const { data: parties = [] } = useParties();
  const updateTransaction = useUpdateTransaction();
  const [draft, setDraft] = useState<Transaction | null>(null);
  const { data: emails = [] } = usePaypalEmails(draft?.paypal_account_id);

  useEffect(() => {
    setDraft(open && transaction ? { ...transaction } : null);
  }, [open, transaction]);

  const total = draft ? Math.round(Number(draft.amount) * Number(draft.rate) * 100) / 100 : 0;

  const save = async () => {
    if (!draft || !draft.txn_date || !draft.party_id || !draft.paypal_account_id ||
        Number(draft.amount) <= 0 || Number(draft.rate) <= 0 || total <= 0) {
      toast.error('Enter a valid date, party, wallet, amount, and rate.');
      return;
    }
    try {
      await updateTransaction.mutateAsync({
        id: draft.id,
        txn_date: draft.txn_date,
        txn_type: draft.txn_type,
        party_id: draft.party_id,
        paypal_account_id: draft.paypal_account_id,
        paypal_email_id: draft.paypal_email_id || null,
        amount: Number(draft.amount),
        rate: Number(draft.rate),
        total,
        remark: draft.remark || null,
        reference_id: draft.reference_id || undefined,
      });
      onOpenChange(false);
    } catch {
      // Mutation surfaces the server's validation error through its toast.
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
        <DialogHeader><DialogTitle>Edit Transaction</DialogTitle></DialogHeader>
        {draft && (
          <div className="space-y-4">
            <div className="form-field">
              <Label>Date</Label>
              <Input type="date" value={draft.txn_date} onChange={(event) => setDraft({ ...draft, txn_date: event.target.value })} />
            </div>
            <div className="form-field">
              <Label>Direction</Label>
              <Select value={draft.txn_type} onValueChange={(value: 'INCOMING' | 'OUTGOING') => setDraft({ ...draft, txn_type: value })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="INCOMING">Incoming</SelectItem>
                  <SelectItem value="OUTGOING">Outgoing</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="form-field">
              <Label>Party</Label>
              <Select value={draft.party_id} onValueChange={(value) => setDraft({ ...draft, party_id: value })}>
                <SelectTrigger><SelectValue placeholder="Select party" /></SelectTrigger>
                <SelectContent>
                  {parties.map((party) => <SelectItem key={party.id} value={party.id}>{party.party_name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="form-field">
              <Label>Wallet</Label>
              <Select value={draft.paypal_account_id} onValueChange={(value) => setDraft({ ...draft, paypal_account_id: value, paypal_email_id: null })}>
                <SelectTrigger><SelectValue placeholder="Select accessible wallet" /></SelectTrigger>
                <SelectContent>
                  {accounts.map((account) => <SelectItem key={account.id} value={account.id}>{account.paypal_name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="form-field">
              <Label>Email</Label>
              <Select value={draft.paypal_email_id || '__none__'} onValueChange={(value) => setDraft({ ...draft, paypal_email_id: value === '__none__' ? null : value })}>
                <SelectTrigger><SelectValue placeholder="No email" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">No email</SelectItem>
                  {emails
                    .filter((email) => email.paypal_account_id === draft.paypal_account_id)
                    .map((email) => <SelectItem key={email.id} value={email.id}>{email.email}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="form-field">
              <Label>Amount (USD)</Label>
              <Input inputMode="decimal" value={draft.amount} onChange={(event) => {
                const value = event.target.value;
                if (value === '' || /^\d*\.?\d*$/.test(value)) setDraft({ ...draft, amount: Number(value) || 0 });
              }} />
            </div>
            <div className="form-field">
              <Label>Rate</Label>
              <Input inputMode="decimal" value={draft.rate} onChange={(event) => {
                const value = event.target.value;
                if (value === '' || /^\d*\.?\d*$/.test(value)) setDraft({ ...draft, rate: Number(value) || 0 });
              }} />
            </div>
            <div className="form-field">
              <Label>NPR Total</Label>
              <Input readOnly value={formatNumber(total)} className="bg-muted" />
            </div>
            <div className="form-field">
              <Label>Remark</Label>
              <Input value={draft.remark || ''} onChange={(event) => setDraft({ ...draft, remark: event.target.value })} />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={save} disabled={updateTransaction.isPending || !draft}>
            {updateTransaction.isPending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
