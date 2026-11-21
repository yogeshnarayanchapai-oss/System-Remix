import { Router, type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  walletAuthUsers,
  walletUserAccountAccess,
  walletUserRoles,
  walletUsers,
} from "@workspace/db";

const router = Router();
const loginBody = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(1024),
});

interface WalletManagerRequest extends Request {
  walletManagerUserId?: string;
}

interface WalletManagerUser {
  id: string;
  email: string;
  role: "ADMIN" | "EDITOR";
  paypalAccountIds: string[];
  nepaliAccountIds: string[];
}

function jwtSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is required for Wallet Manager authentication.");
  return secret;
}

function bearerToken(req: Request): string | null {
  const value = req.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice(7) : null;
}

async function loadWalletManagerUser(userId: string, includeInactive = false): Promise<WalletManagerUser | null> {
  const [authUser] = await db
    .select({ id: walletAuthUsers.id, email: walletAuthUsers.email, isActive: walletAuthUsers.isActive })
    .from(walletAuthUsers)
    .where(eq(walletAuthUsers.id, userId))
    .limit(1);
  if (!authUser || (!authUser.isActive && !includeInactive)) return null;

  const [profile] = await db
    .select({ email: walletUsers.email })
    .from(walletUsers)
    .where(eq(walletUsers.id, userId))
    .limit(1);
  if (!profile) return null;

  const roles = await db
    .select({ role: walletUserRoles.role })
    .from(walletUserRoles)
    .where(eq(walletUserRoles.userId, userId));
  const role = roles.some((item) => item.role === "ADMIN") ? "ADMIN" : "EDITOR";

  const access = await db
    .select({
      paypalAccountId: walletUserAccountAccess.paypalAccountId,
      nepaliAccountId: walletUserAccountAccess.nepaliAccountId,
    })
    .from(walletUserAccountAccess)
    .where(eq(walletUserAccountAccess.userId, userId));

  return {
    id: userId,
    email: profile.email || authUser.email || "",
    role,
    paypalAccountIds: access.flatMap((item) => item.paypalAccountId ? [item.paypalAccountId] : []),
    nepaliAccountIds: access.flatMap((item) => item.nepaliAccountId ? [item.nepaliAccountId] : []),
  };
}

export async function requireWalletManagerAuth(
  req: WalletManagerRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = bearerToken(req);
  if (!token) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const payload = jwt.verify(token, jwtSecret(), { audience: "walletmanager" }) as jwt.JwtPayload;
    const userId = payload.sub;
    if (typeof userId !== "string") {
      res.status(401).json({ error: "Invalid session" });
      return;
    }
    const user = await loadWalletManagerUser(userId);
    if (!user) {
      res.status(401).json({ error: "User not found" });
      return;
    }
    req.walletManagerUserId = userId;
    res.locals.walletManagerUser = user;
    next();
  } catch {
    res.status(401).json({ error: "Invalid session" });
  }
}

router.post("/walletmanager/auth/login", async (req, res): Promise<void> => {
  const parsed = loginBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter a valid email and password." });
    return;
  }

  const email = parsed.data.email.trim().toLowerCase();
  const [account] = await db
    .select({
      id: walletAuthUsers.id,
      passwordHash: walletAuthUsers.passwordHash,
      isActive: walletAuthUsers.isActive,
    })
    .from(walletAuthUsers)
    .where(sql`lower(${walletAuthUsers.email}) = ${email}`)
    .limit(1);

  if (!account?.isActive || !account.passwordHash || !(await bcrypt.compare(parsed.data.password, account.passwordHash))) {
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }

  const user = await loadWalletManagerUser(account.id);
  if (!user) {
    res.status(403).json({ error: "This account is missing its Wallet Manager profile." });
    return;
  }

  const token = jwt.sign(
    { sub: user.id },
    jwtSecret(),
    { audience: "walletmanager", expiresIn: "12h" },
  );
  res.json({ token, user });
});

router.get("/walletmanager/auth/me", requireWalletManagerAuth, (_req, res): void => {
  res.json(res.locals.walletManagerUser);
});

router.post("/walletmanager/auth/logout", (_req, res): void => {
  res.json({ success: true });
});

export async function requireWalletManagerAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  await requireWalletManagerAuth(req, res, async () => {
    if ((res.locals.walletManagerUser as WalletManagerUser).role !== "ADMIN") {
      res.status(403).json({ error: "Administrator access required." });
      return;
    }
    next();
  });
}

const adminActionBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("get_users") }),
  z.object({
    action: z.literal("create_user"),
    email: z.string().email().max(320),
    password: z.string().min(6).max(1024),
    role: z.enum(["ADMIN", "EDITOR"]),
  }),
  z.object({ action: z.literal("update_password"), user_id: z.string().uuid(), password: z.string().min(6).max(1024) }),
  z.object({ action: z.literal("toggle_user_status"), user_id: z.string().uuid(), is_active: z.boolean() }),
]);

router.post("/walletmanager/functions/admin-user-management", requireWalletManagerAdmin, async (req, res): Promise<void> => {
  const parsed = adminActionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid user management request." });
    return;
  }

  const action = parsed.data;
  try {
    if (action.action === "get_users") {
      const accounts = await db.select().from(walletAuthUsers);
      const users = await Promise.all(accounts.map(async (account) => {
        const user = await loadWalletManagerUser(account.id, true);
        if (!user) return null;
        return {
          user_id: account.id,
          email: user.email,
          role: user.role,
          created_at: account.createdAt,
          is_active: account.isActive,
          paypalAccountIds: user.paypalAccountIds,
          nepaliAccountIds: user.nepaliAccountIds,
        };
      }));
      res.json({ users: users.filter(Boolean) });
      return;
    }

    if (action.action === "create_user") {
      const id = randomUUID();
      const email = action.email.trim().toLowerCase();
      const [existing] = await db.select({ id: walletAuthUsers.id }).from(walletAuthUsers)
        .where(sql`lower(${walletAuthUsers.email}) = ${email}`).limit(1);
      if (existing) {
        res.status(409).json({ error: "Email already exists." });
        return;
      }
      const passwordHash = await bcrypt.hash(action.password, 12);
      await db.transaction(async (tx) => {
        await tx.insert(walletAuthUsers).values({ id, email, passwordHash, isActive: true });
        await tx.insert(walletUsers).values({ id, email, role: "ADMIN" });
        await tx.insert(walletUserRoles).values({ userId: id, role: action.role });
      });
      res.status(201).json({ success: true, user_id: id });
      return;
    }

    if (action.action === "update_password") {
      const passwordHash = await bcrypt.hash(action.password, 12);
      const [updated] = await db.update(walletAuthUsers)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(walletAuthUsers.id, action.user_id))
        .returning({ id: walletAuthUsers.id });
      if (!updated) {
        res.status(404).json({ error: "User not found." });
        return;
      }
      res.json({ success: true });
      return;
    }

    const [updated] = await db.update(walletAuthUsers)
      .set({ isActive: action.is_active, updatedAt: new Date() })
      .where(eq(walletAuthUsers.id, action.user_id))
      .returning({ id: walletAuthUsers.id });
    if (!updated) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    req.log.error({ error }, "Wallet Manager user management failed");
    res.status(400).json({ error: "Could not complete the user management request." });
  }
});

export default router;
