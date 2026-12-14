import { Router } from "express";
import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, lte, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  walletNepaliAccountLedger,
  walletNepaliAccounts,
  walletParties,
  walletPartyTransactions,
  walletPaypalAccounts,
  walletTransactions,
  walletUserAccountAccess,
  walletUserActivityLogs,
  walletUserRoles,
  walletTransfers,
} from "@workspace/db";
import { requireWalletManagerAuth } from "./walletmanager-auth";
import {
  EditValidationError,
  PERMISSION_DENIED,
  editTransaction,
  getEditHistory,
  listEditedRecords,
} from "../lib/walletmanager-edit-history";

const router = Router();
const rpcBody = z.object({
  name: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()).default({}),
});

interface WalletManagerUser {
  id: string;
  email: string;
  role: "ADMIN" | "EDITOR";
  paypalAccountIds: string[];
  nepaliAccountIds: string[];
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(Date.parse(value)));
const positiveNumber = z.union([z.number(), z.string().trim().min(1)])
  .transform((value) => Number(value))
  .refine((value) => Number.isFinite(value) && value > 0);
const editTransactionArgs = z.object({
  _id: z.string().uuid(),
  txn_date: isoDate,
  txn_type: z.enum(["INCOMING", "OUTGOING"]),
  party_id: z.string().uuid(),
  paypal_account_id: z.string().uuid(),
  paypal_email_id: z.string().uuid().nullable(),
  amount: positiveNumber,
  rate: positiveNumber,
  remark: z.string().max(5000).nullable().optional(),
});
const editHistoryArgs = z.object({
  _records: z.array(z.object({
    table_name: z.enum(["transactions", "party_transactions"]),
    record_id: z.string().uuid(),
  })).min(1).max(20),
});

function userFrom(res: any): WalletManagerUser {
  return res.locals.walletManagerUser as WalletManagerUser;
}

const dipeshPrimeRepair = {
  accountId: "80f40d8e-a57b-481a-9ea8-50ca9d00fb70",
  accountName: "Dipesh prime",
  rows: [
    {
      id: "71bc3248-966a-4ea2-9b3f-33251552443d",
      sourceId: "dff6ed5c-47e1-4a17-91ce-4744105610a0",
      entryDate: "2026-11-22",
      entryType: "CREDIT",
      amountNpr: "1975161.140000001",
      sourceType: "PARTY_RECEIVE",
      remark: "settle all",
    },
    {
      id: "0358f22c-21ed-46d0-87a7-e38a4885d0f5",
      sourceId: "01ed548d-1484-4995-920f-f6e990fd5a84",
      entryDate: "2026-11-22",
      entryType: "DEBIT",
      amountNpr: "18061.92",
      sourceType: "PARTY_PAY",
      remark: null,
    },
  ],
} as const;

type RepairDb = typeof db;

async function getDipeshPrimeBalance(tx: RepairDb | any, excludedRowIds: string[] = []) {
  const ledgerJoin = excludedRowIds.length
    ? and(
      eq(walletNepaliAccountLedger.nepaliAccountId, dipeshPrimeRepair.accountId),
      notInArray(walletNepaliAccountLedger.id, excludedRowIds),
    )
    : eq(walletNepaliAccountLedger.nepaliAccountId, dipeshPrimeRepair.accountId);

  const [summary] = await tx.select({
    balance: sql<string>`(
      ${walletNepaliAccounts.openingBalanceNpr}
      + COALESCE(SUM(
        CASE
          WHEN ${walletNepaliAccountLedger.entryType} IN ('CREDIT', 'TRANSFER_IN')
            THEN ${walletNepaliAccountLedger.amountNpr}
          ELSE -${walletNepaliAccountLedger.amountNpr}
        END
      ), 0)
    )::text`,
  })
    .from(walletNepaliAccounts)
    .leftJoin(walletNepaliAccountLedger, ledgerJoin)
    .where(eq(walletNepaliAccounts.id, dipeshPrimeRepair.accountId))
    .groupBy(walletNepaliAccounts.id, walletNepaliAccounts.openingBalanceNpr);

  return summary?.balance ?? null;
}

async function inspectDipeshPrimeOrphans(tx: RepairDb | any) {
  const expectedIds = dipeshPrimeRepair.rows.map((row) => row.id);
  const rows = await tx.select({
    id: walletNepaliAccountLedger.id,
    accountId: walletNepaliAccountLedger.nepaliAccountId,
    entryDate: walletNepaliAccountLedger.entryDate,
    entryType: walletNepaliAccountLedger.entryType,
    amountNpr: walletNepaliAccountLedger.amountNpr,
    sourceType: walletNepaliAccountLedger.sourceType,
    sourceId: walletNepaliAccountLedger.sourceId,
    remark: walletNepaliAccountLedger.remark,
    createdAt: walletNepaliAccountLedger.createdAt,
  })
    .from(walletNepaliAccountLedger)
    .where(inArray(walletNepaliAccountLedger.id, expectedIds))
    .for("update");

  const currentBalance = await getDipeshPrimeBalance(tx);
  const projectedBalance = await getDipeshPrimeBalance(tx, expectedIds);
  const matchesExpected = rows.length === dipeshPrimeRepair.rows.length &&
    dipeshPrimeRepair.rows.every((expected) => {
      const actual = rows.find((row: { id: string }) => row.id === expected.id);
      return actual
        && actual.accountId === dipeshPrimeRepair.accountId
        && actual.entryDate === expected.entryDate
        && actual.entryType === expected.entryType
        && String(actual.amountNpr) === expected.amountNpr
        && actual.sourceType === expected.sourceType
        && actual.sourceId === expected.sourceId
        && (actual.remark ?? null) === expected.remark;
    });

  const parents = await tx.select({ id: walletPartyTransactions.id })
    .from(walletPartyTransactions)
    .where(inArray(walletPartyTransactions.id, dipeshPrimeRepair.rows.map((row) => row.sourceId)));

  let status: "ready" | "already_repaired" | "blocked" = "ready";
  let reason: string | null = null;
  if (currentBalance === null) {
    status = "blocked";
    reason = "The Dipesh prime account was not found in this database. Nothing was changed.";
  } else if (rows.length === 0) {
    status = "already_repaired";
    reason = "No targeted rows were found in this database. If this is the published app, the repair may already be complete.";
  } else if (!matchesExpected) {
    status = "blocked";
    reason = "The live rows no longer match the verified records. Nothing was changed.";
  } else if (parents.length > 0) {
    status = "blocked";
    reason = "At least one party entry now exists for these ledger rows. Nothing was changed.";
  }

  return {
    accountName: dipeshPrimeRepair.accountName,
    status,
    reason,
    currentBalance,
    projectedBalance,
    rows: rows.map((row: {
      id: string;
      entryDate: string;
      entryType: string;
      amountNpr: string;
      sourceType: string;
      sourceId: string | null;
      remark: string | null;
      createdAt: Date;
    }) => ({
      id: row.id,
      entryDate: row.entryDate,
      entryType: row.entryType,
      amountNpr: String(row.amountNpr),
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      remark: row.remark,
      createdAt: row.createdAt,
    })),
  };
}

async function getEffectivePartyLedgerEntries() {
  const [ledgerEntries, usdTransactions] = await Promise.all([
    db.select({
      partyId: walletPartyTransactions.partyId,
      entryType: walletPartyTransactions.entryType,
      amountNpr: walletPartyTransactions.amountNpr,
      entryDate: walletPartyTransactions.entryDate,
      createdAt: walletPartyTransactions.createdAt,
      sourceTransactionId: walletPartyTransactions.sourceTransactionId,
    }).from(walletPartyTransactions),
    db.select({
      id: walletTransactions.id,
      partyId: walletTransactions.partyId,
      entryType: walletTransactions.txnType,
      amountNpr: walletTransactions.total,
      entryDate: walletTransactions.txnDate,
      createdAt: walletTransactions.createdAt,
    }).from(walletTransactions),
  ]);

  const linkedTransactionIds = new Set(
    ledgerEntries.map((entry) => entry.sourceTransactionId).filter((id): id is string => !!id),
  );
  const legacyMatches = new Map<string, number>();
  const signature = (partyId: string, entryDate: unknown, entryType: string, amount: unknown) =>
    `${partyId}|${String(entryDate)}|${entryType}|${Number(amount).toFixed(2)}`;
  for (const entry of ledgerEntries) {
    if (entry.sourceTransactionId) continue;
    const key = signature(entry.partyId, entry.entryDate, entry.entryType, entry.amountNpr);
    legacyMatches.set(key, (legacyMatches.get(key) ?? 0) + 1);
  }

  const missingUsdEntries = [];
  for (const transaction of usdTransactions) {
    if (!transaction.partyId || linkedTransactionIds.has(transaction.id)) continue;
    const key = signature(
      transaction.partyId,
      transaction.entryDate,
      transaction.entryType,
      transaction.amountNpr,
    );
    const legacyMatchCount = legacyMatches.get(key) ?? 0;
    if (legacyMatchCount > 0) {
      legacyMatches.set(key, legacyMatchCount - 1);
      continue;
    }
    missingUsdEntries.push({
      partyId: transaction.partyId,
      entryType: transaction.entryType,
      amountNpr: transaction.amountNpr,
      entryDate: transaction.entryDate,
      createdAt: transaction.createdAt,
      sourceTransactionId: transaction.id,
    });
  }

  return [...ledgerEntries, ...missingUsdEntries];
}

router.post("/walletmanager/rpc", requireWalletManagerAuth, async (req, res): Promise<void> => {
  const parsed = rpcBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ data: null, error: { message: "Invalid operation request." } });
    return;
  }
  const { name, args } = parsed.data;
  const user = userFrom(res);

  try {
    if (name === "walletmanager_dipesh_prime_ledger_repair") {
      if (user.role !== "ADMIN") {
        res.status(403).json({ data: null, error: { message: "Only admins can repair the NPR ledger." } });
        return;
      }

      const action = args._action;
      if (action !== "preview" && action !== "apply") {
        res.status(400).json({ data: null, error: { message: "Choose a valid repair action." } });
        return;
      }

      if (action === "preview") {
        const preview = await db.transaction((tx) => inspectDipeshPrimeOrphans(tx));
        res.json({ data: preview, error: null });
        return;
      }

      const result = await db.transaction(async (tx) => {
        const preview = await inspectDipeshPrimeOrphans(tx);
        if (preview.status !== "ready") {
          return { status: preview.status, preview };
        }

        const deleted = await tx.delete(walletNepaliAccountLedger)
          .where(inArray(walletNepaliAccountLedger.id, dipeshPrimeRepair.rows.map((row) => row.id)))
          .returning({ id: walletNepaliAccountLedger.id });
        if (deleted.length !== dipeshPrimeRepair.rows.length) {
          throw new Error("Repair did not remove the exact expected rows.");
        }

        const balanceAfter = await getDipeshPrimeBalance(tx);
        await tx.insert(walletUserActivityLogs).values({
          userId: user.id,
          userEmail: user.email,
          action: "ORPHAN_NPR_LEDGER_REPAIR",
          entityType: "nepali_account_ledger",
          entityId: dipeshPrimeRepair.accountId,
          changes: {
            deletedRowIds: deleted.map((row) => row.id),
            balanceBefore: preview.currentBalance,
            balanceAfter,
          },
          meta: {
            accountName: dipeshPrimeRepair.accountName,
            reason: "Remove only the two verified orphan party-ledger mirrors.",
            sourceIds: dipeshPrimeRepair.rows.map((row) => row.sourceId),
          },
        });

        return {
          status: "repaired" as const,
          accountName: dipeshPrimeRepair.accountName,
          deletedCount: deleted.length,
          balanceBefore: preview.currentBalance,
          balanceAfter,
        };
      }, { isolationLevel: "serializable" });

      if (result.status === "blocked") {
        res.status(409).json({
          data: result.preview,
          error: { message: result.preview.reason ?? "Repair was blocked; no rows were changed." },
        });
        return;
      }
      res.json({ data: result, error: null });
      return;
    }

    if (name === "walletmanager_edit_transaction") {
      const parsedArgs = editTransactionArgs.safeParse(args);
      if (!parsedArgs.success) {
        res.status(400).json({ data: null, error: { message: "Invalid transaction details." } });
        return;
      }
      const input = parsedArgs.data;
      try {
        const result = await editTransaction(user, {
          id: input._id,
          txnDate: input.txn_date,
          txnType: input.txn_type,
          partyId: input.party_id,
          paypalAccountId: input.paypal_account_id,
          paypalEmailId: input.paypal_email_id,
          amount: input.amount,
          rate: input.rate,
          remark: input.remark?.trim() ? input.remark : null,
        });
        res.json({ data: result, error: null });
      } catch (error) {
        if (error instanceof Error && error.message === PERMISSION_DENIED) {
          res.status(403).json({ data: null, error: { message: "You do not have access to this account." } });
          return;
        }
        if (error instanceof EditValidationError) {
          res.status(400).json({ data: null, error: { message: error.message } });
          return;
        }
        throw error;
      }
      return;
    }

    if (name === "walletmanager_edited_records") {
      res.json({ data: await listEditedRecords(user), error: null });
      return;
    }

    if (name === "walletmanager_edit_history") {
      const parsedArgs = editHistoryArgs.safeParse(args);
      if (!parsedArgs.success) {
        res.status(400).json({ data: null, error: { message: "Invalid history request." } });
        return;
      }
      res.json({ data: await getEditHistory(user, parsedArgs.data._records), error: null });
      return;
    }

    if (name === "walletmanager_daily_usd_totals") {
      // All-account daily totals (aggregates only), identical for every role.
      const startDate = args.start_date;
      const endDate = args.end_date;
      if (typeof startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
          typeof endDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        res.status(400).json({ data: null, error: { message: "A valid date range is required." } });
        return;
      }
      const rows = await db.select({
        txn_date: walletTransactions.txnDate,
        incoming: sql<string>`coalesce(sum(case when ${walletTransactions.txnType} = 'INCOMING' then ${walletTransactions.amount} else 0 end), 0)`,
        outgoing: sql<string>`coalesce(sum(case when ${walletTransactions.txnType} = 'OUTGOING' then ${walletTransactions.amount} else 0 end), 0)`,
      }).from(walletTransactions)
        .where(and(gte(walletTransactions.txnDate, startDate), lte(walletTransactions.txnDate, endDate)))
        .groupBy(walletTransactions.txnDate);
      res.json({
        data: rows.map((row) => ({
          txn_date: row.txn_date,
          incoming: Number(row.incoming) || 0,
          outgoing: Number(row.outgoing) || 0,
        })),
        error: null,
      });
      return;
    }

    if (name === "get_user_role") {
      const targetId = args._user_id;
      if (typeof targetId !== "string" || (targetId !== user.id && user.role !== "ADMIN")) {
        res.status(403).json({ data: null, error: { message: "You cannot inspect this role." } });
        return;
      }
      const [record] = await db.select({ role: walletUserRoles.role })
        .from(walletUserRoles)
        .where(eq(walletUserRoles.userId, targetId))
        .limit(1);
      res.json({ data: record?.role ?? "EDITOR", error: null });
      return;
    }

    if (name === "walletmanager_party_analytics") {
      const startDate = args.start_date;
      const endDate = args.end_date;
      const isValidDate = (value: unknown): value is string =>
        typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
      if ((startDate != null && !isValidDate(startDate)) || (endDate != null && !isValidDate(endDate))) {
        res.status(400).json({ data: null, error: { message: "A valid analytics date range is required." } });
        return;
      }
      const conditions = [isNotNull(walletTransactions.partyId)];
      if (isValidDate(startDate)) conditions.push(gte(walletTransactions.txnDate, startDate));
      if (isValidDate(endDate)) conditions.push(lte(walletTransactions.txnDate, endDate));
      const rows = await db.select({
        partyId: walletTransactions.partyId,
        partyName: walletParties.partyName,
        count: sql<number>`count(*)::int`.as("txn_count"),
        volume: sql<string>`coalesce(sum(${walletTransactions.amount}), 0)`.as("volume"),
      }).from(walletTransactions)
        .innerJoin(walletParties, eq(walletTransactions.partyId, walletParties.id))
        .where(and(...conditions))
        .groupBy(walletTransactions.partyId, walletParties.partyName);
      const data = rows.map((row) => {
        const count = Number(row.count) || 0;
        const volume = Number(row.volume) || 0;
        return {
          party_id: row.partyId,
          party_name: row.partyName,
          txn_count: count,
          volume,
          avg_per_txn: count ? volume / count : 0,
        };
      });
      res.json({ data, error: null });
      return;
    }

    if (name === "walletmanager_party_balance_totals") {
      const entries = await getEffectivePartyLedgerEntries();
      const netByParty = new Map<string, number>();
      for (const entry of entries) {
        const amountCents = Math.round((Number(entry.amountNpr) || 0) * 100);
        const signedAmount = entry.entryType === "OUTGOING" ? amountCents
          : entry.entryType === "INCOMING" ? -amountCents
          : 0;
        netByParty.set(entry.partyId, (netByParty.get(entry.partyId) ?? 0) + signedAmount);
      }
      const totals = { receivable: 0, payable: 0 };
      for (const net of netByParty.values()) {
        if (net > 0) totals.receivable += net;
        else if (net < 0) totals.payable += Math.abs(net);
      }
      res.json({ data: [{ receivable: totals.receivable / 100, payable: totals.payable / 100 }], error: null });
      return;
    }

    if (name === "walletmanager_global_dashboard_totals") {
      const startDate = args.start_date;
      const endDate = args.end_date;
      if (typeof startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
          typeof endDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        res.status(400).json({ data: null, error: { message: "A valid dashboard date range is required." } });
        return;
      }

      const [transactions, accounts, transfers, nepaliAccounts, nepaliLedger] = await Promise.all([
        db.select().from(walletTransactions),
        db.select().from(walletPaypalAccounts),
        db.select().from(walletTransfers),
        db.select().from(walletNepaliAccounts),
        db.select().from(walletNepaliAccountLedger),
      ]);
      const periodTransactions = transactions.filter((row) => row.txnDate >= startDate && row.txnDate <= endDate);
      const incoming = periodTransactions.filter((row) => row.txnType === "INCOMING");
      const outgoing = periodTransactions.filter((row) => row.txnType === "OUTGOING");
      const totalIncomingUsd = incoming.reduce((sum, row) => sum + Number(row.amount), 0);
      const totalOutgoingUsd = outgoing.reduce((sum, row) => sum + Number(row.amount), 0);
      const weightedAvgIncomingRate = totalIncomingUsd
        ? incoming.reduce((sum, row) => sum + Number(row.amount) * Number(row.rate), 0) / totalIncomingUsd
        : (() => {
            const previous = transactions
              .filter((row) => row.txnType === "INCOMING" && row.txnDate < startDate)
              .sort((a, b) => b.txnDate.localeCompare(a.txnDate))
              .slice(0, 100);
            const amount = previous.reduce((sum, row) => sum + Number(row.amount), 0);
            return amount
              ? previous.reduce((sum, row) => sum + Number(row.amount) * Number(row.rate), 0) / amount
              : 0;
          })();
      const weightedAvgOutgoingRate = totalOutgoingUsd
        ? outgoing.reduce((sum, row) => sum + Number(row.amount) * Number(row.rate), 0) / totalOutgoingUsd
        : 0;

      const walletBalances = new Map(accounts.map((account) => [account.id, Number(account.openingBalanceAmount) || 0]));
      for (const row of transactions) {
        const amount = Number(row.amount) || 0;
        walletBalances.set(row.paypalAccountId, (walletBalances.get(row.paypalAccountId) ?? 0) +
          (row.txnType === "INCOMING" ? amount : -amount));
      }
      for (const row of transfers) {
        if (row.toWalletId) {
          walletBalances.set(row.toWalletId, (walletBalances.get(row.toWalletId) ?? 0) + (Number(row.amount) || 0));
        }
        if (row.fromWalletId) {
          walletBalances.set(row.fromWalletId, (walletBalances.get(row.fromWalletId) ?? 0) - (Number(row.total) || 0));
        }
      }
      let activeBalanceUsd = 0;
      let inactiveBalanceUsd = 0;
      for (const account of accounts) {
        const balance = walletBalances.get(account.id) ?? 0;
        if (account.isActive) activeBalanceUsd += balance;
        else inactiveBalanceUsd += balance;
      }

      const nprLedgerTotals = new Map<string, number>();
      for (const row of nepaliLedger) {
        const amount = Number(row.amountNpr) || 0;
        const sign = row.entryType === "CREDIT" || row.entryType === "TRANSFER_IN" ? 1 : -1;
        nprLedgerTotals.set(row.nepaliAccountId, (nprLedgerTotals.get(row.nepaliAccountId) ?? 0) + sign * amount);
      }
      const totalNprBalance = nepaliAccounts
        .filter((account) => account.status === "ACTIVE")
        .reduce((sum, account) => sum + (Number(account.openingBalanceNpr) || 0) +
          (nprLedgerTotals.get(account.id) ?? 0), 0);

      const profitNpr = totalOutgoingUsd > 0 && weightedAvgIncomingRate > 0
        ? totalOutgoingUsd * (weightedAvgOutgoingRate - weightedAvgIncomingRate)
        : 0;
      res.json({
        data: [{
          totalIncomingUsd,
          totalOutgoingUsd,
          receivedUsd: totalIncomingUsd,
          sentUsd: totalOutgoingUsd,
          weightedAvgIncomingRate,
          weightedAvgOutgoingRate,
          profitNpr,
          activeBalanceUsd,
          inactiveBalanceUsd,
          totalBalanceUsd: activeBalanceUsd + inactiveBalanceUsd,
          walletCount: accounts.length,
          totalNprBalance,
        }],
        error: null,
      });
      return;
    }

    if (name === "walletmanager_party_balance_summary") {
      const [parties, entries] = await Promise.all([
        db.select({ id: walletParties.id, partyName: walletParties.partyName }).from(walletParties),
        getEffectivePartyLedgerEntries(),
      ]);
      const summaryByParty = new Map<string, {
        netCents: number;
        entryCount: number;
        latestEntryDate: string | null;
      }>();
      for (const entry of entries) {
        const current = summaryByParty.get(entry.partyId) ?? {
          netCents: 0,
          entryCount: 0,
          latestEntryDate: null,
        };
        const amountCents = Math.round((Number(entry.amountNpr) || 0) * 100);
        if (entry.entryType === "OUTGOING") current.netCents += amountCents;
        else if (entry.entryType === "INCOMING") current.netCents -= amountCents;
        current.entryCount += 1;
        const createdAt = entry.createdAt ? new Date(entry.createdAt).toISOString() : null;
        if (createdAt && (!current.latestEntryDate || createdAt > current.latestEntryDate)) {
          current.latestEntryDate = createdAt;
        }
        summaryByParty.set(entry.partyId, current);
      }
      const rows = parties
        .sort((a, b) => a.partyName.localeCompare(b.partyName))
        .map((party) => {
          const summary = summaryByParty.get(party.id);
          const net = (summary?.netCents ?? 0) / 100;
          return {
            party_id: party.id,
            party_name: party.partyName,
            receivable: Math.max(net, 0),
            payable: Math.max(-net, 0),
            net,
            entry_count: summary?.entryCount ?? 0,
            latest_entry_date: summary?.latestEntryDate ?? null,
          };
        });
      res.json({ data: rows, error: null });
      return;
    }

    if (name === "walletmanager_create_npr_transfer") {
      const fromId = args._from_account_id == null ? null : String(args._from_account_id);
      const toId = args._to_account_id == null ? null : String(args._to_account_id);
      const amountText = typeof args._amount_npr === "string" || typeof args._amount_npr === "number"
        ? String(args._amount_npr)
        : "";
      const amount = Number(amountText);
      const transferDate = typeof args._transfer_date === "string" ? args._transfer_date : "";
      const remark = typeof args._remark === "string" ? args._remark.trim() || null : null;
      if (!Number.isFinite(amount) || amount <= 0 || (!fromId && !toId) || (fromId && fromId === toId) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(transferDate)) {
        res.status(400).json({ data: null, error: { message: "Invalid transfer details." } });
        return;
      }
      if (user.role !== "ADMIN" && (
        (!fromId && !toId) ||
        (fromId !== null && !user.nepaliAccountIds.includes(fromId)) ||
        (toId !== null && !user.nepaliAccountIds.includes(toId))
      )) {
        res.status(403).json({ data: null, error: { message: "Each selected NPR account must be assigned to your user." } });
        return;
      }
      const sourceId = randomUUID();
      await db.transaction(async (tx) => {
        if (fromId) {
          await tx.insert(walletNepaliAccountLedger).values({
            nepaliAccountId: fromId,
            entryDate: transferDate,
            entryType: "TRANSFER_OUT",
            amountNpr: amountText,
            sourceType: "TRANSFER",
            sourceId,
            remark,
          });
        }
        if (toId) {
          await tx.insert(walletNepaliAccountLedger).values({
            nepaliAccountId: toId,
            entryDate: transferDate,
            entryType: "TRANSFER_IN",
            amountNpr: amountText,
            sourceType: "TRANSFER",
            sourceId,
            remark,
          });
        }
      });
      res.json({ data: sourceId, error: null });
      return;
    }

    if (name === "walletmanager_replace_user_account_access") {
      if (user.role !== "ADMIN") {
        res.status(403).json({ data: null, error: { message: "Only admins can change wallet access." } });
        return;
      }
      const targetId = typeof args._target_user_id === "string" ? args._target_user_id : "";
      const paypalIds = z.array(z.string().uuid()).safeParse(args._paypal_account_ids ?? []);
      const nepaliIds = z.array(z.string().uuid()).safeParse(args._nepali_account_ids ?? []);
      if (!z.string().uuid().safeParse(targetId).success || !paypalIds.success || !nepaliIds.success) {
        res.status(400).json({ data: null, error: { message: "Invalid wallet access values." } });
        return;
      }
      await db.transaction(async (tx) => {
        await tx.delete(walletUserAccountAccess).where(eq(walletUserAccountAccess.userId, targetId));
        const rows = [
          ...[...new Set(paypalIds.data)].map((paypalAccountId) => ({ userId: targetId, paypalAccountId })),
          ...[...new Set(nepaliIds.data)].map((nepaliAccountId) => ({ userId: targetId, nepaliAccountId })),
        ];
        if (rows.length) await tx.insert(walletUserAccountAccess).values(rows);
      });
      res.json({ data: null, error: null });
      return;
    }

    res.status(404).json({ data: null, error: { message: "Unknown Wallet Manager operation." } });
  } catch (error) {
    req.log.warn({ error }, "Wallet Manager RPC failed");
    res.status(400).json({ data: null, error: { message: "Wallet Manager operation failed." } });
  }
});

export default router;
