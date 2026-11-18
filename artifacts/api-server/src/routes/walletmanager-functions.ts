import { Router } from "express";
import { eq, ilike } from "drizzle-orm";
import { z } from "zod";
import { db, walletPaypalAccounts, walletPaypalEmails } from "@workspace/db";

const router = Router();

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
