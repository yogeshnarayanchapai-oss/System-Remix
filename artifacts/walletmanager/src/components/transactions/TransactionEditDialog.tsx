import { useEffect, useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { useTransaction, useUpdateTransaction } from '@/hooks/useTransactions';
import { usePaypalAccounts } from '@/hooks/usePaypalAccounts';
import { usePaypalEmails } from '@/hooks/usePaypalEmails';
import { useParties } from '@/hooks/useParties';
import { formatNumber } from '@/lib/format';
import { TxnType } from '@/lib/types';

interface Props {
  /** The transaction to edit; null closes the dialog. */
  transactionId: string | null;
  onOpenChange: (open: boolean) => void;
}

const NO_EMAIL = '__none__';
const decimalPattern = /^\d*\.?\d*$/;
const numericInputClass = '[appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none';

/**
 * Edit form for a wallet transaction. Saving also updates the linked party
 * ledger row (server side). Wallets offered are only the ones the user can access.
 */
export function TransactionEditDialog({ transactionId, onOpenChange }: Props) {
  const open = !!transactionId;
  const { data: transaction, isLoading, error } = useTransaction(transactionId ?? '');
  const { data: wallets } = usePaypalAccounts();
  const { data: parties } = useParties();
  const updateTransaction = useUpdateTransaction();

  const [txnDate, setTxnDate] = useState('');
  const [txnType, setTxnType] = useState<TxnType>('INCOMING');
  const [partyId, setPartyId] = useState('');
  const [walletId, setWalletId] = useState('');
  const [emailId, setEmailId] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [rate, setRate] = useState('');
  const [remark, setRemark] = useState('');

  const { data: walletEmails } = usePaypalEmails(walletId || undefined);

  useEffect(() => {
    if (!open || !transaction || transaction.id !== transactionId) return;
    setTxnDate(transaction.txn_date);
    setTxnType(transaction.txn_type);
    setPartyId(transaction.party_id);
    setWalletId(transaction.paypal_account_id);
    setEmailId(transaction.paypal_email_id);
    setAmount(String(transaction.amount ?? ''));
    setRate(String(transaction.rate ?? ''));
    setRemark(transaction.remark || '');
  }, [open, transaction, transactionId]);

  const walletOptions = useMemo(() => (wallets || []).map((wallet) => ({
    value: wallet.id,
    label: wallet.paypal_name,
    sublabel: wallet.is_active ? undefined : 'Inactive',
  })), [wallets]);
  const partyOptions = useMemo(() => (parties || []).map((party) => ({
    value: party.id,
    label: party.party_name,
  })), [parties]);

  const handleWalletChange = (value: string) => {
    setWalletId(value);
    // An email always belongs to one wallet; clear it when the wallet changes.
    if (value !== walletId) setEmailId(null);
  };

  const amountValue = parseFloat(amount);
  const rateValue = parseFloat(rate);
  const formValid = !!txnDate && !!partyId && !!walletId &&
    Number.isFinite(amountValue) && amountValue > 0 &&
    Number.isFinite(rateValue) && rateValue > 0;
  const walletAccessible = !walletId || walletOptions.some((option) => option.value === walletId);

  const handleSave = async () => {
    if (!transactionId || !formValid) return;
    await updateTransaction.mutateAsync({
      id: transactionId,
      txn_date: txnDate,
      txn_type: txnType,
      party_id: partyId,
      paypal_account_id: walletId,
      paypal_email_id: emailId,
      amount: amountValue,
      rate: rateValue,
      remark: remark.trim() ? remark : null,
    });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Edit Transaction</DialogTitle>
        </DialogHeader>
        {isLoading || (open && transaction && transaction.id !== transactionId) ? (
          <div className="space-y-3">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-9 w-full" />)}</div>
        ) : error || !transaction ? (
          <p className="py-4 text-sm text-destructive">
            This transaction could not be loaded. You may not have access to its wallet.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="form-field">
                <Label>Date</Label>
                <Input type="date" value={txnDate} onChange={(e) => setTxnDate(e.target.value)} />
              </div>
              <div className="form-field">
                <Label>Type</Label>
                <Select value={txnType} onValueChange={(value) => setTxnType(value as TxnType)}>
                  <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                  <SelectContent className="bg-popover">
                    <SelectItem value="INCOMING">
                      <span className="flex items-center gap-2"><ArrowDownLeft className="h-4 w-4 text-success" />Incoming</span>
                    </SelectItem>
                    <SelectItem value="OUTGOING">
                      <span className="flex items-center gap-2"><ArrowUpRight className="h-4 w-4 text-payable" />Outgoing</span>
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="form-field">
              <Label>Party</Label>
              <SearchableSelect options={partyOptions} value={partyId} onValueChange={setPartyId} placeholder="Select party" />
            </div>
            <div className="form-field">
              <Label>Wallet</Label>
              <SearchableSelect options={walletOptions} value={walletId} onValueChange={handleWalletChange} placeholder="Select wallet" />
              {!walletAccessible && (
                <p className="mt-1 text-xs text-destructive">Choose a wallet you have access to.</p>
              )}
            </div>
            <div className="form-field">
              <Label>Email</Label>
              <Select value={emailId ?? NO_EMAIL} onValueChange={(value) => setEmailId(value === NO_EMAIL ? null : value)}>
                <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                <SelectContent className="bg-popover">
                  <SelectItem value={NO_EMAIL}>None</SelectItem>
                  {(walletEmails || []).map((email) => (
                    <SelectItem key={email.id} value={email.id}>{email.email}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="form-field">
                <Label>Amount (USD)</Label>
                <Input
                  type="text"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => { if (decimalPattern.test(e.target.value)) setAmount(e.target.value); }}
                  className={numericInputClass}
                />
              </div>
              <div className="form-field">
                <Label>Rate</Label>
                <Input
                  type="text"
                  inputMode="decimal"
                  value={rate}
                  onChange={(e) => { if (decimalPattern.test(e.target.value)) setRate(e.target.value); }}
                  className={numericInputClass}
                />
              </div>
            </div>
            <div className="form-field">
              <Label>NPR Total</Label>
              <Input
                type="text"
                value={formatNumber((Number.isFinite(amountValue) ? amountValue : 0) * (Number.isFinite(rateValue) ? rateValue : 0))}
                readOnly
                className="bg-muted"
              />
            </div>
            <div className="form-field">
              <Label>Remark</Label>
              <Input value={remark} onChange={(e) => setRemark(e.target.value)} />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            onClick={handleSave}
            disabled={!transaction || !formValid || !walletAccessible || updateTransaction.isPending}
          >
            {updateTransaction.isPending ? 'Saving...' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
