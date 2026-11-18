import { Router } from "express";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  walletNepaliAccountLedger,
  walletParties,
  walletPartyTransactions,
  walletUserAccountAccess,
  walletUserRoles,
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

    if (name === "walletmanager_party_balance_totals") {
      const nets = db.select({
        partyId: walletPartyTransactions.partyId,
        net: sql<string>`sum(case
          when ${walletPartyTransactions.entryType} = 'OUTGOING' then ${walletPartyTransactions.amountNpr}
          when ${walletPartyTransactions.entryType} = 'INCOMING' then -${walletPartyTransactions.amountNpr}
          else 0 end)`.as("net"),
      }).from(walletPartyTransactions).groupBy(walletPartyTransactions.partyId).as("party_nets");
      const [totals] = await db.select({
        receivable: sql<string>`coalesce(sum(greatest(${nets.net}, 0)), 0)`,
        payable: sql<string>`coalesce(sum(greatest(-${nets.net}, 0)), 0)`,
      }).from(nets);
      res.json({ data: [totals], error: null });
      return;
    }

    if (name === "walletmanager_party_balance_summary") {
      const ledger = db.select({
        partyId: walletPartyTransactions.partyId,
        net: sql<string>`sum(case
          when ${walletPartyTransactions.entryType} = 'OUTGOING' then ${walletPartyTransactions.amountNpr}
          when ${walletPartyTransactions.entryType} = 'INCOMING' then -${walletPartyTransactions.amountNpr}
          else 0 end)`.as("net"),
        entryCount: sql<number>`count(*)`.as("entry_count"),
        latestEntryDate: sql<Date | null>`max(${walletPartyTransactions.createdAt})`.as("latest_entry_date"),
      }).from(walletPartyTransactions).groupBy(walletPartyTransactions.partyId).as("party_ledger");
      const rows = await db.select({
        party_id: walletParties.id,
        party_name: walletParties.partyName,
        receivable: sql<string>`greatest(coalesce(${ledger.net}, 0), 0)`,
        payable: sql<string>`greatest(-coalesce(${ledger.net}, 0), 0)`,
        net: sql<string>`coalesce(${ledger.net}, 0)`,
        entry_count: sql<number>`coalesce(${ledger.entryCount}, 0)`,
        latest_entry_date: ledger.latestEntryDate,
      }).from(walletParties)
        .leftJoin(ledger, eq(walletParties.id, ledger.partyId))
        .orderBy(walletParties.partyName);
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
        !fromId || !toId ||
        !user.nepaliAccountIds.includes(fromId) ||
        !user.nepaliAccountIds.includes(toId)
      )) {
        res.status(403).json({ data: null, error: { message: "Both NPR accounts must be assigned to your user." } });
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
