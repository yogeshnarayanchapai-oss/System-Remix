import { Router } from "express";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  db,
  walletAccessLogs,
  walletActiveAccounts,
  walletEditHistory,
  walletNepaliAccountLedger,
  walletNepaliAccounts,
  walletNetworthCategories,
  walletNetworthEntries,
  walletNetworthSettings,
  walletNetworthSubcategories,
  walletOtpSessions,
  walletParties,
  walletPartySessions,
  walletPartyTransactions,
  walletPaypalAccounts,
  walletPaypalEmails,
  walletProfitSummary,
  walletTransactions,
  walletUserAccountAccess,
  walletUserActivityLogs,
  walletUserRoles,
  walletUsers,
  walletTransfers,
} from "@workspace/db";
import { requireWalletManagerAuth } from "./walletmanager-auth";

const router = Router();
const tableMap: Record<string, any> = {
  access_logs: walletAccessLogs,
  active_accounts: walletActiveAccounts,
  nepali_account_ledger: walletNepaliAccountLedger,
  nepali_accounts: walletNepaliAccounts,
  networth_categories: walletNetworthCategories,
  networth_entries: walletNetworthEntries,
  networth_settings: walletNetworthSettings,
  networth_subcategories: walletNetworthSubcategories,
  otp_sessions: walletOtpSessions,
  parties: walletParties,
  party_sessions: walletPartySessions,
  party_transactions: walletPartyTransactions,
  paypal_accounts: walletPaypalAccounts,
  paypal_emails: walletPaypalEmails,
  profit_summary: walletProfitSummary,
  transactions: walletTransactions,
  user_account_access: walletUserAccountAccess,
  user_activity_logs: walletUserActivityLogs,
  edit_history: walletEditHistory,
  user_roles: walletUserRoles,
  users: walletUsers,
  wallet_transfers: walletTransfers,
};

const filterSchema = z.object({
  column: z.string().min(1).max(64),
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "is", "notIs", "ilike"]),
  value: z.any(),
});
const requestSchema = z.object({
  table: z.string(),
  action: z.enum(["select", "insert", "update", "delete", "upsert"]),
  select: z.string().optional(),
  filters: z.array(filterSchema).max(50).default([]),
  orFilters: z.array(filterSchema).max(20).default([]),
  order: z.array(z.object({ column: z.string(), ascending: z.boolean().default(true) })).max(10).default([]),
  limit: z.number().int().min(0).max(2000).optional(),
  offset: z.number().int().min(0).optional(),
  includeMaskedRows: z.boolean().optional(),
  values: z.union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))]).optional(),
  onConflict: z.string().optional(),
  single: z.enum(["single", "maybeSingle"]).optional(),
});

interface WalletManagerUser {
  id: string;
  email: string;
  role: "ADMIN" | "EDITOR";
  paypalAccountIds: string[];
  nepaliAccountIds: string[];
}

function userFrom(res: any): WalletManagerUser {
  return res.locals.walletManagerUser as WalletManagerUser;
}

function camelToSnake(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function snakeToCamel(value: string): string {
  return value.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function columnsFor(table: any): Record<string, any> {
  return getTableColumns(table) as Record<string, any>;
}

function columnByDatabaseName(table: any, name: string): any {
  const entry = Object.entries(columnsFor(table)).find(([, column]) => column.name === name);
  return entry?.[1];
}

function rowToDatabaseNames(table: any, row: Record<string, unknown>): Record<string, unknown> {
  const columns = columnsFor(table);
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const property = Object.keys(columns).find((candidate) => camelToSnake(candidate) === key);
    if (!property) throw new Error(`Unknown column: ${key}`);
    output[property] = value;
  }
  return output;
}

function rowToApi(table: any, row: Record<string, unknown>): Record<string, unknown> {
  const columns = columnsFor(table);
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => {
      const column = columns[key];
      const apiValue = column?.columnType === "PgNumeric" && value !== null && value !== undefined
        ? Number(value)
        : value;
      return [column?.name ?? camelToSnake(key), apiValue];
    }),
  );
}

function filterExpression(table: any, filter: z.infer<typeof filterSchema>): any {
  const column = columnByDatabaseName(table, filter.column);
  if (!column) throw new Error(`Unknown column: ${filter.column}`);
  switch (filter.op) {
    case "eq": return filter.value === null ? isNull(column) : eq(column, filter.value);
    case "neq": return filter.value === null ? isNotNull(column) : ne(column, filter.value);
    case "gt": return gt(column, filter.value);
    case "gte": return gte(column, filter.value);
    case "lt": return lt(column, filter.value);
    case "lte": return lte(column, filter.value);
    case "in":
      if (!Array.isArray(filter.value)) throw new Error("The in filter requires a list.");
      return filter.value.length ? inArray(column, filter.value) : sql`false`;
    case "is": return filter.value === null ? isNull(column) : eq(column, filter.value);
    case "notIs": return filter.value === null ? isNotNull(column) : ne(column, filter.value);
    case "ilike": return ilike(column, String(filter.value));
  }
}

function accountScope(column: any, ids: string[]): any {
  return ids.length ? inArray(column, ids) : sql`false`;
}

function removeGeneratedAmountRemark(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const cleaned = value
    .replace(/(?:,\s*)?\(\s*\d+(?:\.\d+)?\s*\*\s*\d+(?:\.\d+)?\s*\)/g, "")
    .trim();
  return cleaned || null;
}

function getChangedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: string[],
): Record<string, { old_value: unknown; new_value: unknown }> {
  const numericFields = new Set(["amount", "rate", "total", "amount_npr"]);
  const changes: Record<string, { old_value: unknown; new_value: unknown }> = {};
  for (const field of fields) {
    const property = field.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    const oldValue = before[property] ?? null;
    const newValue = after[property] ?? null;
    const same = numericFields.has(field)
      ? Number(oldValue ?? 0) === Number(newValue ?? 0)
      : oldValue === newValue;
    if (!same) changes[field] = { old_value: oldValue, new_value: newValue };
  }
  return changes;
}

async function insertEditHistory(
  tx: any,
  user: WalletManagerUser,
  tableName: "transactions" | "party_transactions",
  recordId: string,
  changes: Record<string, { old_value: unknown; new_value: unknown }>,
): Promise<void> {
  if (!Object.keys(changes).length) return;
  await tx.insert(walletEditHistory).values({
    tableName,
    recordId,
    editedBy: user.id,
    editorName: user.email || "Unknown user",
    changes,
  });
}

function partyTransactionScope(user: WalletManagerUser): any {
  const nprAccountScope = accountScope(walletPartyTransactions.nepaliAccountId, user.nepaliAccountIds);
  const usdTransactionScope = user.paypalAccountIds.length
    ? exists(
      db.select({ id: walletTransactions.id })
        .from(walletTransactions)
        .where(and(
          eq(walletTransactions.id, walletPartyTransactions.sourceTransactionId),
          accountScope(walletTransactions.paypalAccountId, user.paypalAccountIds),
        )),
    )
    : sql`false`;

  const unassignedManualEntry = and(
    isNull(walletPartyTransactions.nepaliAccountId),
    isNull(walletPartyTransactions.sourceTransactionId),
  );
  return or(nprAccountScope, usdTransactionScope, unassignedManualEntry);
}

function readPolicy(tableName: string, user: WalletManagerUser): any | null {
  if (user.role === "ADMIN") return null;
  switch (tableName) {
    case "paypal_accounts": return accountScope(walletPaypalAccounts.id, user.paypalAccountIds);
    case "paypal_emails": return accountScope(walletPaypalEmails.paypalAccountId, user.paypalAccountIds);
    case "transactions": return accountScope(walletTransactions.paypalAccountId, user.paypalAccountIds);
    case "wallet_transfers":
      return or(
        accountScope(walletTransfers.fromWalletId, user.paypalAccountIds),
        accountScope(walletTransfers.toWalletId, user.paypalAccountIds),
      );
    case "nepali_accounts": return accountScope(walletNepaliAccounts.id, user.nepaliAccountIds);
    case "party_transactions": return partyTransactionScope(user);
    case "nepali_account_ledger": return accountScope(walletNepaliAccountLedger.nepaliAccountId, user.nepaliAccountIds);
    case "edit_history":
      return or(
        and(
          eq(walletEditHistory.tableName, "transactions"),
          exists(db.select({ id: walletTransactions.id }).from(walletTransactions).where(and(
            eq(walletTransactions.id, walletEditHistory.recordId),
            accountScope(walletTransactions.paypalAccountId, user.paypalAccountIds),
          ))),
        ),
        and(
          eq(walletEditHistory.tableName, "party_transactions"),
          exists(db.select({ id: walletPartyTransactions.id }).from(walletPartyTransactions).where(and(
            eq(walletPartyTransactions.id, walletEditHistory.recordId),
            partyTransactionScope(user),
          ))),
        ),
      );
    case "user_account_access": return eq(walletUserAccountAccess.userId, user.id);
    case "user_roles": return eq(walletUserRoles.userId, user.id);
    case "users": return eq(walletUsers.id, user.id);
    case "user_activity_logs": return eq(walletUserActivityLogs.userId, user.id);
    case "access_logs":
    case "active_accounts":
    case "otp_sessions":
    case "party_sessions":
      return sql`false`;
    default: return null;
  }
}

function writePolicy(tableName: string, action: string, user: WalletManagerUser): any | null {
  if (user.role === "ADMIN") return null;
  if (tableName === "party_transactions") {
    const unassignedManualEntry = and(
      isNull(walletPartyTransactions.nepaliAccountId),
      isNull(walletPartyTransactions.sourceTransactionId),
    );
    const scopedEntries = or(
      partyTransactionScope(user),
      unassignedManualEntry,
    );
    return action === "update"
      ? and(isNull(walletPartyTransactions.sourceTransactionId), scopedEntries)
      : scopedEntries;
  }
  if (tableName === "wallet_transfers") {
    return and(
      accountScope(walletTransfers.fromWalletId, user.paypalAccountIds),
      accountScope(walletTransfers.toWalletId, user.paypalAccountIds),
    );
  }
  if (tableName === "nepali_account_ledger") {
    return and(
      accountScope(walletNepaliAccountLedger.nepaliAccountId, user.nepaliAccountIds),
      ne(walletNepaliAccountLedger.sourceType, "TRANSFER"),
    );
  }
  return readPolicy(tableName, user);
}

async function assertWritePolicy(
  tableName: string,
  action: string,
  values: Record<string, unknown>[],
  user: WalletManagerUser,
): Promise<void> {
  if (user.role === "ADMIN") return;
  const denied = () => { throw new Error("You do not have permission to change this data."); };
  if (action === "delete") denied();
  if (action === "upsert") denied();
  const editorCreateOnlyTables = new Set([
    "paypal_accounts",
    "paypal_emails",
    "wallet_transfers",
    "party_transactions",
    "nepali_account_ledger",
    "networth_entries",
    "parties",
  ]);
  const editorMayEditPartyEntry = tableName === "party_transactions" && action === "update";
  const editorMayEditTransaction = tableName === "transactions" && action === "update";
  if (editorCreateOnlyTables.has(tableName) && action !== "insert" && !editorMayEditPartyEntry) denied();
  if (editorMayEditTransaction) {
    const editableFields = new Set([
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
    ]);
    const requiredEditFields = [
      "txn_date",
      "txn_type",
      "party_id",
      "paypal_account_id",
      "amount",
      "rate",
      "total",
    ];
    if (values.length !== 1 || requiredEditFields.some((key) => values[0]?.[key] === undefined) ||
        !Object.keys(values[0]).length ||
        Object.keys(values[0]).some((key) => !editableFields.has(key))) denied();
    if (values.some((row) =>
      (row.amount !== undefined && (!Number.isFinite(Number(row.amount)) || Number(row.amount) <= 0)) ||
      (row.rate !== undefined && (!Number.isFinite(Number(row.rate)) || Number(row.rate) <= 0)) ||
      (row.total !== undefined && (!Number.isFinite(Number(row.total)) || Number(row.total) <= 0)) ||
      (row.txn_type !== undefined && !["INCOMING", "OUTGOING"].includes(String(row.txn_type))) ||
      (row.txn_date !== undefined &&
        (typeof row.txn_date !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(row.txn_date) ||
          Number.isNaN(Date.parse(row.txn_date))))
    )) denied();
    if (values.some((row) =>
      Math.round(Number(row.amount) * Number(row.rate) * 100) / 100 !== Math.round(Number(row.total) * 100) / 100
    )) denied();
    if (values.some((row) =>
      row.paypal_account_id !== undefined &&
      (typeof row.paypal_account_id !== "string" || !user.paypalAccountIds.includes(row.paypal_account_id))
    )) denied();
  }
  if (editorMayEditPartyEntry) {
    const editableFields = new Set([
      "entry_date",
      "entry_type",
      "amount_npr",
      "remark",
      "nepali_account_id",
    ]);
    if (!values.length || values.some((row) =>
      !Object.keys(row).length || Object.keys(row).some((key) => !editableFields.has(key))
    )) denied();
    if (values.some((row) =>
      (row.amount_npr !== undefined &&
        (!Number.isFinite(Number(row.amount_npr)) || Number(row.amount_npr) <= 0)) ||
      (row.entry_type !== undefined && !["INCOMING", "OUTGOING"].includes(String(row.entry_type))) ||
      (row.entry_date !== undefined &&
        (typeof row.entry_date !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(row.entry_date) ||
          Number.isNaN(Date.parse(row.entry_date))))
    )) denied();
  }
  if (tableName === "paypal_accounts") {
    const editorCreateableFields = new Set([
      "paypal_name",
      "note",
      "tag",
      "opening_balance_amount",
      "opening_balance_rate",
      "opening_balance_total",
    ]);
    if (action !== "insert" || !values.length ||
        values.some((row) => Object.keys(row).some((key) => !editorCreateableFields.has(key)))) denied();
    return;
  }
  if (tableName === "paypal_emails") {
    if (action !== "insert" || values.some((row) =>
      typeof row.paypal_account_id !== "string" ||
      !user.paypalAccountIds.includes(row.paypal_account_id) ||
      Object.keys(row).some((key) => !["paypal_account_id", "email"].includes(key))
    )) denied();
    return;
  }
  if (["nepali_accounts", "user_account_access", "user_roles", "users",
    "access_logs", "active_accounts", "otp_sessions", "party_sessions"].includes(tableName)) denied();
  if (tableName === "parties") {
    return;
  }
  if (tableName === "networth_entries") return;

  const hasUsd = (id: unknown) => typeof id === "string" && user.paypalAccountIds.includes(id);
  const hasNpr = (id: unknown) => typeof id === "string" && user.nepaliAccountIds.includes(id);
  if (tableName === "user_activity_logs") {
    if (action === "insert" && values.every((row) => row.user_id === user.id)) return;
    denied();
  }
  const linkedSourceIds = tableName === "party_transactions"
    ? [...new Set(values
      .map((row) => row.source_transaction_id)
      .filter((id): id is string => typeof id === "string"))]
    : [];
  const accessibleSourceIds = new Set<string>();
  if (linkedSourceIds.length && user.paypalAccountIds.length) {
    const accessibleSources = await db.select({ id: walletTransactions.id })
      .from(walletTransactions)
      .where(and(
        inArray(walletTransactions.id, linkedSourceIds),
        accountScope(walletTransactions.paypalAccountId, user.paypalAccountIds),
      ));
    for (const source of accessibleSources) accessibleSourceIds.add(source.id);
  }
  for (const row of values) {
    if (tableName === "transactions" && row.paypal_account_id !== undefined && !hasUsd(row.paypal_account_id)) denied();
    if (tableName === "wallet_transfers") {
      if (action === "insert") {
        const fromId = row.from_wallet_id ?? null;
        const toId = row.to_wallet_id ?? null;
        if ((!fromId && !toId) ||
            (fromId !== null && !hasUsd(fromId)) ||
            (toId !== null && !hasUsd(toId))) denied();
      }
      if (row.from_wallet_id != null && !hasUsd(row.from_wallet_id)) denied();
      if (row.to_wallet_id != null && !hasUsd(row.to_wallet_id)) denied();
    }
    if (tableName === "party_transactions") {
      if (row.nepali_account_id != null && !hasNpr(row.nepali_account_id)) denied();
      if (row.source_transaction_id != null && !accessibleSourceIds.has(String(row.source_transaction_id))) denied();
    }
    if (tableName === "nepali_account_ledger") {
      if (row.nepali_account_id !== undefined && !hasNpr(row.nepali_account_id)) denied();
      if (row.source_type === "TRANSFER") denied();
      if (action === "insert" && !hasNpr(row.nepali_account_id)) denied();
    }
  }
  if (["transactions", "wallet_transfers", "party_transactions", "nepali_account_ledger"].includes(tableName)) return;
  if (action !== "select") denied();
}

async function paypalBalanceView(user: WalletManagerUser): Promise<Record<string, unknown>[]> {
  const policy = readPolicy("paypal_accounts", user);
  const accounts = policy
    ? await db.select().from(walletPaypalAccounts).where(policy)
    : await db.select().from(walletPaypalAccounts);
  const accountIds = accounts.map((account) => account.id);
  if (!accountIds.length) return [];

  const transactions = await db.select().from(walletTransactions)
    .where(inArray(walletTransactions.paypalAccountId, accountIds));
  const transfers = await db.select().from(walletTransfers).where(or(
    inArray(walletTransfers.fromWalletId, accountIds),
    inArray(walletTransfers.toWalletId, accountIds),
  ));
  const today = new Date();
  const sevenDayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  const thirtyDayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);

  return accounts.map((account) => {
    const rows = transactions.filter((row) => row.paypalAccountId === account.id);
    const incoming = rows.filter((row) => row.txnType === "INCOMING");
    const outgoing = rows.filter((row) => row.txnType === "OUTGOING");
    const transfersIn = transfers.filter((row) => row.toWalletId === account.id);
    const transfersOut = transfers.filter((row) => row.fromWalletId === account.id);
    const totalReceived = incoming.reduce((sum, row) => sum + Number(row.amount), 0);
    const totalSent = outgoing.reduce((sum, row) => sum + Number(row.amount), 0);
    const transferIn = transfersIn.reduce((sum, row) => sum + Number(row.amount), 0);
    const transferOut = transfersOut.reduce((sum, row) => sum + Number(row.total), 0);
    const last7 = incoming.filter((row) => new Date(`${row.txnDate}T00:00:00`) >= sevenDayStart);
    const last30 = incoming.filter((row) => new Date(`${row.txnDate}T00:00:00`) >= thirtyDayStart);
    return {
      id: account.id,
      paypal_name: account.paypalName,
      note: account.note,
      is_active: account.isActive,
      opening_balance_amount: account.openingBalanceAmount,
      opening_balance_rate: account.openingBalanceRate,
      opening_balance_total: account.openingBalanceTotal,
      created_at: account.createdAt,
      updated_at: account.updatedAt,
      total_received: totalReceived,
      total_sent: totalSent,
      transfers_in: transferIn,
      transfers_out: transferOut,
      balance: Number(account.openingBalanceAmount ?? 0) + totalReceived - totalSent + transferIn - transferOut,
      last_7d_count: last7.length,
      last_7d_total: last7.reduce((sum, row) => sum + Number(row.amount), 0),
      last_30d_count: last30.length,
      last_30d_total: last30.reduce((sum, row) => sum + Number(row.amount), 0),
    };
  });
}

async function nepaliBalanceView(user: WalletManagerUser): Promise<Record<string, unknown>[]> {
  const policy = readPolicy("nepali_accounts", user);
  const accounts = policy
    ? await db.select().from(walletNepaliAccounts).where(policy)
    : await db.select().from(walletNepaliAccounts);
  const accountIds = accounts.map((account) => account.id);
  const ledger = accountIds.length
    ? await db.select().from(walletNepaliAccountLedger).where(inArray(walletNepaliAccountLedger.nepaliAccountId, accountIds))
    : [];
  const totals = new Map<string, number>();
  for (const entry of ledger) {
    const value = Number(entry.amountNpr);
    const sign = entry.entryType === "CREDIT" || entry.entryType === "TRANSFER_IN" ? 1 : -1;
    totals.set(entry.nepaliAccountId, (totals.get(entry.nepaliAccountId) ?? 0) + sign * value);
  }
  return accounts.map((account) => ({
    id: account.id,
    name: account.name,
    opening_balance_npr: account.openingBalanceNpr,
    status: account.status,
    created_at: account.createdAt,
    updated_at: account.updatedAt,
    available_balance_npr: Number(account.openingBalanceNpr) + (totals.get(account.id) ?? 0),
  }));
}

function localFilter(row: Record<string, unknown>, filter: z.infer<typeof filterSchema>): boolean {
  const value = row[filter.column];
  switch (filter.op) {
    case "eq": case "is": return value === filter.value;
    case "neq": return value !== filter.value;
    case "notIs": return filter.value === null ? value !== null : value !== filter.value;
    case "in": return Array.isArray(filter.value) && filter.value.includes(value);
    case "gt": return (value as any) > filter.value;
    case "gte": return (value as any) >= filter.value;
    case "lt": return (value as any) < filter.value;
    case "lte": return (value as any) <= filter.value;
    case "ilike": return String(value ?? "").toLowerCase().includes(String(filter.value).replaceAll("%", "").toLowerCase());
  }
}

function selectViewFields(row: Record<string, unknown>, selection: string): Record<string, unknown> {
  const fields = splitSelection(selection);
  if (fields.includes("*")) return row;
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in row) output[field] = row[field];
    else throw new Error(`Unknown view column: ${field}`);
  }
  return output;
}

function splitSelection(selection: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of selection) {
    if (character === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    current += character;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseRelationSelection(raw: string): { alias: string; table: string; foreignKey?: string; inner: string } {
  const open = raw.indexOf("(");
  if (open < 0 || !raw.endsWith(")")) throw new Error("Invalid relation selection.");
  const header = raw.slice(0, open).trim();
  const inner = raw.slice(open + 1, -1).trim();
  const colon = header.indexOf(":");
  const alias = (colon < 0 ? header.split("!")[0] : header.slice(0, colon)).trim();
  const relation = (colon < 0 ? header : header.slice(colon + 1)).trim();
  const [table, foreignKey] = relation.split("!", 2);
  if (!alias || !table) throw new Error("Invalid relation selection.");
  return { alias, table: table.trim(), foreignKey: foreignKey?.trim(), inner };
}

function projectRow(tableName: string, table: any, row: Record<string, unknown>, selection: string): Record<string, unknown> {
  const fields = splitSelection(selection);
  if (fields.includes("*")) return row;
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.includes("(")) {
      const relation = parseRelationSelection(field);
      if (relation.alias in row) output[relation.alias] = row[relation.alias];
      continue;
    }
    const [alias, name] = field.includes(":") ? field.split(":", 2) : [field, field];
    if (!columnByDatabaseName(table, name)) throw new Error(`Unknown column: ${name}`);
    output[alias] = row[name];
  }
  return output;
}

async function attachRelations(
  tableName: string,
  rows: Record<string, unknown>[],
  selection: string,
  user: WalletManagerUser,
  includeMaskedRows = false,
): Promise<void> {
  const relations: Record<string, Record<string, {
    table: string;
    local: string;
    foreign: string;
    foreignKey?: string;
  }>> = {
    paypal_emails: {
      paypal_accounts: { table: "paypal_accounts", local: "paypal_account_id", foreign: "id" },
    },
    transactions: {
      parties: { table: "parties", local: "party_id", foreign: "id" },
      paypal_emails: { table: "paypal_emails", local: "paypal_email_id", foreign: "id" },
      paypal_accounts: { table: "paypal_accounts", local: "paypal_account_id", foreign: "id" },
    },
    party_transactions: {
      parties: { table: "parties", local: "party_id", foreign: "id" },
      nepali_accounts: { table: "nepali_accounts", local: "nepali_account_id", foreign: "id" },
    },
    wallet_transfers: {
      from_wallet: {
        table: "paypal_accounts",
        local: "from_wallet_id",
        foreign: "id",
        foreignKey: "wallet_transfers_from_wallet_id_fkey",
      },
      to_wallet: {
        table: "paypal_accounts",
        local: "to_wallet_id",
        foreign: "id",
        foreignKey: "wallet_transfers_to_wallet_id_fkey",
      },
    },
    nepali_account_ledger: {
      nepali_accounts: { table: "nepali_accounts", local: "nepali_account_id", foreign: "id" },
    },
  };
  const requested = splitSelection(selection).filter((field) => field.includes("("));
  for (const raw of requested) {
    const relation = parseRelationSelection(raw);
    const config = relations[tableName]?.[relation.alias];
    if (!config || config.table !== relation.table ||
        (config.foreignKey && relation.foreignKey !== config.foreignKey)) {
      throw new Error(`Unsupported relation: ${relation.alias}`);
    }
    const relatedTable = tableMap[config.table];
    const keys = [...new Set(rows.map((row) => row[config.local]).filter((value): value is string => typeof value === "string"))];
    const exposeSafeAccountLabel = includeMaskedRows &&
      (config.table === "paypal_accounts" || config.table === "nepali_accounts");
    const policy = exposeSafeAccountLabel ? null : readPolicy(config.table, user);
    const where = keys.length ? inArray(columnByDatabaseName(relatedTable, config.foreign), keys) : sql`false`;
    const relatedRows = await db.select().from(relatedTable).where(policy ? and(where, policy) : where);
    const byId = new Map(relatedRows.map((row: any) => {
      const mapped = rowToApi(relatedTable, row);
      if (config.table === "parties" && user.role !== "ADMIN") delete mapped.secret_code;
      const safeMapped = !exposeSafeAccountLabel
        ? mapped
        : config.table === "paypal_accounts"
          ? { id: mapped.id, paypal_name: mapped.paypal_name, tag: mapped.tag }
          : { id: mapped.id, name: mapped.name };
      return [mapped[config.foreign], safeMapped];
    }));
    for (const row of rows) {
      const related = byId.get(row[config.local] as string);
      if (!related) {
        row[relation.alias] = null;
        continue;
      }
      row[relation.alias] = relation.inner === "*" ? related : Object.fromEntries(
        splitSelection(relation.inner).map((field) => [field, related[field]]),
      );
    }
  }
}

async function applyActivityAmountAccess(
  tableName: string,
  rows: Record<string, unknown>[],
  user: WalletManagerUser,
): Promise<boolean[]> {
  if (user.role === "ADMIN") return rows.map(() => true);

  const linkedSourceIds = tableName === "party_transactions"
    ? [...new Set(rows.map((row) => row.source_transaction_id).filter((id): id is string => typeof id === "string"))]
    : [];
  const linkedTransactions = linkedSourceIds.length
    ? await db.select({
      id: walletTransactions.id,
      paypalAccountId: walletTransactions.paypalAccountId,
    }).from(walletTransactions).where(inArray(walletTransactions.id, linkedSourceIds))
    : [];
  const walletIdByTransactionId = new Map(linkedTransactions.map((row) => [row.id, row.paypalAccountId]));
  const nprTransferSourceIds = tableName === "nepali_account_ledger"
    ? [...new Set(rows
      .filter((row) => row.source_type === "TRANSFER" && typeof row.source_id === "string")
      .map((row) => row.source_id as string))]
    : [];
  const nprTransferSides = nprTransferSourceIds.length
    ? await db.select({
      sourceId: walletNepaliAccountLedger.sourceId,
      entryType: walletNepaliAccountLedger.entryType,
    }).from(walletNepaliAccountLedger)
      .where(inArray(walletNepaliAccountLedger.sourceId, nprTransferSourceIds))
    : [];
  const transferTypesBySourceId = new Map<string, Set<string>>();
  for (const side of nprTransferSides) {
    if (!side.sourceId) continue;
    const entryTypes = transferTypesBySourceId.get(side.sourceId) ?? new Set<string>();
    entryTypes.add(side.entryType);
    transferTypesBySourceId.set(side.sourceId, entryTypes);
  }
  const paypalAccess = new Set(user.paypalAccountIds);
  const nprAccess = new Set(user.nepaliAccountIds);

  return rows.map((row) => {
    let canViewAmount = false;
    if (tableName === "transactions") {
      canViewAmount = typeof row.paypal_account_id !== "string" || paypalAccess.has(row.paypal_account_id);
      if (!canViewAmount) {
        row.amount = null;
        row.rate = null;
        row.total = null;
        row.remark = removeGeneratedAmountRemark(row.remark);
      }
    } else if (tableName === "wallet_transfers") {
      canViewAmount =
        typeof row.from_wallet_id !== "string" ||
        typeof row.to_wallet_id !== "string" ||
        paypalAccess.has(row.from_wallet_id as string) ||
        (typeof row.to_wallet_id === "string" && paypalAccess.has(row.to_wallet_id));
      if (!canViewAmount) {
        row.amount = null;
        row.rate = null;
        row.total = null;
        row.remark = removeGeneratedAmountRemark(row.remark);
      }
    } else if (tableName === "party_transactions") {
      const nprAccountId = row.nepali_account_id;
      const sourceWalletId = typeof row.source_transaction_id === "string"
        ? walletIdByTransactionId.get(row.source_transaction_id)
        : undefined;
      canViewAmount =
        (typeof nprAccountId === "string" && nprAccess.has(nprAccountId)) ||
        (typeof sourceWalletId === "string" && paypalAccess.has(sourceWalletId)) ||
        (typeof nprAccountId !== "string" && typeof sourceWalletId !== "string");
      if (!canViewAmount) {
        row.amount_npr = null;
        row.remark = removeGeneratedAmountRemark(row.remark);
      }
    } else if (tableName === "nepali_account_ledger") {
      const entryType = row.entry_type;
      const sourceId = row.source_id;
      const transferSideTypes = typeof sourceId === "string" ? transferTypesBySourceId.get(sourceId) : undefined;
      const isNoneSideTransfer = row.source_type === "TRANSFER"
        && (typeof sourceId !== "string" || !transferSideTypes || (
          entryType === "TRANSFER_IN"
            ? !transferSideTypes.has("TRANSFER_OUT")
            : entryType === "TRANSFER_OUT" && !transferSideTypes.has("TRANSFER_IN")
        ));
      canViewAmount =
        typeof row.nepali_account_id !== "string" ||
        nprAccess.has(row.nepali_account_id) ||
        isNoneSideTransfer;
      if (!canViewAmount) {
        row.amount_npr = null;
        row.remark = removeGeneratedAmountRemark(row.remark);
      }
    }
    row.can_view_amount = canViewAmount;
    return canViewAmount;
  });
}

router.post("/walletmanager/data", requireWalletManagerAuth, async (req, res): Promise<void> => {
  const parsed = requestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ data: null, error: { message: "Invalid data request." } });
    return;
  }
  const request = parsed.data;
  const maskedActivityTable = ["transactions", "wallet_transfers", "party_transactions", "nepali_account_ledger"]
    .includes(request.table);
  const includeMaskedRows = request.action === "select" && request.includeMaskedRows === true && maskedActivityTable;
  const protectedAmountColumns = request.table === "transactions" || request.table === "wallet_transfers"
    ? new Set(["amount", "rate", "total"])
    : new Set(["amount_npr"]);
  if (includeMaskedRows && (
    [...request.filters, ...request.orFilters].some((filter) => protectedAmountColumns.has(filter.column)) ||
    request.order.some(({ column }) => protectedAmountColumns.has(column))
  )) {
    res.status(400).json({ data: null, error: { message: "Filtering or sorting by masked amounts is not allowed." } });
    return;
  }
  const isPaypalView = request.table === "paypal_accounts_with_balance";
  const isNepaliView = request.table === "nepali_accounts_with_balance";
  const table = tableMap[request.table];
  const user = userFrom(res);
  if (isPaypalView || isNepaliView) {
    if (request.action !== "select") {
      res.status(400).json({ data: null, error: { message: "Balance views are read-only." } });
      return;
    }
    try {
      let rows = isPaypalView ? await paypalBalanceView(user) : await nepaliBalanceView(user);
      rows = rows.filter((row) => request.filters.every((filter) => localFilter(row, filter)) &&
        (!request.orFilters.length || request.orFilters.some((filter) => localFilter(row, filter))));
      for (const { column, ascending } of request.order.slice().reverse()) {
        rows.sort((a, b) => {
          const av = a[column] as any;
          const bv = b[column] as any;
          return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
        });
      }
      if (request.offset) rows = rows.slice(request.offset);
      if (request.limit !== undefined) rows = rows.slice(0, request.limit);
      const selection = request.select || "*";
      const data = rows.map((row) => selectViewFields(row, selection));
      if (request.single === "single" && data.length !== 1) {
        res.status(406).json({ data: null, error: { message: "Expected exactly one row." } });
        return;
      }
      if (request.single === "maybeSingle" && data.length > 1) {
        res.status(406).json({ data: null, error: { message: "Expected at most one row." } });
        return;
      }
      res.json({ data: request.single ? data[0] ?? null : data, error: null });
    } catch {
      res.status(400).json({ data: null, error: { message: "Invalid view query." } });
    }
    return;
  }
  if (!table) {
    res.status(400).json({ data: null, error: { message: "Unknown table." } });
    return;
  }

  try {
    const policy = request.action === "select"
      ? readPolicy(request.table, user)
      : writePolicy(request.table, request.action, user);
    const userFilters = request.filters.map((filter) => filterExpression(table, filter));
    const ors = request.orFilters.map((filter) => filterExpression(table, filter));
    if (ors.length) userFilters.push(or(...ors));
    if (policy) userFilters.push(policy);
    const where = userFilters.length ? and(...userFilters) : undefined;

    if (request.action === "select") {
      const columns = request.order.map(({ column, ascending }) => {
        const dbColumn = columnByDatabaseName(table, column);
        if (!dbColumn) throw new Error(`Unknown column: ${column}`);
        return ascending ? asc(dbColumn) : desc(dbColumn);
      });
      let query: any = db.select().from(table);
      if (where) query = query.where(where);
      if (columns.length) query = query.orderBy(...columns);
      if (request.limit !== undefined) query = query.limit(request.limit);
      if (request.offset !== undefined) query = query.offset(request.offset);
      const rawRows = await query;
      const selection = request.select || "*";
      const rows = rawRows.map((row: any) => {
         const mapped = rowToApi(table, row);
         if (request.table === "parties" && user.role !== "ADMIN") delete mapped.secret_code;
         return mapped;
       });
      const visibleAmounts = includeMaskedRows
        ? await applyActivityAmountAccess(request.table, rows, user)
        : null;
      await attachRelations(request.table, rows, selection, user, includeMaskedRows);
      const data = rows.map((row: any, index: number) => {
        const projected = projectRow(request.table, table, row, selection);
        return visibleAmounts ? { ...projected, can_view_amount: visibleAmounts[index] } : projected;
      });
      if (request.single === "single" && data.length !== 1) {
        res.status(406).json({ data: null, error: { message: "Expected exactly one row." } });
        return;
      }
      if (request.single === "maybeSingle" && data.length > 1) {
        res.status(406).json({ data: null, error: { message: "Expected at most one row." } });
        return;
      }
      res.json({ data: request.single ? data[0] ?? null : data, error: null });
      return;
    }

    const rawValues = request.values === undefined ? [] : Array.isArray(request.values) ? request.values : [request.values];
    if (request.action === "insert" || request.action === "upsert") {
      await assertWritePolicy(request.table, request.action, rawValues, user);
      const values = rawValues.map((row) => rowToDatabaseNames(table, row));
      if (request.table === "paypal_accounts" && user.role !== "ADMIN") {
        const returned = await db.transaction(async (tx) => {
          const createdAccounts = await (tx.insert(table).values(values).returning() as any) as any[];
          if (createdAccounts.length) {
            await tx.insert(walletUserAccountAccess).values(createdAccounts.map((account: any) => ({
              userId: user.id,
              paypalAccountId: account.id,
            })));
          }
          return createdAccounts;
        });
        const data = request.select ? returned.map((row: any) => rowToApi(table, row)) : null;
        res.json({ data: data && request.single ? data[0] ?? null : data, error: null });
        return;
      }
      let query: any = db.insert(table).values(values);
      if (request.action === "upsert") {
        const conflictColumns = (request.onConflict || "id").split(",").map((name) => {
          const column = columnByDatabaseName(table, name.trim());
          if (!column) throw new Error(`Unknown conflict column: ${name}`);
          return column;
        });
        query = query.onConflictDoUpdate({
          target: conflictColumns,
          set: values[0],
        });
      }
      const returned = request.select ? await query.returning() : (await query, null);
      const data = returned?.map((row: any) => rowToApi(table, row)) ?? null;
      res.json({ data: data && request.single ? data[0] ?? null : data, error: null });
      return;
    }

    if (request.action === "update") {
      if (!where) {
        res.status(400).json({ data: null, error: { message: "Updates require a filter." } });
        return;
      }
      if (user.role !== "ADMIN" && request.table === "party_transactions" &&
          !request.filters.some((filter) =>
            filter.column === "id" && filter.op === "eq" && typeof filter.value === "string"
          )) {
        throw new Error("You do not have permission to change this data.");
      }
      await assertWritePolicy(request.table, request.action, rawValues, user);
      const values = rowToDatabaseNames(table, (rawValues[0] ?? {}) as Record<string, unknown>);
      if (request.table === "transactions") {
        const returned = await db.transaction(async (tx) => {
          const beforeRows = await tx.select().from(walletTransactions).where(where).for("update");
          if (user.role === "EDITOR" && beforeRows.length !== 1) {
            throw new Error("You do not have permission to change this data.");
          }
          if (user.role === "EDITOR") {
            const emailId = rawValues[0]?.paypal_email_id;
            const targetAccountId = rawValues[0]?.paypal_account_id;
            if (typeof emailId === "string") {
              const [email] = await tx.select({
                id: walletPaypalEmails.id,
                paypalAccountId: walletPaypalEmails.paypalAccountId,
              }).from(walletPaypalEmails).where(eq(walletPaypalEmails.id, emailId)).limit(1);
              if (!email || email.paypalAccountId !== targetAccountId) {
                throw new Error("Choose an email that belongs to the selected accessible wallet.");
              }
            }
          }

          const updatedRows = await tx.update(walletTransactions)
            .set({ ...values, updatedAt: new Date() })
            .where(where)
            .returning();

          const transactionFields = [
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
          ];
          const partyFields = [
            "party_id",
            "entry_date",
            "entry_type",
            "amount_npr",
            "remark",
            "nepali_account_id",
          ];

          for (const updatedTxn of updatedRows) {
            const beforeTxn = beforeRows.find((row) => row.id === updatedTxn.id);
            if (!beforeTxn) continue;
            await insertEditHistory(
              tx,
              user,
              "transactions",
              updatedTxn.id,
              getChangedFields(beforeTxn as any, updatedTxn as any, transactionFields),
            );

            const partyEntryType = updatedTxn.txnType === "INCOMING" ? "INCOMING" : "OUTGOING";
            const autoRemark = `(${updatedTxn.amount}*${updatedTxn.rate})`;
            const finalRemark = updatedTxn.remark
              ? `${updatedTxn.remark}, ${autoRemark}`
              : autoRemark;
            let linkedRows = await tx.select().from(walletPartyTransactions)
              .where(eq(walletPartyTransactions.sourceTransactionId, updatedTxn.id))
              .for("update");

            if (!linkedRows.length) {
              const legacyRows = await tx.select().from(walletPartyTransactions).where(and(
                isNull(walletPartyTransactions.sourceTransactionId),
                eq(walletPartyTransactions.partyId, beforeTxn.partyId),
                eq(walletPartyTransactions.entryDate, beforeTxn.txnDate),
                eq(walletPartyTransactions.entryType, beforeTxn.txnType),
                eq(walletPartyTransactions.amountNpr, beforeTxn.total),
              )).limit(2).for("update");
              if (legacyRows.length > 1) {
                throw new Error("This transaction has multiple possible legacy party entries. Ask an admin to resolve the link before editing.");
              }
              linkedRows = legacyRows;
            }

            for (const beforeParty of linkedRows) {
              const [updatedParty] = await tx.update(walletPartyTransactions)
                .set({
                  partyId: updatedTxn.partyId,
                  entryDate: updatedTxn.txnDate,
                  entryType: partyEntryType,
                  amountNpr: updatedTxn.total,
                  remark: finalRemark,
                  sourceTransactionId: updatedTxn.id,
                  updatedAt: new Date(),
                })
                .where(eq(walletPartyTransactions.id, beforeParty.id))
                .returning();
              if (!updatedParty) continue;

              await tx.delete(walletNepaliAccountLedger).where(and(
                eq(walletNepaliAccountLedger.sourceId, updatedParty.id),
                inArray(walletNepaliAccountLedger.sourceType, ["PARTY_RECEIVE", "PARTY_PAY"]),
              ));
              if (updatedParty.nepaliAccountId) {
                await tx.insert(walletNepaliAccountLedger).values({
                  nepaliAccountId: updatedParty.nepaliAccountId,
                  entryDate: updatedParty.entryDate,
                  entryType: updatedParty.entryType === "INCOMING" ? "CREDIT" : "DEBIT",
                  amountNpr: updatedParty.amountNpr,
                  sourceType: updatedParty.entryType === "INCOMING" ? "PARTY_RECEIVE" : "PARTY_PAY",
                  sourceId: updatedParty.id,
                  remark: updatedParty.remark,
                });
              }
              await insertEditHistory(
                tx,
                user,
                "party_transactions",
                updatedParty.id,
                getChangedFields(beforeParty as any, updatedParty as any, partyFields),
              );
            }
          }
          return updatedRows;
        });
        const data = request.select ? returned.map((row: any) => rowToApi(table, row)) : null;
        res.json({ data: data && request.single ? data[0] ?? null : data, error: null });
        return;
      }
      if (request.table === "party_transactions") {
        const returned = await db.transaction(async (tx) => {
          const beforeRows = await tx.select().from(walletPartyTransactions).where(where).for("update");
          if (beforeRows.some((row) => row.sourceTransactionId !== null)) {
            throw new Error("Edit this linked entry from the original transaction.");
          }
          const updatedRows = await tx.update(walletPartyTransactions)
            .set({ ...values, updatedAt: new Date() })
            .where(where)
            .returning();
          for (const row of updatedRows) {
            const beforeRow = beforeRows.find((item) => item.id === row.id);
            if (beforeRow) {
              await insertEditHistory(
                tx,
                user,
                "party_transactions",
                row.id,
                getChangedFields(beforeRow as any, row as any, [
                  "party_id",
                  "entry_date",
                  "entry_type",
                  "amount_npr",
                  "remark",
                  "nepali_account_id",
                ]),
              );
            }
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
          return updatedRows;
        });
        const data = request.select ? returned.map((row: any) => rowToApi(table, row)) : null;
        res.json({ data: data && request.single ? data[0] ?? null : data, error: null });
        return;
      }
      let query: any = db.update(table).set(values).where(where);
      const returned = request.select ? await query.returning() : (await query, null);
      res.json({ data: returned?.map((row: any) => rowToApi(table, row)) ?? null, error: null });
      return;
    }

    if (!where) {
      res.status(400).json({ data: null, error: { message: "Deletes require a filter." } });
      return;
    }
    await assertWritePolicy(request.table, request.action, [], user);
    if (request.table === "party_transactions") {
      const deletedRows = await db.transaction(async (tx) => {
        const partyRows = await tx.delete(walletPartyTransactions)
          .where(where)
          .returning({ id: walletPartyTransactions.id });
        const sourceIds = partyRows.map((row) => row.id);
        if (sourceIds.length) {
          await tx.delete(walletNepaliAccountLedger).where(and(
            inArray(walletNepaliAccountLedger.sourceId, sourceIds),
            inArray(walletNepaliAccountLedger.sourceType, ["PARTY_RECEIVE", "PARTY_PAY"]),
          ));
        }
        return partyRows;
      });
      const data = request.select ? deletedRows.map((row: any) => rowToApi(table, row)) : null;
      res.json({ data: data && request.single ? data[0] ?? null : data, error: null });
      return;
    }
    let query: any = db.delete(table).where(where);
    const returned = request.select ? await query.returning() : (await query, null);
    res.json({ data: returned?.map((row: any) => rowToApi(table, row)) ?? null, error: null });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Data request failed.";
    res.status(message.startsWith("You do not have permission") ? 403 : 400)
      .json({ data: null, error: { message } });
  }
});

export default router;
