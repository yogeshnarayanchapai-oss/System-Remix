import { Router } from "express";
import { randomUUID } from "node:crypto";
import { and, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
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
  walletUserRoles,
  walletTransfers,
} from "@workspace/db";
import { requireWalletManagerAuth } from "./walletmanager-auth";

const router = Router();
const rpcBody = z.object({
  name: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()).default({}),
});

interface WalletManagerUser {
  id: string;
  role: "ADMIN" | "EDITOR";
  nepaliAccountIds: string[];
}

function userFrom(res: any): WalletManagerUser {
  return res.locals.walletManagerUser as WalletManagerUser;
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
