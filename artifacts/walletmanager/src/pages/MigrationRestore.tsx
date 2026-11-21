import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Database, RefreshCw, ShieldCheck } from "lucide-react";
import { Link } from "react-router-dom";
import { AppLayout } from "@/components/layout/AppLayout";
import { PageHeader } from "@/components/layout/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";

type TablePlan = {
  source: number;
  missing: number;
  alreadyPresent: number;
  conflicts: number;
};

type MigrationPreview = {
  sourceExportGeneratedAt: string;
  readOnly: boolean;
  status: "blocked" | "already_restored" | "ready_for_final_review";
  tables: {
    transactions: TablePlan;
    partyTransactions: TablePlan;
    nepaliAccountLedger: TablePlan;
  };
  records: {
    usdTransactions: { count: number; amountUsd: string; amountNpr: string };
    partyLedger: { incomingNpr: string; outgoingNpr: string };
    nprLedger: { accountName: string; entryType: string; amountNpr: string } | null;
  };
  parties: Array<{
    partyId: string;
    partyName: string;
    currentReceivableNpr: string;
    currentPayableNpr: string;
    projectedReceivableNpr: string;
    projectedPayableNpr: string;
    legacyReceivableNpr: string;
    legacyPayableNpr: string;
    matchesLegacy: boolean;
  }>;
  nepaliAccountBalance: {
    accountName: string;
    currentNpr: string;
    projectedNpr: string;
    legacyNpr: string;
    matchesLegacy: boolean;
  };
  checks: {
    referencesValid: boolean;
    referenceIssues: string[];
    rowIdsConflictFree: boolean;
    balancesMatchLegacy: boolean;
  };
};

const money = (value: string) => `NPR ${new Intl.NumberFormat("en-NP", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
}).format(Number(value))}`;

const usd = (value: string) => `USD ${new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
}).format(Number(value))}`;

const tableLabels: Array<{ key: keyof MigrationPreview["tables"]; label: string }> = [
  { key: "transactions", label: "USD transactions" },
  { key: "partyTransactions", label: "Party ledger entries" },
  { key: "nepaliAccountLedger", label: "NPR account ledger" },
];

export default function MigrationRestore() {
  const previewQuery = useQuery({
    queryKey: ["walletmanager-migration-restore-preview"],
    queryFn: async (): Promise<MigrationPreview> => {
      const { data, error } = await supabase.functions.invoke("walletmanager-migration-restore", {
        body: { action: "preview" },
      });
      if (error) throw error;
      return data as MigrationPreview;
    },
    enabled: false,
    retry: false,
  });

  const preview = previewQuery.data;
  const blocked = preview?.status === "blocked";

  return (
    <AppLayout>
      <div className="space-y-6">
        <PageHeader
          title="Legacy Data Restore"
          description="Compare the uploaded old-system export with this database before any restore."
          actions={
            <div className="flex gap-2">
              <Button asChild variant="outline">
                <Link to="/users" data-testid="link-user-management">
                  <Database className="mr-2 h-4 w-4" />
                  User management
                </Link>
              </Button>
              <Button
                onClick={() => void previewQuery.refetch()}
                disabled={previewQuery.isFetching}
                data-testid="button-run-migration-preview"
              >
                <RefreshCw className={`mr-2 h-4 w-4 ${previewQuery.isFetching ? "animate-spin" : ""}`} />
                {previewQuery.isFetching ? "Checking…" : "Run read-only check"}
              </Button>
            </div>
          }
        />

        <Card className="border-amber-300 bg-amber-50/70 dark:border-amber-900 dark:bg-amber-950/20">
          <CardContent className="flex gap-3 p-4">
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-amber-700 dark:text-amber-400" />
            <div className="space-y-1">
              <p className="font-medium">Preview only — no database rows will be changed.</p>
              <p className="text-sm text-muted-foreground">
                This checks IDs, references, and the balances against the Nov 18 legacy export. Any restore to a published database needs a separate final confirmation.
              </p>
            </div>
          </CardContent>
        </Card>

        {previewQuery.isError && (
          <Card className="border-destructive/50" data-testid="status-preview-error">
            <CardContent className="flex items-center gap-3 p-4 text-sm text-destructive">
              <AlertTriangle className="h-5 w-5 shrink-0" />
              Could not check the current database. Confirm you are signed in as an admin and try again.
            </CardContent>
          </Card>
        )}

        {previewQuery.isFetching && !preview && (
          <div className="grid gap-4 md:grid-cols-3">
            <Skeleton className="h-28" />
            <Skeleton className="h-28" />
            <Skeleton className="h-28" />
          </div>
        )}

        {preview && (
          <>
            <Card data-testid="card-preview-status">
              <CardHeader className="flex flex-row items-start justify-between gap-4">
                <div>
                  <CardTitle className="flex items-center gap-2 text-lg">
                    {blocked ? <AlertTriangle className="h-5 w-5 text-destructive" /> : <CheckCircle2 className="h-5 w-5 text-emerald-600" />}
                    {blocked ? "Restore is blocked for review" :
                      preview.status === "already_restored" ? "These rows are already present" : "Preflight is ready for final review"}
                  </CardTitle>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Source export: {new Date(preview.sourceExportGeneratedAt).toLocaleString()}
                  </p>
                </div>
                <Badge variant={blocked ? "destructive" : "secondary"}>
                  {blocked ? "Blocked" : preview.status === "already_restored" ? "Already present" : "Read-only preview"}
                </Badge>
              </CardHeader>
              <CardContent>
                <div className="grid gap-3 sm:grid-cols-3">
                  {tableLabels.map(({ key, label }) => {
                    const table = preview.tables[key];
                    return (
                      <div key={key} className="rounded-lg border bg-muted/30 p-4" data-testid={`card-restore-table-${key}`}>
                        <p className="text-sm text-muted-foreground">{label}</p>
                        <p className="mt-1 text-2xl font-semibold">{table.missing} missing</p>
                        <p className="text-sm text-muted-foreground">
                          {table.alreadyPresent} already present · {table.conflicts} conflicts · {table.source} in source
                        </p>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>

            <div className="grid gap-4 md:grid-cols-3">
              <Card data-testid="card-restore-usd-summary">
                <CardHeader className="pb-2"><CardTitle className="text-sm">Missing USD entries</CardTitle></CardHeader>
                <CardContent>
                  <p className="text-xl font-semibold">{usd(preview.records.usdTransactions.amountUsd)}</p>
                  <p className="text-sm text-muted-foreground">
                    {preview.records.usdTransactions.count} transactions · {money(preview.records.usdTransactions.amountNpr)}
                  </p>
                </CardContent>
              </Card>
              <Card data-testid="card-restore-party-summary">
                <CardHeader className="pb-2"><CardTitle className="text-sm">Party ledger changes</CardTitle></CardHeader>
                <CardContent>
                  <p className="text-sm">Incoming: <strong>{money(preview.records.partyLedger.incomingNpr)}</strong></p>
                  <p className="text-sm">Outgoing: <strong>{money(preview.records.partyLedger.outgoingNpr)}</strong></p>
                </CardContent>
              </Card>
              <Card data-testid="card-restore-npr-summary">
                <CardHeader className="pb-2"><CardTitle className="text-sm">NPR account entry</CardTitle></CardHeader>
                <CardContent>
                  {preview.records.nprLedger ? (
                    <>
                      <p className="text-xl font-semibold">{money(preview.records.nprLedger.amountNpr)}</p>
                      <p className="text-sm text-muted-foreground">
                        {preview.records.nprLedger.entryType} · {preview.records.nprLedger.accountName}
                      </p>
                    </>
                  ) : <p className="text-sm text-muted-foreground">No source row found.</p>}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Party balances as of Nov 18, 2026</CardTitle>
                <p className="text-sm text-muted-foreground">
                  Planned ledger balances include only missing rows. They are checked against the legacy export.
                </p>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Party</TableHead>
                      <TableHead className="text-right">Current payable</TableHead>
                      <TableHead className="text-right">Planned payable</TableHead>
                      <TableHead className="text-right">Legacy payable</TableHead>
                      <TableHead className="text-right">Planned receivable</TableHead>
                      <TableHead className="text-right">Legacy receivable</TableHead>
                      <TableHead>Check</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.parties.map((party) => (
                      <TableRow key={party.partyId} data-testid={`row-restore-party-${party.partyId}`}>
                        <TableCell className="font-medium">{party.partyName}</TableCell>
                        <TableCell className="text-right">{money(party.currentPayableNpr)}</TableCell>
                        <TableCell className="text-right">{money(party.projectedPayableNpr)}</TableCell>
                        <TableCell className="text-right">{money(party.legacyPayableNpr)}</TableCell>
                        <TableCell className="text-right">{money(party.projectedReceivableNpr)}</TableCell>
                        <TableCell className="text-right">{money(party.legacyReceivableNpr)}</TableCell>
                        <TableCell>
                          <Badge variant={party.matchesLegacy ? "secondary" : "destructive"}>
                            {party.matchesLegacy ? "Matches" : "Review"}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle>{preview.nepaliAccountBalance.accountName} balance</CardTitle></CardHeader>
              <CardContent className="grid gap-3 sm:grid-cols-3">
                <div><p className="text-sm text-muted-foreground">Current</p><p className="font-semibold">{money(preview.nepaliAccountBalance.currentNpr)}</p></div>
                <div><p className="text-sm text-muted-foreground">After planned debit</p><p className="font-semibold">{money(preview.nepaliAccountBalance.projectedNpr)}</p></div>
                <div><p className="text-sm text-muted-foreground">Legacy export</p><p className="font-semibold">{money(preview.nepaliAccountBalance.legacyNpr)}</p></div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle>Safety checks</CardTitle></CardHeader>
              <CardContent className="space-y-3 text-sm">
                <p className="flex items-center gap-2">
                  {preview.checks.rowIdsConflictFree ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <AlertTriangle className="h-4 w-4 text-destructive" />}
                  No conflicting IDs: {preview.checks.rowIdsConflictFree ? "yes" : "no"}
                </p>
                <p className="flex items-center gap-2">
                  {preview.checks.referencesValid ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <AlertTriangle className="h-4 w-4 text-destructive" />}
                  Referenced parties and accounts exist: {preview.checks.referencesValid ? "yes" : "no"}
                </p>
                <p className="flex items-center gap-2">
                  {preview.checks.balancesMatchLegacy ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <AlertTriangle className="h-4 w-4 text-destructive" />}
                  Planned balances match the export: {preview.checks.balancesMatchLegacy ? "yes" : "no"}
                </p>
                {preview.checks.referenceIssues.map((issue) => (
                  <p key={issue} className="text-destructive" data-testid="text-reference-issue">{issue}</p>
                ))}
                <p className="border-t pt-3 text-muted-foreground">
                  No rows were inserted, updated, or deleted. The preview only includes the exact missing IDs from the uploaded export; unrelated database rows are untouched.
                </p>
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppLayout>
  );
}
