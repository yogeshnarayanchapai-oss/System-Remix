import { Router } from "express";
import { randomBytes, timingSafeEqual, createHmac } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, desc, eq, gt, ilike, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  walletActiveAccounts,
  walletOtpSessions,
  walletParties,
  walletPartySessions,
  walletPartyTransactions,
  walletPaypalAccounts,
  walletPaypalEmails,
} from "@workspace/db";
import { refreshUsdNprRate } from "../lib/walletmanager-exchange-rate";
import { requireWalletManagerAuth } from "./walletmanager-auth";

const router = Router();
const partyAuthBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("login"), email: z.string().email(), password: z.string().min(1).max(1024) }),
  z.object({ action: z.literal("validate"), session_token: z.string().min(1) }),
  z.object({ action: z.literal("get_transactions"), session_token: z.string().min(1) }),
  z.object({ action: z.literal("logout"), session_token: z.string().min(1) }),
]);

router.post("/walletmanager/functions/party-auth", async (req, res): Promise<void> => {
  const parsed = partyAuthBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid party access request." });
    return;
  }
  const action = parsed.data;
  if (action.action === "login") {
    const [party] = await db.select().from(walletParties)
      .where(sql`lower(${walletParties.email}) = ${action.email.trim().toLowerCase()}`)
      .limit(1);
    const expected = party?.secretCode ?? "";
    const provided = action.password;
    const expectedBuffer = Buffer.from(expected);
    const providedBuffer = Buffer.from(provided);
    if (!party || !expected || expectedBuffer.length !== providedBuffer.length ||
        !timingSafeEqual(expectedBuffer, providedBuffer)) {
      res.json({ error: "Invalid email or password." });
      return;
    }
    const sessionToken = randomBytes(32).toString("hex");
    const now = new Date();
    await db.insert(walletPartySessions).values({
      partyId: party.id,
      sessionToken: sessionToken,
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      lastAccessedAt: now,
    });
    res.json({ session_token: sessionToken, party_name: party.partyName });
    return;
  }

  const token = action.session_token;
  const [session] = await db.select().from(walletPartySessions)
    .where(and(eq(walletPartySessions.sessionToken, token), gt(walletPartySessions.expiresAt, new Date())))
    .limit(1);
  if (!session) {
    res.json(action.action === "validate" ? { valid: false } : { error: "Session expired." });
    return;
  }
  await db.update(walletPartySessions)
    .set({ lastAccessedAt: new Date() })
    .where(eq(walletPartySessions.id, session.id));

  if (action.action === "logout") {
    await db.delete(walletPartySessions).where(eq(walletPartySessions.id, session.id));
    res.json({ success: true });
    return;
  }
  const [party] = await db.select().from(walletParties)
    .where(eq(walletParties.id, session.partyId))
    .limit(1);
  if (!party) {
    res.json({ valid: false });
    return;
  }
  if (action.action === "validate") {
    res.json({ valid: true, party_name: party.partyName });
    return;
  }

  const transactions = await db.select().from(walletPartyTransactions)
    .where(eq(walletPartyTransactions.partyId, party.id))
    .orderBy(desc(walletPartyTransactions.entryDate), desc(walletPartyTransactions.createdAt));
  const totalIncoming = transactions
    .filter((row) => row.entryType === "OUTGOING")
    .reduce((sum, row) => sum + Number(row.amountNpr), 0);
  const totalOutgoing = transactions
    .filter((row) => row.entryType === "INCOMING")
    .reduce((sum, row) => sum + Number(row.amountNpr), 0);
  const net = totalIncoming - totalOutgoing;
  res.json({
    success: true,
    transactions: transactions.map((row) => ({
      id: row.id,
      entry_date: row.entryDate,
      entry_type: row.entryType,
      amount_npr: Number(row.amountNpr),
      remark: row.remark,
      created_at: row.createdAt,
    })),
    summary: {
      receivable: Math.max(-net, 0),
      payable: Math.max(net, 0),
      net,
    },
  });
});

const otpBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("request_access"), email: z.string().email(), password: z.string().min(1) }),
  z.object({ action: z.literal("verify_otp"), session_id: z.string().uuid(), otp: z.string().length(6) }),
  z.object({ action: z.literal("resend_otp"), session_id: z.string().uuid() }),
  z.object({ action: z.literal("get_code"), session_id: z.string().uuid() }),
]);

function decodeBase32(value: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const normalized = value.toUpperCase().replace(/=+$/g, "").replace(/\s+/g, "");
  let bits = "";
  for (const character of normalized) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error("Invalid TOTP secret.");
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Buffer.from(bytes);
}

function createTotp(secret: string): string {
  const counter = BigInt(Math.floor(Date.now() / 30_000));
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(counter);
  const digest = createHmac("sha1", decodeBase32(secret)).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

router.post("/walletmanager/functions/party-otp", async (req, res): Promise<void> => {
  const parsed = otpBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error_code: "VALIDATION_ERROR", message: "Invalid request." });
    return;
  }
  const action = parsed.data;
  if (action.action === "request_access" || action.action === "resend_otp") {
    res.status(503).json({
      ok: false,
      error_code: "EMAIL_SENDER_NOT_CONFIGURED",
      message: "Email verification is unavailable. Please contact an administrator.",
    });
    return;
  }

  const [otpSession] = await db.select().from(walletOtpSessions)
    .where(and(
      eq(walletOtpSessions.id, action.session_id),
      gt(walletOtpSessions.expiresAt, new Date()),
    ))
    .limit(1);
  if (!otpSession || (otpSession.blockedUntil && otpSession.blockedUntil > new Date())) {
    res.json({ ok: false, error_code: "OTP_EXPIRED", message: "Verification session expired." });
    return;
  }

  if (action.action === "verify_otp") {
    let isValid = false;
    try {
      isValid = await bcrypt.compare(action.otp, otpSession.otpHash);
    } catch {
      isValid = false;
    }
    if (!isValid) {
      const attempts = otpSession.attempts + 1;
      await db.update(walletOtpSessions).set({
        attempts,
        blockedUntil: attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null,
      }).where(eq(walletOtpSessions.id, otpSession.id));
      res.json({ ok: false, error_code: "OTP_MISMATCH", message: "The verification code is incorrect.", data: { remaining_attempts: Math.max(0, 5 - attempts) } });
      return;
    }
    await db.update(walletOtpSessions).set({ verifiedAt: new Date() })
      .where(eq(walletOtpSessions.id, otpSession.id));
    const [party] = await db.select().from(walletParties).where(eq(walletParties.id, otpSession.partyId)).limit(1);
    const [account] = party?.email
      ? await db.select({ totpSecret: walletActiveAccounts.totpSecret })
          .from(walletActiveAccounts).where(ilike(walletActiveAccounts.email, party.email)).limit(1)
      : [];
    res.json({
      ok: true,
      data: {
        email: party?.email ?? "",
        password: party?.secretCode ?? "",
        has_totp: Boolean(account?.totpSecret),
      },
    });
    return;
  }

  if (!otpSession.verifiedAt) {
    res.json({ ok: false, error_code: "OTP_NOT_VERIFIED", message: "Verify your email first." });
    return;
  }
  const [party] = await db.select().from(walletParties).where(eq(walletParties.id, otpSession.partyId)).limit(1);
  const [account] = party?.email
    ? await db.select({ totpSecret: walletActiveAccounts.totpSecret })
        .from(walletActiveAccounts).where(ilike(walletActiveAccounts.email, party.email)).limit(1)
    : [];
  if (!account?.totpSecret) {
    res.json({ ok: false, error_code: "TOTP_NOT_CONFIGURED", message: "No authenticator code is configured." });
    return;
  }
  try {
    res.json({ ok: true, data: { code: createTotp(account.totpSecret) } });
  } catch {
    res.json({ ok: false, error_code: "TOTP_INVALID", message: "Authenticator setup is invalid." });
  }
});

router.post("/walletmanager/functions/fetch-usd-npr-rate", requireWalletManagerAuth, async (req, res): Promise<void> => {
  const user = res.locals.walletManagerUser as { role?: string };
  if (user.role !== "ADMIN") {
    res.status(403).json({ success: false, error: "Administrator access required." });
    return;
  }
  try {
    const { rate, updatedAt } = await refreshUsdNprRate();
    res.json({ success: true, rate, updated_at: updatedAt.toISOString() });
  } catch (error) {
    req.log.error({ error }, "Manual USD/NPR rate refresh failed");
    res.status(502).json({
      success: false,
      error: error instanceof Error ? error.message : "Exchange-rate refresh failed.",
    });
  }
});

router.post("/walletmanager/functions/active-email-status", async (req, res): Promise<void> => {
  const parsed = z.string().email().max(320).safeParse(req.body?.email);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  const [record] = await db.select({
    status: walletPaypalEmails.status,
    isActive: walletPaypalAccounts.isActive,
  }).from(walletPaypalEmails)
    .innerJoin(walletPaypalAccounts, eq(walletPaypalEmails.paypalAccountId, walletPaypalAccounts.id))
    .where(ilike(walletPaypalEmails.email, parsed.data))
    .limit(1);
  if (!record) {
    res.json({ status: "not_found" });
    return;
  }
  res.json({ status: record.status === "ACTIVE" && record.isActive ? "active" : "inactive" });
});

export default router;
