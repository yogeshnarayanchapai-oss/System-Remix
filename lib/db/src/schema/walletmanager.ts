import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const walletAppRole = pgEnum("wm_app_role", ["ADMIN", "EDITOR"]);
export const walletEmailStatus = pgEnum("wm_email_status", ["ACTIVE", "INACTIVE"]);
export const walletNepaliAccountStatus = pgEnum("wm_nepali_account_status", ["ACTIVE", "INACTIVE"]);
export const walletNepaliLedgerEntryType = pgEnum("wm_nepali_ledger_entry_type", ["CREDIT", "DEBIT", "TRANSFER_IN", "TRANSFER_OUT"]);
export const walletNepaliLedgerSourceType = pgEnum("wm_nepali_ledger_source_type", ["PARTY_RECEIVE", "PARTY_PAY", "TRANSFER"]);
export const walletNetworthGroup = pgEnum("wm_networth_group", ["LIQUID_ASSETS", "INVESTED_ASSETS", "CONSUMABLE_ASSETS", "SHORT_TERM_LIABILITIES", "LONG_TERM_LIABILITIES", "INCOME", "EXPENSE"]);
export const walletNetworthType = pgEnum("wm_networth_type", ["ASSET", "LIABILITY"]);
export const walletPeriodType = pgEnum("wm_period_type", ["DAILY", "MONTHLY", "CUSTOM"]);
export const walletTxnType = pgEnum("wm_txn_type", ["INCOMING", "OUTGOING"]);
export const walletUserRole = pgEnum("wm_user_role", ["ADMIN"]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const walletAuthUsers = pgTable("wm_auth_users", {
  id: uuid("id").primaryKey(),
  email: text("email"),
  passwordHash: text("password_hash"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const walletUsers = pgTable("wm_users", {
  id: uuid("id").primaryKey().references(() => walletAuthUsers.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: walletUserRole("role").notNull().default("ADMIN"),
  createdAt: createdAt(),
});

export const walletUserRoles = pgTable("wm_user_roles", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => walletAuthUsers.id, { onDelete: "cascade" }),
  role: walletAppRole("role").notNull(),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("wm_user_roles_user_role_unique").on(table.userId, table.role),
]);

export const walletPaypalAccounts = pgTable("wm_paypal_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  paypalName: text("paypal_name").notNull(),
  note: text("note"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  openingBalanceAmount: numeric("opening_balance_amount").default("0"),
  openingBalanceRate: numeric("opening_balance_rate").default("1"),
  openingBalanceTotal: numeric("opening_balance_total").default("0"),
  tag: text("tag"),
}, (table) => [
  uniqueIndex("wm_paypal_accounts_name_unique").on(table.paypalName),
]);

export const walletNepaliAccounts = pgTable("wm_nepali_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  openingBalanceNpr: numeric("opening_balance_npr").notNull().default("0"),
  status: walletNepaliAccountStatus("status").notNull().default("ACTIVE"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const walletParties = pgTable("wm_parties", {
  id: uuid("id").primaryKey().defaultRandom(),
  partyName: text("party_name").notNull(),
  phone: text("phone"),
  note: text("note"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  defaultRate: numeric("default_rate"),
  secretCode: text("secret_code"),
  email: text("email"),
  passwordUpdatedAt: timestamp("password_updated_at", { withTimezone: true }).defaultNow(),
}, (table) => [
  uniqueIndex("wm_parties_name_unique").on(table.partyName),
  uniqueIndex("wm_parties_email_unique").on(table.email),
  check("wm_parties_rate_positive", sql`${table.defaultRate} is null or ${table.defaultRate} > 0`),
]);

export const walletPaypalEmails = pgTable("wm_paypal_emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  paypalAccountId: uuid("paypal_account_id").notNull().references(() => walletPaypalAccounts.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  status: walletEmailStatus("status").notNull().default("ACTIVE"),
  isPrimary: boolean("is_primary").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("wm_paypal_emails_email_unique").on(table.email),
  index("wm_paypal_emails_account_idx").on(table.paypalAccountId),
  index("wm_paypal_emails_status_idx").on(table.status),
]);

export const walletTransactions = pgTable("wm_transactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  txnDate: date("txn_date", { mode: "string" }).notNull().default(sql`CURRENT_DATE`),
  txnType: walletTxnType("txn_type").notNull(),
  partyId: uuid("party_id").notNull().references(() => walletParties.id, { onDelete: "restrict" }),
  paypalAccountId: uuid("paypal_account_id").notNull().references(() => walletPaypalAccounts.id, { onDelete: "restrict" }),
  paypalEmailId: uuid("paypal_email_id").references(() => walletPaypalEmails.id, { onDelete: "restrict" }),
  amount: numeric("amount", { precision: 15, scale: 2 }).notNull(),
  rate: numeric("rate", { precision: 15, scale: 4 }).notNull(),
  total: numeric("total", { precision: 15, scale: 2 }).notNull(),
  remark: text("remark"),
  referenceId: text("reference_id"),
  createdBy: uuid("created_by").references(() => walletUsers.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  isSettled: boolean("is_settled").notNull().default(false),
  settledAt: timestamp("settled_at", { withTimezone: true }),
  settlementNote: text("settlement_note"),
}, (table) => [
  check("wm_transactions_amount_positive", sql`${table.amount} > 0`),
  check("wm_transactions_rate_positive", sql`${table.rate} > 0`),
  index("wm_transactions_date_idx").on(table.txnDate),
  index("wm_transactions_type_idx").on(table.txnType),
  index("wm_transactions_party_idx").on(table.partyId),
  index("wm_transactions_account_idx").on(table.paypalAccountId),
  index("wm_transactions_email_idx").on(table.paypalEmailId),
  index("wm_transactions_settled_idx").on(table.isSettled),
  index("wm_transactions_party_settled_idx").on(table.partyId, table.isSettled),
]);

export const walletPartyTransactions = pgTable("wm_party_transactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  partyId: uuid("party_id").notNull().references(() => walletParties.id, { onDelete: "cascade" }),
  entryDate: date("entry_date", { mode: "string" }).notNull().default(sql`CURRENT_DATE`),
  entryType: text("entry_type").notNull(),
  amountNpr: numeric("amount_npr").notNull(),
  remark: text("remark"),
  sourceTransactionId: uuid("source_transaction_id").references(() => walletTransactions.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  nepaliAccountId: uuid("nepali_account_id").references(() => walletNepaliAccounts.id, { onDelete: "set null" }),
}, (table) => [
  check("wm_party_transactions_entry_type_check", sql`${table.entryType} in ('INCOMING', 'OUTGOING')`),
  index("wm_party_transactions_date_idx").on(table.entryDate),
  index("wm_party_transactions_party_idx").on(table.partyId),
]);

export const walletNepaliAccountLedger = pgTable("wm_nepali_account_ledger", {
  id: uuid("id").primaryKey().defaultRandom(),
  nepaliAccountId: uuid("nepali_account_id").notNull().references(() => walletNepaliAccounts.id, { onDelete: "cascade" }),
  entryDate: date("entry_date", { mode: "string" }).notNull().default(sql`CURRENT_DATE`),
  entryType: walletNepaliLedgerEntryType("entry_type").notNull(),
  amountNpr: numeric("amount_npr").notNull(),
  sourceType: walletNepaliLedgerSourceType("source_type").notNull(),
  sourceId: uuid("source_id"),
  remark: text("remark"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const walletTransfers = pgTable("wm_wallet_transfers", {
  id: uuid("id").primaryKey().defaultRandom(),
  transferDate: date("transfer_date", { mode: "string" }).notNull().default(sql`CURRENT_DATE`),
  fromWalletId: uuid("from_wallet_id").references(() => walletPaypalAccounts.id, { onDelete: "restrict" }),
  toWalletId: uuid("to_wallet_id").references(() => walletPaypalAccounts.id, { onDelete: "restrict" }),
  amount: numeric("amount").notNull(),
  rate: numeric("rate").notNull().default("1"),
  total: numeric("total").notNull(),
  remark: text("remark"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("wm_wallet_transfers_amount_positive", sql`${table.amount} > 0`),
  check("wm_wallet_transfers_rate_positive", sql`${table.rate} > 0`),
  check("wm_wallet_transfers_has_wallet", sql`${table.fromWalletId} is not null or ${table.toWalletId} is not null`),
  check("wm_wallet_transfers_different_wallets", sql`${table.fromWalletId} is null or ${table.toWalletId} is null or ${table.fromWalletId} <> ${table.toWalletId}`),
]);

export const walletUserAccountAccess = pgTable("wm_user_account_access", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => walletAuthUsers.id, { onDelete: "cascade" }),
  paypalAccountId: uuid("paypal_account_id").references(() => walletPaypalAccounts.id, { onDelete: "cascade" }),
  nepaliAccountId: uuid("nepali_account_id").references(() => walletNepaliAccounts.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (table) => [
  check("wm_user_account_access_one_account", sql`(${table.paypalAccountId} is not null) <> (${table.nepaliAccountId} is not null)`),
  uniqueIndex("wm_user_account_access_usd_unique").on(table.userId, table.paypalAccountId).where(sql`${table.paypalAccountId} is not null`),
  uniqueIndex("wm_user_account_access_npr_unique").on(table.userId, table.nepaliAccountId).where(sql`${table.nepaliAccountId} is not null`),
]);

export const walletNetworthCategories = pgTable("wm_networth_categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  type: walletNetworthType("type").notNull(),
  groupName: walletNetworthGroup("group_name").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [uniqueIndex("wm_networth_categories_name_unique").on(table.name)]);

export const walletNetworthSubcategories = pgTable("wm_networth_subcategories", {
  id: uuid("id").primaryKey().defaultRandom(),
  categoryId: uuid("category_id").notNull().references(() => walletNetworthCategories.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [uniqueIndex("wm_networth_subcategories_category_name_unique").on(table.categoryId, table.name)]);

export const walletNetworthEntries = pgTable("wm_networth_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  entryDate: date("entry_date", { mode: "string" }).notNull().default(sql`CURRENT_DATE`),
  type: walletNetworthType("type").notNull(),
  categoryId: uuid("category_id").references(() => walletNetworthCategories.id, { onDelete: "set null" }),
  categoryName: text("category_name").notNull(),
  amountNpr: numeric("amount_npr").notNull(),
  description: text("description"),
  source: text("source"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  subcategoryId: uuid("subcategory_id").references(() => walletNetworthSubcategories.id, { onDelete: "set null" }),
  subcategoryName: text("subcategory_name"),
}, (table) => [
  index("wm_networth_entries_category_idx").on(table.categoryId),
  index("wm_networth_entries_date_idx").on(table.entryDate),
  index("wm_networth_entries_type_idx").on(table.type),
  index("wm_networth_entries_subcategory_name_idx").on(table.subcategoryName),
]);

export const walletNetworthSettings = pgTable("wm_networth_settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  goalStartNpr: numeric("goal_start_npr").notNull().default("0"),
  goalTargetNpr: numeric("goal_target_npr").notNull().default("0"),
  goalLabel: text("goal_label").notNull().default("Net Worth Goal"),
  updatedAt: updatedAt(),
  usdNprRate: numeric("usd_npr_rate").notNull().default("0"),
  usdNprUpdatedAt: timestamp("usd_npr_updated_at", { withTimezone: true }),
});

export const walletProfitSummary = pgTable("wm_profit_summary", {
  id: uuid("id").primaryKey().defaultRandom(),
  periodType: walletPeriodType("period_type").notNull(),
  periodStart: date("period_start", { mode: "string" }).notNull(),
  periodEnd: date("period_end", { mode: "string" }).notNull(),
  totalIncomingUsd: numeric("total_incoming_usd").notNull().default("0"),
  totalOutgoingUsd: numeric("total_outgoing_usd").notNull().default("0"),
  weightedAvgIncomingRate: numeric("weighted_avg_incoming_rate").notNull().default("0"),
  weightedAvgOutgoingRate: numeric("weighted_avg_outgoing_rate").notNull().default("0"),
  profitNpr: numeric("profit_npr").notNull().default("0"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("wm_profit_summary_period_unique").on(table.periodType, table.periodStart, table.periodEnd),
]);

export const walletActiveAccounts = pgTable("wm_active_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  password: text("password").notNull(),
  totpSecret: text("totp_secret"),
  isPrimary: boolean("is_primary").default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const walletOtpSessions = pgTable("wm_otp_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  partyId: uuid("party_id").notNull().references(() => walletParties.id, { onDelete: "cascade" }),
  otpHash: text("otp_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  resendCount: integer("resend_count").notNull().default(0),
  resendAvailableAt: timestamp("resend_available_at", { withTimezone: true }).notNull().defaultNow(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  blockedUntil: timestamp("blocked_until", { withTimezone: true }),
  createdAt: createdAt(),
}, (table) => [
  index("wm_otp_sessions_party_idx").on(table.partyId),
  index("wm_otp_sessions_expires_idx").on(table.expiresAt),
]);

export const walletPartySessions = pgTable("wm_party_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  partyId: uuid("party_id").notNull().references(() => walletParties.id, { onDelete: "cascade" }),
  sessionToken: text("session_token").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
  lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("wm_party_sessions_token_unique").on(table.sessionToken),
  index("wm_party_sessions_expires_idx").on(table.expiresAt),
]);

export const walletAccessLogs = pgTable("wm_access_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  partyName: text("party_name").notNull(),
  ipAddress: text("ip_address"),
  action: text("action").notNull(),
  createdAt: createdAt(),
  route: text("route"),
  status: text("status").default("SUCCESS"),
  meta: jsonb("meta"),
  userAgent: text("user_agent"),
  sessionId: text("session_id"),
  actorEmail: text("actor_email"),
}, (table) => [
  index("wm_access_logs_action_idx").on(table.action),
  index("wm_access_logs_created_idx").on(table.createdAt),
  index("wm_access_logs_party_idx").on(table.partyName),
  index("wm_access_logs_route_idx").on(table.route),
  index("wm_access_logs_status_idx").on(table.status),
]);

// One row per edit of a transaction or party ledger entry. `changes` holds only
// the fields that actually changed: [{ field, old, new, old_label?, new_label? }].
export const walletEditHistory = pgTable("wm_edit_history", {
  id: uuid("id").primaryKey().defaultRandom(),
  tableName: text("table_name").notNull(),
  recordId: uuid("record_id").notNull(),
  editedBy: uuid("edited_by").notNull(),
  editedByEmail: text("edited_by_email").notNull(),
  editedAt: timestamp("edited_at", { withTimezone: true }).notNull().defaultNow(),
  changes: jsonb("changes").notNull(),
}, (table) => [
  index("wm_edit_history_record_idx").on(table.tableName, table.recordId),
]);

export const walletUserActivityLogs = pgTable("wm_user_activity_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  userEmail: text("user_email").notNull(),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: uuid("entity_id").notNull(),
  changes: jsonb("changes"),
  meta: jsonb("meta"),
  createdAt: createdAt(),
}, (table) => [
  index("wm_user_activity_logs_action_idx").on(table.action),
  index("wm_user_activity_logs_created_idx").on(table.createdAt),
  index("wm_user_activity_logs_entity_idx").on(table.entityType),
  index("wm_user_activity_logs_user_idx").on(table.userId),
]);
