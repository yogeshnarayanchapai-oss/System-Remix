import { Router } from "express";
import { randomUUID } from "node:crypto";
import { and, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  walletNepaliAccountLedger,
  walletNepaliAccounts,
  walletParties,
  walletPartyTransactions,
  walletPaypalAccounts,
  walletPaypalEmails,
  walletTransactions,
  walletUserActivityLogs,
  walletUsers,
} from "@workspace/db";
import { walletManagerMigrationRestoreData } from "../data/walletmanager-migration-restore";
import { requireWalletManagerAdmin } from "./walletmanager-auth";

const router = Router();
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview") }),
  z.object({ action: z.literal("apply"), confirmation: z.literal("RESTORE_MISSING_ROWS") }),
]);
const asRows = (rows: readonly Record<string, unknown>[]) =>
  rows as unknown as Array<Record<string, any>>;

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function cents(value: string | number | null | undefined): number {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
}

function npr(value: number): string {
  return (value / 100).toFixed(2);
}

function optionalText(value: unknown): string | null {
  return value == null || value === "" ? null : String(value);
}

function timestamp(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value.getTime();
  const parsed = new Date(String(value)).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function sameTimestamp(source: unknown, current: unknown): boolean {
  return timestamp(source) === timestamp(current);
}

function sameMoney(source: unknown, current: unknown, scale = 2): boolean {
  const factor = 10 ** scale;
  const sourceNumber = Number(source);
  const currentNumber = Number(current);
  return Number.isFinite(sourceNumber) && Number.isFinite(currentNumber) &&
    Math.round(sourceNumber * factor) === Math.round(currentNumber * factor);
}

function classifyRows(
  sourceRows: Array<Record<string, any>>,
  currentRows: Array<Record<string, any>>,
  matches: (source: Record<string, any>, current: Record<string, any>) => boolean,
) {
  const currentById = new Map(currentRows.map((row) => [row.id, row]));
  const missingIds: string[] = [];
  const alreadyPresentIds: string[] = [];
  const conflicts: string[] = [];

  for (const source of sourceRows) {
    const current = currentById.get(source.id);
    if (!current) missingIds.push(source.id);
    else if (matches(source, current)) alreadyPresentIds.push(source.id);
    else conflicts.push(source.id);
  }

  return {
    source: sourceRows.length,
    missing: missingIds.length,
    alreadyPresent: alreadyPresentIds.length,
    conflicts,
    missingIds,
    alreadyPresentIds,
  };
}

function transactionMatches(source: Record<string, any>, current: Record<string, any>): boolean {
  return source.id === current.id &&
    source.txn_date === current.txnDate &&
    source.txn_type === current.txnType &&
    source.party_id === current.partyId &&
    source.paypal_account_id === current.paypalAccountId &&
    optionalText(source.paypal_email_id) === optionalText(current.paypalEmailId) &&
    sameMoney(source.amount, current.amount) &&
    sameMoney(source.rate, current.rate, 4) &&
    sameMoney(source.total, current.total) &&
    optionalText(source.remark) === optionalText(current.remark) &&
    optionalText(source.reference_id) === optionalText(current.referenceId) &&
    optionalText(source.created_by) === optionalText(current.createdBy) &&
    sameTimestamp(source.created_at, current.createdAt) &&
    sameTimestamp(source.updated_at, current.updatedAt) &&
    (source.is_settled === "t") === current.isSettled &&
    sameTimestamp(source.settled_at, current.settledAt) &&
    optionalText(source.settlement_note) === optionalText(current.settlementNote);
}

function partyTransactionMatches(source: Record<string, any>, current: Record<string, any>): boolean {
  return source.id === current.id &&
    source.party_id === current.partyId &&
    source.entry_date === current.entryDate &&
    source.entry_type === current.entryType &&
    sameMoney(source.amount_npr, current.amountNpr) &&
    optionalText(source.remark) === optionalText(current.remark) &&
    optionalText(source.source_transaction_id) === optionalText(current.sourceTransactionId) &&
    sameTimestamp(source.created_at, current.createdAt) &&
    sameTimestamp(source.updated_at, current.updatedAt) &&
    optionalText(source.nepali_account_id) === optionalText(current.nepaliAccountId);
}

function nepaliLedgerMatches(source: Record<string, any>, current: Record<string, any>): boolean {
  return source.id === current.id &&
    source.nepali_account_id === current.nepaliAccountId &&
    source.entry_date === current.entryDate &&
    source.entry_type === current.entryType &&
    sameMoney(source.amount_npr, current.amountNpr) &&
    source.source_type === current.sourceType &&
    optionalText(source.source_id) === optionalText(current.sourceId) &&
    optionalText(source.remark) === optionalText(current.remark) &&
    sameTimestamp(source.created_at, current.createdAt) &&
    sameTimestamp(source.updated_at, current.updatedAt);
}

function partyBalance(incomingCents: number, outgoingCents: number) {
  return {
    receivable: npr(Math.max(outgoingCents - incomingCents, 0)),
    payable: npr(Math.max(incomingCents - outgoingCents, 0)),
  };
}

async function buildRestorePreview(queryDb: any): Promise<any> {
      const manifest = walletManagerMigrationRestoreData;
      const source = manifest.data;
      const transactions = asRows(source.transactions);
      const partyTransactions = asRows(source.party_transactions);
      const nepaliLedger = asRows(source.nepali_account_ledger);
      const transactionIds = transactions.map((row) => String(row.id));
      const partyTransactionIds = partyTransactions.map((row) => String(row.id));
      const nepaliLedgerIds = nepaliLedger.map((row) => String(row.id));

      const [
        currentTransactions,
        currentPartyTransactions,
        currentNepaliLedger,
      ] = await Promise.all([
        queryDb.select().from(walletTransactions).where(inArray(walletTransactions.id, transactionIds)),
        queryDb.select().from(walletPartyTransactions).where(inArray(walletPartyTransactions.id, partyTransactionIds)),
        queryDb.select().from(walletNepaliAccountLedger).where(inArray(walletNepaliAccountLedger.id, nepaliLedgerIds)),
      ]);

      const transactionStatus = classifyRows(transactions, currentTransactions, transactionMatches);
      const partyTransactionStatus = classifyRows(partyTransactions, currentPartyTransactions, partyTransactionMatches);
      const nepaliLedgerStatus = classifyRows(nepaliLedger, currentNepaliLedger, nepaliLedgerMatches);

      const partyIds = unique([
        ...transactions.map((row) => String(row.party_id)),
        ...partyTransactions.map((row) => String(row.party_id)),
      ]);
      const paypalAccountIds = unique(transactions.map((row) => optionalText(row.paypal_account_id)));
      const paypalEmailIds = unique(transactions.map((row) => optionalText(row.paypal_email_id)));
      const userIds = unique(transactions.map((row) => optionalText(row.created_by)));
      const nepaliAccountIds = unique([
        ...partyTransactions.map((row) => optionalText(row.nepali_account_id)),
        ...nepaliLedger.map((row) => optionalText(row.nepali_account_id)),
      ]);
      const sourceTransactionIds = unique(partyTransactions.map((row) => optionalText(row.source_transaction_id)));
      const sourcePartyTransactionIds = unique(nepaliLedger.map((row) => optionalText(row.source_id)));

      const [
        referencedParties,
        referencedPaypalAccounts,
        referencedPaypalEmails,
        referencedUsers,
        referencedNepaliAccounts,
        linkedTransactions,
        linkedPartyTransactions,
      ] = await Promise.all([
        queryDb.select({ id: walletParties.id, partyName: walletParties.partyName })
          .from(walletParties).where(inArray(walletParties.id, partyIds)),
        queryDb.select({ id: walletPaypalAccounts.id }).from(walletPaypalAccounts)
          .where(inArray(walletPaypalAccounts.id, paypalAccountIds)),
        paypalEmailIds.length
          ? queryDb.select({ id: walletPaypalEmails.id }).from(walletPaypalEmails)
            .where(inArray(walletPaypalEmails.id, paypalEmailIds))
          : Promise.resolve([]),
        userIds.length
          ? queryDb.select({ id: walletUsers.id }).from(walletUsers).where(inArray(walletUsers.id, userIds))
          : Promise.resolve([]),
        queryDb.select({ id: walletNepaliAccounts.id, name: walletNepaliAccounts.name,
          openingBalanceNpr: walletNepaliAccounts.openingBalanceNpr })
          .from(walletNepaliAccounts).where(inArray(walletNepaliAccounts.id, nepaliAccountIds)),
        sourceTransactionIds.length
          ? queryDb.select({ id: walletTransactions.id }).from(walletTransactions)
            .where(inArray(walletTransactions.id, sourceTransactionIds))
          : Promise.resolve([]),
        sourcePartyTransactionIds.length
          ? queryDb.select({ id: walletPartyTransactions.id }).from(walletPartyTransactions)
            .where(inArray(walletPartyTransactions.id, sourcePartyTransactionIds))
          : Promise.resolve([]),
      ]);

      const sourceTransactionIdSet = new Set(transactionIds);
      const sourcePartyTransactionIdSet = new Set(partyTransactionIds);
      const linkedTransactionIdSet = new Set(linkedTransactions.map((row: { id: string }) => row.id));
      const linkedPartyTransactionIdSet = new Set(linkedPartyTransactions.map((row: { id: string }) => row.id));
      const partyIdSet = new Set(referencedParties.map((row: { id: string }) => row.id));
      const paypalAccountIdSet = new Set(referencedPaypalAccounts.map((row: { id: string }) => row.id));
      const paypalEmailIdSet = new Set(referencedPaypalEmails.map((row: { id: string }) => row.id));
      const userIdSet = new Set(referencedUsers.map((row: { id: string }) => row.id));
      const nepaliAccountIdSet = new Set(referencedNepaliAccounts.map((row: { id: string }) => row.id));

      const referenceIssues: string[] = [];
      if (partyIds.some((id) => !partyIdSet.has(id))) referenceIssues.push("Some party references are missing.");
      if (paypalAccountIds.some((id) => !paypalAccountIdSet.has(id))) referenceIssues.push("Some USD wallet references are missing.");
      if (paypalEmailIds.some((id) => !paypalEmailIdSet.has(id))) referenceIssues.push("Some PayPal email references are missing.");
      if (userIds.some((id) => !userIdSet.has(id))) referenceIssues.push("Some creator references are missing.");
      if (nepaliAccountIds.some((id) => !nepaliAccountIdSet.has(id))) referenceIssues.push("Some NPR account references are missing.");
      if (sourceTransactionIds.some((id) => !sourceTransactionIdSet.has(id) && !linkedTransactionIdSet.has(id))) {
        referenceIssues.push("Some linked USD transaction references are missing.");
      }
      if (sourcePartyTransactionIds.some((id) => !sourcePartyTransactionIdSet.has(id) && !linkedPartyTransactionIdSet.has(id))) {
        referenceIssues.push("Some NPR ledger source references are missing.");
      }

      const affectedPartyIds = unique(partyTransactions.map((row) => String(row.party_id)));
      const expectedBalances = new Map<string, (typeof manifest.expected_party_balances)[number]>(
        manifest.expected_party_balances.map((row) => [row.party_id, row]),
      );
      const [affectedParties, currentPartyLedger] = await Promise.all([
        queryDb.select({ id: walletParties.id, partyName: walletParties.partyName })
          .from(walletParties).where(inArray(walletParties.id, affectedPartyIds)),
        queryDb.select().from(walletPartyTransactions).where(and(
          inArray(walletPartyTransactions.partyId, affectedPartyIds),
          lte(walletPartyTransactions.entryDate, "2026-11-18"),
        )),
      ]);
      const partyNames = new Map(affectedParties.map((party: { id: string; partyName: string }) => [party.id, party.partyName]));
      const totals = new Map(affectedPartyIds.map((id) => [id, { incoming: 0, outgoing: 0 }]));
      for (const row of currentPartyLedger) {
        const total = totals.get(row.partyId);
        if (!total) continue;
        if (row.entryType === "INCOMING") total.incoming += cents(row.amountNpr);
        else if (row.entryType === "OUTGOING") total.outgoing += cents(row.amountNpr);
      }
      for (const row of partyTransactions) {
        if (!partyTransactionStatus.missingIds.includes(String(row.id))) continue;
        const total = totals.get(String(row.party_id));
        if (!total) continue;
        if (row.entry_type === "INCOMING") total.incoming += cents(String(row.amount_npr));
        else if (row.entry_type === "OUTGOING") total.outgoing += cents(String(row.amount_npr));
      }

      const partyBalancePreview = affectedPartyIds.map((partyId) => {
        const current = currentPartyLedger.reduce((sum: { incoming: number; outgoing: number }, row: {
          partyId: string;
          entryType: string;
          amountNpr: string | number;
        }) => {
          if (row.partyId !== partyId) return sum;
          return {
            incoming: sum.incoming + (row.entryType === "INCOMING" ? cents(row.amountNpr) : 0),
            outgoing: sum.outgoing + (row.entryType === "OUTGOING" ? cents(row.amountNpr) : 0),
          };
        }, { incoming: 0, outgoing: 0 });
        const planned = totals.get(partyId) ?? { incoming: 0, outgoing: 0 };
        const currentBalance = partyBalance(current.incoming, current.outgoing);
        const projectedBalance = partyBalance(planned.incoming, planned.outgoing);
        const expected = expectedBalances.get(partyId);
        const expectedReceivable = npr(cents(expected?.receivable_npr));
        const expectedPayable = npr(cents(expected?.payable_npr));
        return {
          partyId,
          partyName: partyNames.get(partyId) ?? "Unknown party",
          currentReceivableNpr: currentBalance.receivable,
          currentPayableNpr: currentBalance.payable,
          projectedReceivableNpr: projectedBalance.receivable,
          projectedPayableNpr: projectedBalance.payable,
          legacyReceivableNpr: expectedReceivable,
          legacyPayableNpr: expectedPayable,
          matchesLegacy: projectedBalance.receivable === expectedReceivable &&
            projectedBalance.payable === expectedPayable,
        };
      });

      const legacyAccount = manifest.expected_nepali_account;
      const [nprAccount] = await queryDb.select().from(walletNepaliAccounts)
        .where(inArray(walletNepaliAccounts.id, [legacyAccount.id]));
      const currentAccountLedger = await queryDb.select().from(walletNepaliAccountLedger).where(and(
        inArray(walletNepaliAccountLedger.nepaliAccountId, [legacyAccount.id]),
        lte(walletNepaliAccountLedger.entryDate, "2026-11-18"),
      ));
      let accountBalanceCents = cents(nprAccount?.openingBalanceNpr);
      for (const row of currentAccountLedger) {
        const positive = row.entryType === "CREDIT" || row.entryType === "TRANSFER_IN";
        accountBalanceCents += cents(row.amountNpr) * (positive ? 1 : -1);
      }
      const nprRecord = nepaliLedger.find((row) => row.nepali_account_id === legacyAccount.id);
      const nprRecordIsMissing = Boolean(nprRecord && nepaliLedgerStatus.missingIds.includes(String(nprRecord.id)));
      const projectedAccountBalanceCents = accountBalanceCents +
        (nprRecordIsMissing && nprRecord?.entry_type === "CREDIT" ? cents(String(nprRecord.amount_npr)) :
          nprRecordIsMissing ? -cents(String(nprRecord?.amount_npr)) : 0);
      const expectedAccountBalance = npr( cents(legacyAccount.old_balance_npr) );
      const projectedAccountBalance = npr(projectedAccountBalanceCents);
      const accountMatchesLegacy = Boolean(nprAccount) && projectedAccountBalance === expectedAccountBalance;

      const noRowConflicts = !transactionStatus.conflicts.length &&
        !partyTransactionStatus.conflicts.length &&
        !nepaliLedgerStatus.conflicts.length;
      const balancesMatchLegacy = partyBalancePreview.every((row) => row.matchesLegacy) && accountMatchesLegacy;
      const blocked = !noRowConflicts || referenceIssues.length > 0 || !balancesMatchLegacy;
      const missingCount = transactionStatus.missing + partyTransactionStatus.missing + nepaliLedgerStatus.missing;
      const status = blocked ? "blocked" : missingCount === 0 ? "already_restored" : "ready_for_final_review";

      return {
        sourceExportGeneratedAt: manifest.source_generated_at,
        readOnly: true,
        status,
        tables: {
          transactions: { source: transactionStatus.source, missing: transactionStatus.missing,
            alreadyPresent: transactionStatus.alreadyPresent, conflicts: transactionStatus.conflicts.length,
            missingIds: transactionStatus.missingIds },
          partyTransactions: { source: partyTransactionStatus.source, missing: partyTransactionStatus.missing,
            alreadyPresent: partyTransactionStatus.alreadyPresent, conflicts: partyTransactionStatus.conflicts.length,
            missingIds: partyTransactionStatus.missingIds },
          nepaliAccountLedger: { source: nepaliLedgerStatus.source, missing: nepaliLedgerStatus.missing,
            alreadyPresent: nepaliLedgerStatus.alreadyPresent, conflicts: nepaliLedgerStatus.conflicts.length,
            missingIds: nepaliLedgerStatus.missingIds },
        },
        records: {
          usdTransactions: {
            count: transactions.length,
            amountUsd: npr(transactions.reduce((sum, row) => sum + cents(String(row.amount)), 0)),
            amountNpr: npr(transactions.reduce((sum, row) => sum + cents(String(row.total)), 0)),
          },
          partyLedger: {
            incomingNpr: npr(partyTransactions.filter((row) => row.entry_type === "INCOMING")
              .reduce((sum, row) => sum + cents(String(row.amount_npr)), 0)),
            outgoingNpr: npr(partyTransactions.filter((row) => row.entry_type === "OUTGOING")
              .reduce((sum, row) => sum + cents(String(row.amount_npr)), 0)),
          },
          nprLedger: nprRecord ? {
            accountName: legacyAccount.name,
            entryType: nprRecord.entry_type,
            amountNpr: npr(cents(String(nprRecord.amount_npr))),
          } : null,
        },
        parties: partyBalancePreview,
        nepaliAccountBalance: {
          accountName: legacyAccount.name,
          currentNpr: npr(accountBalanceCents),
          projectedNpr: projectedAccountBalance,
          legacyNpr: expectedAccountBalance,
          matchesLegacy: accountMatchesLegacy,
        },
        checks: {
          referencesValid: referenceIssues.length === 0,
          referenceIssues,
          rowIdsConflictFree: noRowConflicts,
          balancesMatchLegacy,
        },
      };
}

function timestampSql(value: string): any {
  return sql`${value}::timestamptz`;
}

async function insertMissingRestoreRows(tx: any, preview: any): Promise<{
  transactions: number;
  partyTransactions: number;
  nepaliAccountLedger: number;
}> {
  const source = walletManagerMigrationRestoreData.data;
  const transactions = asRows(source.transactions);
  const partyTransactions = asRows(source.party_transactions);
  const nepaliLedger = asRows(source.nepali_account_ledger);

  const insertTransactions = transactions.filter((row) => preview.tables.transactions.missingIds.includes(row.id));
  const insertPartyTransactions = partyTransactions.filter((row) => preview.tables.partyTransactions.missingIds.includes(row.id));
  const insertNepaliLedger = nepaliLedger.filter((row) => preview.tables.nepaliAccountLedger.missingIds.includes(row.id));

  const insertedTransactions = insertTransactions.length
    ? await tx.insert(walletTransactions).values(insertTransactions.map((row) => ({
      id: row.id,
      txnDate: row.txn_date,
      txnType: row.txn_type as "INCOMING" | "OUTGOING",
      partyId: row.party_id,
      paypalAccountId: row.paypal_account_id,
      paypalEmailId: optionalText(row.paypal_email_id),
      amount: row.amount,
      rate: row.rate,
      total: row.total,
      remark: optionalText(row.remark),
      referenceId: optionalText(row.reference_id),
      createdBy: optionalText(row.created_by),
      createdAt: timestampSql(row.created_at),
      updatedAt: timestampSql(row.updated_at),
      isSettled: row.is_settled === "t",
      settledAt: optionalText(row.settled_at) ? timestampSql(row.settled_at) : null,
      settlementNote: optionalText(row.settlement_note),
    }))).onConflictDoNothing({ target: walletTransactions.id }).returning({ id: walletTransactions.id })
    : [];

  const insertedPartyTransactions = insertPartyTransactions.length
    ? await tx.insert(walletPartyTransactions).values(insertPartyTransactions.map((row) => ({
      id: row.id,
      partyId: row.party_id,
      entryDate: row.entry_date,
      entryType: row.entry_type,
      amountNpr: row.amount_npr,
      remark: optionalText(row.remark),
      sourceTransactionId: optionalText(row.source_transaction_id),
      createdAt: timestampSql(row.created_at),
      updatedAt: timestampSql(row.updated_at),
      nepaliAccountId: optionalText(row.nepali_account_id),
    }))).onConflictDoNothing({ target: walletPartyTransactions.id }).returning({ id: walletPartyTransactions.id })
    : [];

  const insertedNepaliLedger = insertNepaliLedger.length
    ? await tx.insert(walletNepaliAccountLedger).values(insertNepaliLedger.map((row) => ({
      id: row.id,
      nepaliAccountId: row.nepali_account_id,
      entryDate: row.entry_date,
      entryType: row.entry_type as "CREDIT" | "DEBIT" | "TRANSFER_IN" | "TRANSFER_OUT",
      amountNpr: row.amount_npr,
      sourceType: row.source_type as "PARTY_RECEIVE" | "PARTY_PAY" | "TRANSFER",
      sourceId: optionalText(row.source_id),
      remark: optionalText(row.remark),
      createdAt: timestampSql(row.created_at),
      updatedAt: timestampSql(row.updated_at),
    }))).onConflictDoNothing({ target: walletNepaliAccountLedger.id }).returning({ id: walletNepaliAccountLedger.id })
    : [];

  return {
    transactions: insertedTransactions.length,
    partyTransactions: insertedPartyTransactions.length,
    nepaliAccountLedger: insertedNepaliLedger.length,
  };
}

router.post(
  "/walletmanager/functions/walletmanager-migration-restore",
  requireWalletManagerAdmin,
  async (req, res): Promise<void> => {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid migration restore request." });
      return;
    }

    if (parsed.data.action === "preview") {
      try {
        res.json(await buildRestorePreview(db));
      } catch (error) {
        req.log.error({ error }, "Wallet Manager migration preview failed");
        res.status(500).json({ error: "Could not generate the read-only migration preview." });
      }
      return;
    }

    try {
      const result = await db.transaction(async (tx) => {
        const before = await buildRestorePreview(tx);
        if (before.status === "blocked") {
          throw new Error("Restore blocked: IDs, references, or expected balances do not match.");
        }
        if (before.status === "already_restored") {
          return {
            status: "already_restored" as const,
            inserted: { transactions: 0, partyTransactions: 0, nepaliAccountLedger: 0 },
            preview: before,
          };
        }

        const inserted = await insertMissingRestoreRows(tx, before);
        const after = await buildRestorePreview(tx);
        if (after.status !== "already_restored") {
          throw new Error("Restore verification failed; transaction rolled back.");
        }
        const insertedTotal = inserted.transactions + inserted.partyTransactions + inserted.nepaliAccountLedger;
        if (insertedTotal > 0) {
          const actor = res.locals.walletManagerUser as { id: string; email: string };
          await tx.insert(walletUserActivityLogs).values({
            userId: actor.id,
            userEmail: actor.email,
            action: "MIGRATION_RESTORE_APPLIED",
            entityType: "walletmanager_migration_restore",
            entityId: randomUUID(),
            changes: inserted,
            meta: { sourceExportGeneratedAt: after.sourceExportGeneratedAt, status: after.status },
          });
        }

        return { status: "restored" as const, inserted, preview: after };
      }, { isolationLevel: "serializable" });

      res.json(result);
    } catch (error) {
      const cause = error as Error & { code?: string; constraint?: string };
      req.log.error({
        errorName: cause.name,
        errorMessage: cause.message,
        errorCode: cause.code,
        errorConstraint: cause.constraint,
      }, "Wallet Manager migration restore was blocked or rolled back");
      res.status(409).json({
        error: error instanceof Error ? error.message : "Restore was blocked; no changes were kept.",
      });
    }
  },
);

export default router;
