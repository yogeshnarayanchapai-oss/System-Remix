#!/usr/bin/env python3
"""One-time, transactional import of Supabase public rows into Replit wm_* tables."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from decimal import Decimal, InvalidOperation, getcontext

getcontext().prec = 1000

TABLES = [
    "access_logs",
    "active_accounts",
    "nepali_account_ledger",
    "nepali_accounts",
    "networth_categories",
    "networth_entries",
    "networth_settings",
    "networth_subcategories",
    "otp_sessions",
    "parties",
    "party_sessions",
    "party_transactions",
    "paypal_accounts",
    "paypal_emails",
    "profit_summary",
    "transactions",
    "user_account_access",
    "user_activity_logs",
    "user_roles",
    "users",
    "wallet_transfers",
]

IMPORT_ORDER = [
    "parties",
    "paypal_accounts",
    "nepali_accounts",
    "networth_categories",
    "networth_subcategories",
    "networth_settings",
    "users",
    "paypal_emails",
    "transactions",
    "party_transactions",
    "nepali_account_ledger",
    "wallet_transfers",
    "user_account_access",
    "user_roles",
    "networth_entries",
    "profit_summary",
    "active_accounts",
    "otp_sessions",
    "party_sessions",
    "access_logs",
    "user_activity_logs",
]

COPY_START = re.compile(r"^COPY public\.([a-z0-9_]+) \((.*)\) FROM stdin;$")
AUTH_USER_COPY_START = re.compile(r"^COPY auth\.users \((.*)\) FROM stdin;$")
SUM_COLUMNS = {
    "transactions": ("amount", "total"),
    "party_transactions": ("amount_npr",),
    "nepali_account_ledger": ("amount_npr",),
    "wallet_transfers": ("amount", "total"),
    "paypal_accounts": ("opening_balance_amount", "opening_balance_total"),
    "networth_entries": ("amount_npr",),
    "profit_summary": ("total_incoming_usd", "total_outgoing_usd", "profit_npr"),
}


def psql(database_url: str, sql_text: str) -> str:
    result = subprocess.run(
        ["psql", "-X", "--set", "ON_ERROR_STOP=1", "--no-align", "--tuples-only", "--field-separator=\t", database_url],
        input=sql_text,
        text=True,
        capture_output=True,
    )
    if result.returncode:
        error_lines = [line for line in result.stderr.splitlines() if line.startswith("ERROR:")]
        summary = re.sub(r"'[^']*'", "<value>", error_lines[0]) if error_lines else "Database operation failed"
        raise RuntimeError(summary)
    return result.stdout.strip()


def sql_literal(value: str | None) -> str:
    if value is None:
        return "NULL"
    return "'" + value.replace("'", "''") + "'"


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: python scripts/import-walletmanager-backup.py <backup-file>")
        return 2
    if os.environ.get("REPLIT_DEPLOYMENT"):
        print("Refusing to import from a deployed environment; run from Replit development.")
        return 2
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not available in this environment.")
        return 2

    backup_path = sys.argv[1]
    stage = "checking empty Replit target tables"
    try:
        empty_check = " UNION ALL ".join(
            f"SELECT '{name}', count(*) FROM public.wm_{name}" for name in TABLES
        )
        empty_check += " UNION ALL SELECT 'auth_users', count(*) FROM public.wm_auth_users"
        rows = psql(database_url, f"SELECT * FROM ({empty_check}) AS counts")
        if any(int(line.split("\t")[1]) != 0 for line in rows.splitlines() if line.strip()):
            print("Import stopped: one or more Replit target tables are not empty.")
            return 2

        stage = "extracting application data from the backup"
        restored = subprocess.run(
            ["pg_restore", "--data-only", "--schema=public", "--no-owner", "--no-privileges", "--file=-", backup_path],
            capture_output=True,
            text=True,
        )
        if restored.returncode:
            print("Could not read the backup with the installed pg_restore.")
            return 2

        stage = "extracting staff login records from the backup"
        auth_restored = subprocess.run(
            ["pg_restore", "--data-only", "--schema=auth", "--table=users", "--no-owner", "--no-privileges", "--file=-", backup_path],
            capture_output=True,
            text=True,
        )
        if auth_restored.returncode:
            print("Could not read the staff login records from the backup.")
            return 2

        stage = "preparing data and integrity checks"
        auth_users: list[tuple[str, str | None, str | None, str, str]] = []
        auth_columns: list[str] = []
        in_auth_copy = False
        for line in auth_restored.stdout.splitlines():
            if not in_auth_copy:
                match = AUTH_USER_COPY_START.match(line)
                if match:
                    auth_columns = [column.strip() for column in match.group(1).split(",")]
                    in_auth_copy = True
                continue
            if line == r"\.":
                in_auth_copy = False
                continue
            values = line.split("\t")
            user_id = values[auth_columns.index("id")]
            email = values[auth_columns.index("email")]
            password_hash = values[auth_columns.index("encrypted_password")]
            created_at = values[auth_columns.index("created_at")]
            updated_at = values[auth_columns.index("updated_at")]
            if user_id != r"\N":
                auth_users.append((
                    user_id,
                    None if email == r"\N" else email,
                    None if password_hash == r"\N" else password_hash,
                    created_at,
                    updated_at,
                ))
        if in_auth_copy or not auth_users:
            raise RuntimeError("The backup did not contain usable staff login records.")

        auth_inserts: list[str] = []
        for user_id, email, password_hash, created_at, updated_at in auth_users:
            if not re.fullmatch(r"[0-9a-fA-F-]{36}", user_id):
                raise RuntimeError("A staff user ID in the backup was invalid.")
            created_at_value = None if created_at == r"\N" else created_at
            updated_at_value = None if updated_at == r"\N" else updated_at
            auth_inserts.append(
                "INSERT INTO public.wm_auth_users (id, email, password_hash, created_at, updated_at) "
                f"VALUES ('{user_id}'::uuid, {sql_literal(email)}, {sql_literal(password_hash)}, "
                f"{sql_literal(created_at_value)}, {sql_literal(updated_at_value)});\n"
            )
        expected: dict[str, int] = {}
        expected_sums: dict[tuple[str, str], Decimal] = {}
        copy_blocks: dict[str, list[str]] = {}
        prelude: list[str] = []
        postlude: list[str] = []
        current_table: str | None = None
        current_columns: list[str] = []
        current_block: list[str] = []
        in_copy = False
        saw_copy = False
        for line in restored.stdout.splitlines(keepends=True):
            if not in_copy:
                match = COPY_START.match(line.rstrip("\r\n"))
                if match:
                    source_table = match.group(1)
                    if source_table not in TABLES:
                        raise RuntimeError(f"Unexpected source table: {source_table}")
                    current_table = source_table
                    expected[source_table] = 0
                    current_columns = [column.strip() for column in match.group(2).split(",")]
                    current_block = [line.replace(f"public.{source_table}", f"public.wm_{source_table}", 1)]
                    in_copy = True
                    saw_copy = True
                elif line.strip().lower() == "set transaction_timeout = 0;":
                    # PostgreSQL 17's pg_restore emits this setting; Replit's
                    # managed target may run an earlier server version.
                    continue
                elif saw_copy:
                    postlude.append(line)
                else:
                    prelude.append(line)
                continue

            if line.rstrip("\r\n") == r"\.":
                current_block.append(line)
                copy_blocks[current_table] = current_block
                current_table = None
                current_columns = []
                current_block = []
                in_copy = False
                continue
            current_block.append(line)
            expected[current_table] += 1
            if current_table in SUM_COLUMNS:
                values = line.rstrip("\r\n").split("\t")
                for column in SUM_COLUMNS[current_table]:
                    value = values[current_columns.index(column)]
                    if value == r"\N":
                        continue
                    try:
                        amount = Decimal(value)
                    except InvalidOperation as exc:
                        raise RuntimeError("A financial value in the backup could not be parsed.") from exc
                    key = (current_table, column)
                    expected_sums[key] = expected_sums.get(key, Decimal(0)) + amount

        if in_copy or set(expected) != set(TABLES) or set(copy_blocks) != set(TABLES):
            raise RuntimeError("The backup did not contain every expected application table.")

        if set(IMPORT_ORDER) != set(TABLES):
            raise RuntimeError("The application table import order is incomplete.")

        transformed = ["BEGIN;\n", *prelude, *auth_inserts]
        for table in IMPORT_ORDER:
            transformed.extend(copy_blocks[table])
        transformed.extend(postlude)

        checks = []
        for table, count in expected.items():
            checks.append(
                f"IF (SELECT count(*) FROM public.wm_{table}) <> {count} "
                f"THEN RAISE EXCEPTION 'Row-count check failed for wm_{table}'; END IF;"
            )
        for (table, column), amount in expected_sums.items():
            checks.append(
                f"IF (SELECT coalesce(sum({column}), 0) FROM public.wm_{table}) <> {amount} "
                f"THEN RAISE EXCEPTION 'Financial-total check failed for wm_{table}.{column}'; END IF;"
            )
        checks.append(
            f"IF (SELECT count(*) FROM public.wm_auth_users) <> {len(auth_users)} "
            "THEN RAISE EXCEPTION 'Authentication user import check failed'; END IF;"
        )
        transformed.extend(
            [
                "DO $$ BEGIN\n",
                *[f"  {check}\n" for check in checks],
                "END $$;\n",
                "COMMIT;\n",
            ]
        )

        stage = "importing and verifying Replit data"
        psql(database_url, "".join(transformed))
        print(f"Imported and verified {len(expected)} application tables.")
        for table in sorted(expected):
            print(f"wm_{table}: {expected[table]} rows")
        return 0
    except Exception as exc:
        print(f"Import stopped while {stage}: {exc}")
        print("No source data was changed; target import was rolled back if it had started.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
