import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  db,
  walletEditHistory,
  walletNepaliAccountLedger,
  walletNepaliAccounts,
  walletParties,
  walletPartyTransactions,
  walletPaypalAccounts,
  walletPaypalEmails,
  walletTransactions,
} from "@workspace/db";

export interface EditUser {
  id: string;
  email: string;
  role: "ADMIN" | "EDITOR";
  paypalAccountIds: string[];
  nepaliAccountIds: string[];
}

export type EditHistoryTable = "transactions" | "party_transactions";

export interface FieldChange {
  field: string;
  old: unknown;
  new: unknown;
  old_label?: string | null;
  new_label?: string | null;
}

export const PERMISSION_DENIED = "You do not have permission to change this data.";

export class EditValidationError extends Error {}

const TRACKED_FIELDS: Record<EditHistoryTable, string[]> = {
  transactions: [
    "txn_date",
    "txn_type",
    "party_id",
    "paypal_account_id",
    "paypal_email_id",
    "amount",
    "rate",
    "total",
    "remark",
    "reference_id",
  ],
  party_transactions: [
    "entry_date",
    "entry_type",
    "amount_npr",
    "remark",
    "nepali_account_id",
    "party_id",
  ],
};
const NUMERIC_FIELDS = new Set(["amount", "rate", "total", "amount_npr"]);
const OPTIONAL_TEXT_FIELDS = new Set(["remark", "reference_id"]);

let ensureTablePromise: Promise<void> | null = null;

/**
 * The table is defined in the Drizzle schema (pushed by `pnpm --filter db push`).
 * This idempotent guard keeps edits working on a database that has not been
 * pushed yet; the definition matches the Drizzle schema exactly.
 */
export function ensureEditHistoryTable(): Promise<void> {
  ensureTablePromise ??= (async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "wm_edit_history" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "table_name" text NOT NULL,
        "record_id" uuid NOT NULL,
        "edited_by" uuid NOT NULL,
        "edited_by_email" text NOT NULL,
        "edited_at" timestamp with time zone DEFAULT now() NOT NULL,
        "changes" jsonb NOT NULL
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS "wm_edit_history_record_idx"
      ON "wm_edit_history" USING btree ("table_name", "record_id")
    `);
  })().catch((error) => {
    ensureTablePromise = null;
    throw error;
  });
  return ensureTablePromise;
}

function accountScope(column: any, ids: string[]): any {
  return ids.length ? inArray(column, ids) : sql`false`;
}

export function transactionRowToApi(row: typeof walletTransactions.$inferSelect): Record<string, unknown> {
  return {
    txn_date: row.txnDate,
    txn_type: row.txnType,
    party_id: row.partyId,
    paypal_account_id: row.paypalAccountId,
    paypal_email_id: row.paypalEmailId,
    amount: row.amount,
    rate: row.rate,
    total: row.total,
    remark: row.remark,
    reference_id: row.referenceId,
  };
}

export function partyEntryRowToApi(row: typeof walletPartyTransactions.$inferSelect): Record<string, unknown> {
  return {
    entry_date: row.entryDate,
    entry_type: row.entryType,
    amount_npr: row.amountNpr,
    remark: row.remark,
    nepali_account_id: row.nepaliAccountId,
    party_id: row.partyId,
  };
}

function normalize(field: string, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (NUMERIC_FIELDS.has(field)) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  if (OPTIONAL_TEXT_FIELDS.has(field) && typeof value === "string" && value.trim() === "") return null;
  return value;
}

/** Only the fields whose value really changed. */
export function diffRows(
  tableName: EditHistoryTable,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of TRACKED_FIELDS[tableName]) {
    const oldValue = normalize(field, before[field]);
    const newValue = normalize(field, after[field]);
    if (oldValue === newValue) continue;
    changes.push({ field, old: oldValue, new: newValue });
  }
  return changes;
}

/** Store readable names next to ids, so history stays readable after renames. */
async function attachLabels(tx: any, changes: FieldChange[]): Promise<void> {
  const idsFor = (field: string) => [...new Set(changes
    .filter((change) => change.field === field)
    .flatMap((change) => [change.old, change.new])
    .filter((value): value is string => typeof value === "string"))];

  const lookups: Array<[string, Promise<Map<string, string>>]> = [];
  const partyIds = idsFor("party_id");
  if (partyIds.length) {
    lookups.push(["party_id", tx.select({ id: walletParties.id, label: walletParties.partyName })
      .from(walletParties).where(inArray(walletParties.id, partyIds))
      .then((rows: Array<{ id: string; label: string }>) => new Map(rows.map((row) => [row.id, row.label])))]);
  }
  const walletIds = idsFor("paypal_account_id");
  if (walletIds.length) {
    lookups.push(["paypal_account_id", tx.select({ id: walletPaypalAccounts.id, label: walletPaypalAccounts.paypalName })
      .from(walletPaypalAccounts).where(inArray(walletPaypalAccounts.id, walletIds))
      .then((rows: Array<{ id: string; label: string }>) => new Map(rows.map((row) => [row.id, row.label])))]);
  }
  const emailIds = idsFor("paypal_email_id");
  if (emailIds.length) {
    lookups.push(["paypal_email_id", tx.select({ id: walletPaypalEmails.id, label: walletPaypalEmails.email })
      .from(walletPaypalEmails).where(inArray(walletPaypalEmails.id, emailIds))
      .then((rows: Array<{ id: string; label: string }>) => new Map(rows.map((row) => [row.id, row.label])))]);
  }
  const nprIds = idsFor("nepali_account_id");
  if (nprIds.length) {
    lookups.push(["nepali_account_id", tx.select({ id: walletNepaliAccounts.id, label: walletNepaliAccounts.name })
      .from(walletNepaliAccounts).where(inArray(walletNepaliAccounts.id, nprIds))
      .then((rows: Array<{ id: string; label: string }>) => new Map(rows.map((row) => [row.id, row.label])))]);
  }

  for (const [field, promise] of lookups) {
    const labels = await promise;
    for (const change of changes) {
      if (change.field !== field) continue;
      change.old_label = typeof change.old === "string" ? labels.get(change.old) ?? null : null;
      change.new_label = typeof change.new === "string" ? labels.get(change.new) ?? null : null;
    }
  }
}

export async function insertEditHistory(
  tx: any,
  tableName: EditHistoryTable,
  recordId: string,
  user: EditUser,
  changes: FieldChange[],
): Promise<void> {
  if (!changes.length) return;
  await attachLabels(tx, changes);
  await tx.insert(walletEditHistory).values({
    tableName,
    recordId,
    editedBy: user.id,
    editedByEmail: user.email,
    changes,
  });
}

/** Write one history row per edited record, comparing rows by id. */
export async function recordRowEdits(
  tx: any,
  tableName: EditHistoryTable,
  beforeRows: any[],
  afterRows: any[],
  user: EditUser,
): Promise<void> {
  const toApi = tableName === "transactions" ? transactionRowToApi : partyEntryRowToApi;
  const beforeById = new Map(beforeRows.map((row) => [row.id as string, row]));
  for (const after of afterRows) {
    const before = beforeById.get(after.id);
    if (!before) continue;
    await insertEditHistory(tx, tableName, after.id, user, diffRows(tableName, toApi(before), toApi(after)));
  }
}

async function accessibleTransactionIds(user: EditUser, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const where = user.role === "ADMIN"
    ? inArray(walletTransactions.id, ids)
    : and(inArray(walletTransactions.id, ids), accountScope(walletTransactions.paypalAccountId, user.paypalAccountIds));
  const rows = await db.select({ id: walletTransactions.id }).from(walletTransactions).where(where);
  return new Set(rows.map((row) => row.id));
}

/** Same rule as the party ledger list: own NPR account, own USD wallet, or no account at all. */
async function accessiblePartyEntryIds(user: EditUser, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const base = db.select({ id: walletPartyTransactions.id })
    .from(walletPartyTransactions)
    .leftJoin(walletTransactions, eq(walletTransactions.id, walletPartyTransactions.sourceTransactionId));
  const rows = user.role === "ADMIN"
    ? await base.where(inArray(walletPartyTransactions.id, ids))
    : await base.where(and(
      inArray(walletPartyTransactions.id, ids),
      or(
        accountScope(walletPartyTransactions.nepaliAccountId, user.nepaliAccountIds),
        accountScope(walletTransactions.paypalAccountId, user.paypalAccountIds),
        and(isNull(walletPartyTransactions.nepaliAccountId), isNull(walletPartyTransactions.sourceTransactionId)),
      ),
    ));
  return new Set(rows.map((row) => row.id));
}

async function filterAccessibleRecords<T extends { table_name: string; record_id: string }>(
  user: EditUser,
  records: T[],
): Promise<T[]> {
  const [transactionIds, partyEntryIds] = await Promise.all([
    accessibleTransactionIds(user, [...new Set(records
      .filter((record) => record.table_name === "transactions")
      .map((record) => record.record_id))]),
    accessiblePartyEntryIds(user, [...new Set(records
      .filter((record) => record.table_name === "party_transactions")
      .map((record) => record.record_id))]),
  ]);
  return records.filter((record) => record.table_name === "transactions"
    ? transactionIds.has(record.record_id)
    : record.table_name === "party_transactions" && partyEntryIds.has(record.record_id));
}

/** Records that have at least one edit, limited to what the user may see. */
export async function listEditedRecords(user: EditUser) {
  await ensureEditHistoryTable();
  const rows = await db.select({
    table_name: walletEditHistory.tableName,
    record_id: walletEditHistory.recordId,
    edit_count: sql<number>`count(*)::int`,
  }).from(walletEditHistory)
    .groupBy(walletEditHistory.tableName, walletEditHistory.recordId);
  return filterAccessibleRecords(user, rows);
}

/** Full edit list for the given records, newest first. */
export async function getEditHistory(
  user: EditUser,
  records: Array<{ table_name: string; record_id: string }>,
) {
  await ensureEditHistoryTable();
  const allowed = await filterAccessibleRecords(user, records);
  if (!allowed.length) return [];
  const rows = await db.select().from(walletEditHistory)
    .where(or(...allowed.map((record) => and(
      eq(walletEditHistory.tableName, record.table_name),
      eq(walletEditHistory.recordId, record.record_id),
    ))))
    .orderBy(desc(walletEditHistory.editedAt));
  return rows.map((row) => ({
    id: row.id,
    table_name: row.tableName,
    record_id: row.recordId,
    edited_by: row.editedBy,
    edited_by_email: row.editedByEmail,
    edited_at: row.editedAt,
    changes: row.changes,
  }));
}

export interface EditTransactionInput {
  id: string;
  txnDate: string;
  txnType: "INCOMING" | "OUTGOING";
  partyId: string;
  paypalAccountId: string;
  paypalEmailId: string | null;
  amount: number;
  rate: number;
  remark: string | null;
}

/**
 * Edit a transaction and, in the same database transaction, its linked party
 * ledger row and any NPR account ledger row mirroring that party row.
 */
export async function editTransaction(user: EditUser, input: EditTransactionInput) {
  await ensureEditHistoryTable();
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(walletTransactions)
      .where(eq(walletTransactions.id, input.id))
      .for("update");
    if (!before) throw new EditValidationError("Transaction not found.");
    if (user.role !== "ADMIN" && (
      !user.paypalAccountIds.includes(before.paypalAccountId) ||
      !user.paypalAccountIds.includes(input.paypalAccountId)
    )) {
      throw new Error(PERMISSION_DENIED);
    }

    const [[wallet], [party], [email]] = await Promise.all([
      tx.select({ id: walletPaypalAccounts.id }).from(walletPaypalAccounts)
        .where(eq(walletPaypalAccounts.id, input.paypalAccountId)),
      tx.select({ id: walletParties.id }).from(walletParties)
        .where(eq(walletParties.id, input.partyId)),
      input.paypalEmailId
        ? tx.select({ paypalAccountId: walletPaypalEmails.paypalAccountId }).from(walletPaypalEmails)
          .where(eq(walletPaypalEmails.id, input.paypalEmailId))
        : Promise.resolve([] as Array<{ paypalAccountId: string }>),
    ]);
    if (!wallet) throw new EditValidationError("The selected wallet was not found.");
    if (!party) throw new EditValidationError("The selected party was not found.");
    if (input.paypalEmailId && email?.paypalAccountId !== input.paypalAccountId) {
      throw new EditValidationError("The selected email does not belong to the selected wallet.");
    }

    const amountText = String(input.amount);
    const rateText = String(input.rate);
    const now = new Date();
    const [after] = await tx.update(walletTransactions).set({
      txnDate: input.txnDate,
      txnType: input.txnType,
      partyId: input.partyId,
      paypalAccountId: input.paypalAccountId,
      paypalEmailId: input.paypalEmailId,
      amount: amountText,
      rate: rateText,
      total: sql`round(${amountText}::numeric * ${rateText}::numeric, 2)`,
      remark: input.remark,
      updatedAt: now,
    }).where(eq(walletTransactions.id, input.id)).returning();

    // Same values the app writes when it creates the linked party ledger row.
    const amount = Number(after.amount);
    const rate = Number(after.rate);
    const autoRemark = `(${amount}*${rate})`;
    const partyValues = {
      partyId: after.partyId,
      entryDate: after.txnDate,
      entryType: after.txnType,
      amountNpr: sql`${after.amount}::numeric * ${after.rate}::numeric`,
      remark: after.remark ? `${after.remark}, ${autoRemark}` : autoRemark,
      updatedAt: now,
    };
    let partyRows = await tx.update(walletPartyTransactions)
      .set(partyValues)
      .where(eq(walletPartyTransactions.sourceTransactionId, after.id))
      .returning();
    if (!partyRows.length) {
      // Older party rows were stored without source_transaction_id: link the matching one.
      const [legacy] = await tx.select({ id: walletPartyTransactions.id })
        .from(walletPartyTransactions)
        .where(and(
          isNull(walletPartyTransactions.sourceTransactionId),
          eq(walletPartyTransactions.partyId, before.partyId),
          eq(walletPartyTransactions.entryDate, before.txnDate),
          eq(walletPartyTransactions.entryType, before.txnType),
          eq(walletPartyTransactions.amountNpr, before.total),
        ))
        .limit(1)
        .for("update");
      if (legacy) {
        partyRows = await tx.update(walletPartyTransactions)
          .set({ ...partyValues, sourceTransactionId: after.id })
          .where(eq(walletPartyTransactions.id, legacy.id))
          .returning();
      }
    }

    for (const row of partyRows) {
      await tx.delete(walletNepaliAccountLedger).where(and(
        eq(walletNepaliAccountLedger.sourceId, row.id),
        inArray(walletNepaliAccountLedger.sourceType, ["PARTY_RECEIVE", "PARTY_PAY"]),
      ));
      if (row.nepaliAccountId) {
        await tx.insert(walletNepaliAccountLedger).values({
          nepaliAccountId: row.nepaliAccountId,
          entryDate: row.entryDate,
          entryType: row.entryType === "INCOMING" ? "CREDIT" : "DEBIT",
          amountNpr: row.amountNpr,
          sourceType: row.entryType === "INCOMING" ? "PARTY_RECEIVE" : "PARTY_PAY",
          sourceId: row.id,
          remark: row.remark,
        });
      }
    }

    const beforeApi = transactionRowToApi(before);
    const afterApi = transactionRowToApi(after);
    const changes = diffRows("transactions", beforeApi, afterApi);
    await insertEditHistory(tx, "transactions", after.id, user, changes);
    return { id: after.id, before: beforeApi, after: afterApi, changes };
  });
}
