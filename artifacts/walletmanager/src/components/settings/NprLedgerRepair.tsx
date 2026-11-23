import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldCheck } from "lucide-react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";

type RepairRow = {
  id: string;
  entryDate: string;
  entryType: string;
  amountNpr: string;
  sourceType: string;
  sourceId: string | null;
  remark: string | null;
  createdAt: string;
};

type RepairPreview = {
  accountName: string;
  status: "ready" | "already_repaired" | "blocked";
  reason: string | null;
  currentBalance: string | null;
  projectedBalance: string | null;
  rows: RepairRow[];
};

type RepairResult = {
  status: "repaired";
  accountName: string;
  deletedCount: number;
  balanceBefore: string | null;
  balanceAfter: string | null;
};

type ApplyResponse = RepairResult | {
  status: "already_repaired" | "blocked";
  preview: RepairPreview;
};

type RpcResponse = {
  data: unknown;
  error: { message: string } | null;
};

const formatNpr = (value: string | null) => value === null
  ? "Unavailable"
  : `NPR ${new Intl.NumberFormat("en-NP", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(value))}`;

async function requestRepair(action: "preview" | "apply") {
  const rpc = supabase.rpc as unknown as (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<RpcResponse>;
  const { data, error } = await rpc("walletmanager_dipesh_prime_ledger_repair", {
    _action: action,
  });
  if (error) throw new Error(error.message);
  return data;
}

export default function NprLedgerRepair() {
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [balanceReviewed, setBalanceReviewed] = useState(false);

  const previewQuery = useQuery({
    queryKey: ["dipesh-prime-orphan-ledger-repair-preview"],
    queryFn: async () => await requestRepair("preview") as unknown as RepairPreview,
    enabled: false,
    retry: false,
  });

  const repairMutation = useMutation({
    mutationFn: async () => await requestRepair("apply") as unknown as ApplyResponse,
    onSuccess: async () => {
      setConfirmOpen(false);
      setBalanceReviewed(false);
      await queryClient.invalidateQueries();
      await previewQuery.refetch();
    },
  });

  const preview = previewQuery.data;
  const projectedBalance = Number(preview?.projectedBalance ?? 0);
  const hasNegativeProjection = preview?.status === "ready" && projectedBalance < 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold">NPR Balance Repair</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Check the two verified orphan rows in Dipesh prime. The repair only targets their exact ledger IDs.
          </p>
        </div>
        <Button
          onClick={() => void previewQuery.refetch()}
          disabled={previewQuery.isFetching || repairMutation.isPending}
          data-testid="button-check-npr-ledger-repair"
        >
          <RefreshCw className={`mr-2 h-4 w-4 ${previewQuery.isFetching ? "animate-spin" : ""}`} />
          {previewQuery.isFetching ? "Checking…" : "Check current data"}
        </Button>
      </div>

      <Card className="border-amber-300 bg-amber-50/70 dark:border-amber-900 dark:bg-amber-950/20">
        <CardContent className="flex gap-3 p-4">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-amber-700 dark:text-amber-400" />
          <div className="space-y-1">
            <p className="font-medium">Nothing changes during the check.</p>
            <p className="text-sm text-muted-foreground">
              The app rechecks the account, amounts, entry IDs, and missing party records immediately before repair.
              Any mismatch blocks the whole operation. A valid NPR 18,061.92 entry with a different ID is not targeted.
            </p>
          </div>
        </CardContent>
      </Card>

      {previewQuery.isError && (
        <Card className="border-destructive/50">
          <CardContent className="flex items-center gap-3 p-4 text-sm text-destructive">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            Could not check this database. Sign in as an admin, then retry.
          </CardContent>
        </Card>
      )}

      {preview && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{preview.accountName} · balance check</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <div className="rounded-md border bg-background p-4">
                <p className="text-sm text-muted-foreground">Current balance</p>
                <p className="mt-1 font-mono text-xl font-semibold">{formatNpr(preview.currentBalance)}</p>
              </div>
              <div className={`rounded-md border p-4 ${hasNegativeProjection ? "border-destructive/50 bg-destructive/5" : "bg-background"}`}>
                <p className="text-sm text-muted-foreground">Balance after removing only the two target rows</p>
                <p className={`mt-1 font-mono text-xl font-semibold ${hasNegativeProjection ? "text-destructive" : ""}`}>
                  {formatNpr(preview.projectedBalance)}
                </p>
              </div>
            </CardContent>
          </Card>

          {preview.status === "ready" && hasNegativeProjection && (
            <Card className="border-destructive/50 bg-destructive/5" data-testid="warning-negative-repair-projection">
              <CardContent className="flex gap-3 p-4">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
                <div>
                  <p className="font-medium text-destructive">The projected balance is negative.</p>
                  <p className="text-sm text-muted-foreground">
                    This differs from the earlier expected balance. Review this result before confirming; the repair will not change any other ledger entry.
                  </p>
                </div>
              </CardContent>
            </Card>
          )}

          {preview.status !== "ready" && (
            <Card className={preview.status === "blocked" ? "border-destructive/50" : "border-emerald-300"}>
              <CardContent className="flex items-center gap-3 p-4">
                {preview.status === "blocked"
                  ? <AlertTriangle className="h-5 w-5 shrink-0 text-destructive" />
                  : <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-700" />}
                <p className="text-sm">{preview.reason}</p>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>Exact rows checked ({preview.rows.length})</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {preview.rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">No targeted rows are present.</p>
              ) : preview.rows.map((row) => (
                <div key={row.id} className="grid gap-1 rounded-md border p-3 text-sm sm:grid-cols-4">
                  <span>{format(new Date(`${row.entryDate}T00:00:00`), "MMM d, yyyy")}</span>
                  <span>{row.sourceType} · {row.entryType}</span>
                  <span className="font-mono">{formatNpr(row.amountNpr)}</span>
                  <span className="truncate text-muted-foreground">{row.remark || "No remark"}</span>
                </div>
              ))}
            </CardContent>
          </Card>

          {preview.status === "ready" && (
            <div className="flex justify-end">
              <Button
                variant="destructive"
                onClick={() => {
                  setBalanceReviewed(false);
                  setConfirmOpen(true);
                }}
                disabled={previewQuery.isFetching || repairMutation.isPending}
                data-testid="button-open-npr-ledger-repair-confirmation"
              >
                Review and repair these two rows
              </Button>
            </div>
          )}
        </>
      )}

      {repairMutation.isError && (
        <Card className="border-destructive/50">
          <CardContent className="flex items-center gap-3 p-4 text-sm text-destructive">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            {repairMutation.error instanceof Error
              ? repairMutation.error.message
              : "Repair was blocked. No partial change was kept; run the check again."}
          </CardContent>
        </Card>
      )}

      {repairMutation.data?.status === "repaired" && (
        <Card className="border-emerald-300 bg-emerald-50/70 dark:border-emerald-900 dark:bg-emerald-950/20" data-testid="status-npr-ledger-repair-success">
          <CardContent className="flex items-center gap-3 p-4">
            <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-700 dark:text-emerald-400" />
            <div className="text-sm">
              <p className="font-medium">Removed exactly {repairMutation.data.deletedCount} orphan rows.</p>
              <p className="text-muted-foreground">
                Balance: {formatNpr(repairMutation.data.balanceBefore)} → {formatNpr(repairMutation.data.balanceAfter)}.
                The action was recorded in Activity Logs.
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) setBalanceReviewed(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm NPR ledger repair</DialogTitle>
            <DialogDescription>
              This permanently removes only the two verified orphan rows from {preview?.accountName}.
              No party entries, transfers, or other ledger rows will be deleted.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 rounded-md border p-3 text-sm">
            <p>Current balance: <strong>{formatNpr(preview?.currentBalance ?? null)}</strong></p>
            <p>After repair: <strong className={hasNegativeProjection ? "text-destructive" : ""}>
              {formatNpr(preview?.projectedBalance ?? null)}
            </strong></p>
            {hasNegativeProjection && (
              <p className="font-medium text-destructive">
                This projected negative balance is unexpected. Confirm only if you accept this result.
              </p>
            )}
            <label className="flex items-start gap-2 pt-2">
              <input
                type="checkbox"
                checked={balanceReviewed}
                onChange={(event) => setBalanceReviewed(event.target.checked)}
                className="mt-1"
                data-testid="checkbox-confirm-npr-repair-balance"
              />
              <span>I reviewed the projected balance and want to remove these exact two orphan rows.</span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={!balanceReviewed || repairMutation.isPending}
              onClick={() => repairMutation.mutate()}
              data-testid="button-confirm-npr-ledger-repair"
            >
              {repairMutation.isPending ? "Repairing…" : "Delete the two orphan rows"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
