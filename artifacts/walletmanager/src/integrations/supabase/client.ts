import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./types";

const API_ROOT = "/api/walletmanager";
const SESSION_KEY = "walletmanager-replit-session";

type WalletManagerUser = {
  id: string;
  email: string;
  role: "ADMIN" | "EDITOR";
  paypalAccountIds: string[];
  nepaliAccountIds: string[];
};

type Session = {
  access_token: string;
  token_type: "bearer";
  expires_in: number;
  expires_at: number;
  refresh_token: string;
  user: Record<string, unknown> & { id: string; email: string };
};

type QueryResult = { data: any; error: { message: string } | null };
type Filter = { column: string; op: string; value: unknown };

function getStoredSession(): Session | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) as Session : null;
  } catch {
    return null;
  }
}

function setStoredSession(session: Session | null): void {
  if (typeof localStorage === "undefined") return;
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
}

function mapUser(user: WalletManagerUser): Session["user"] {
  const now = new Date().toISOString();
  return {
    id: user.id,
    aud: "authenticated",
    role: "authenticated",
    email: user.email,
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { role: user.role },
    created_at: now,
    updated_at: now,
    confirmed_at: now,
    email_confirmed_at: now,
    is_anonymous: false,
  };
}

function createSession(token: string, user: WalletManagerUser): Session {
  const expiresIn = 12 * 60 * 60;
  return {
    access_token: token,
    token_type: "bearer",
    expires_in: expiresIn,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    refresh_token: "",
    user: mapUser(user),
  };
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const session = getStoredSession();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (session?.access_token) headers.set("authorization", `Bearer ${session.access_token}`);
  const response = await fetch(url, { ...init, headers });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error?.message || body?.error || body?.message || `Request failed (${response.status})`);
  }
  return body as T;
}

class WalletManagerQuery implements PromiseLike<QueryResult> {
  private action: "select" | "insert" | "update" | "delete" | "upsert" = "select";
  private selection = "*";
  private selected = false;
  private filters: Filter[] = [];
  private orFilters: Filter[] = [];
  private orders: Array<{ column: string; ascending: boolean }> = [];
  private limitValue?: number;
  private offsetValue?: number;
  private values?: Record<string, unknown> | Record<string, unknown>[];
  private conflict?: string;
  private singleMode?: "single" | "maybeSingle";
  private includeMaskedRows = false;

  constructor(private readonly table: string) {}

  select(columns = "*"): this {
    this.selection = columns;
    this.selected = true;
    return this;
  }

  withMaskedActivityRows(): this {
    this.includeMaskedRows = true;
    return this;
  }

  insert(values: Record<string, unknown> | Record<string, unknown>[]): this {
    this.action = "insert";
    this.values = values;
    return this;
  }

  update(values: Record<string, unknown>): this {
    this.action = "update";
    this.values = values;
    return this;
  }

  delete(): this {
    this.action = "delete";
    return this;
  }

  upsert(values: Record<string, unknown> | Record<string, unknown>[], options?: { onConflict?: string }): this {
    this.action = "upsert";
    this.values = values;
    this.conflict = options?.onConflict;
    return this;
  }

  eq(column: string, value: unknown): this { return this.addFilter(column, "eq", value); }
  neq(column: string, value: unknown): this { return this.addFilter(column, "neq", value); }
  gt(column: string, value: unknown): this { return this.addFilter(column, "gt", value); }
  gte(column: string, value: unknown): this { return this.addFilter(column, "gte", value); }
  lt(column: string, value: unknown): this { return this.addFilter(column, "lt", value); }
  lte(column: string, value: unknown): this { return this.addFilter(column, "lte", value); }
  is(column: string, value: unknown): this { return this.addFilter(column, "is", value); }
  in(column: string, values: unknown[]): this { return this.addFilter(column, "in", values); }
  ilike(column: string, value: string): this { return this.addFilter(column, "ilike", value); }
  not(column: string, operator: string, value: unknown): this {
    return this.addFilter(column, operator === "is" ? "notIs" : "neq", value);
  }

  match(values: Record<string, unknown>): this {
    for (const [column, value] of Object.entries(values)) this.eq(column, value);
    return this;
  }

  or(expression: string): this {
    const filters = expression.split(",").map((part) => {
      const [column, op, ...raw] = part.split(".");
      const value = raw.join(".");
      return { column, op: op === "is" && value === "null" ? "is" : op, value: value === "null" ? null : value };
    }).filter((item) => item.column && item.op);
    this.orFilters.push(...filters as Filter[]);
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending !== false });
    return this;
  }

  limit(value: number): this { this.limitValue = value; return this; }
  range(from: number, to: number): this {
    this.offsetValue = from;
    this.limitValue = Math.max(0, to - from + 1);
    return this;
  }
  single(): this { this.singleMode = "single"; return this; }
  maybeSingle(): this { this.singleMode = "maybeSingle"; return this; }

  private addFilter(column: string, op: string, value: unknown): this {
    this.filters.push({ column, op, value });
    return this;
  }

  private async execute(): Promise<QueryResult> {
    try {
      const body = await request<QueryResult>(`${API_ROOT}/data`, {
        method: "POST",
        body: JSON.stringify({
          table: this.table,
          action: this.action,
          select: this.selected ? this.selection : undefined,
          filters: this.filters,
          orFilters: this.orFilters,
          order: this.orders,
          limit: this.limitValue,
          offset: this.offsetValue,
          values: this.values,
          onConflict: this.conflict,
          single: this.singleMode,
          includeMaskedRows: this.includeMaskedRows,
        }),
      });
      return body;
    } catch (error) {
      return { data: null, error: { message: error instanceof Error ? error.message : "Request failed." } };
    }
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(onfulfilled ?? undefined, onrejected ?? undefined);
  }
}

export function withMaskedActivityRows<T>(query: T): T {
  const walletManagerQuery = query as WalletManagerQuery;
  return walletManagerQuery.withMaskedActivityRows() as T;
}

const authListeners = new Set<(event: string, session: Session | null) => void>();

function emitAuthEvent(event: string, session: Session | null): void {
  for (const listener of authListeners) listener(event, session);
}

const auth = {
  onAuthStateChange(callback: (event: string, session: Session | null) => void) {
    authListeners.add(callback);
    void auth.getSession().then(({ data }) => callback("INITIAL_SESSION", data.session));
    return { data: { subscription: { unsubscribe: () => authListeners.delete(callback) } } };
  },
  async getSession() {
    const stored = getStoredSession();
    if (!stored?.access_token) return { data: { session: null }, error: null };
    try {
      const user = await request<WalletManagerUser>(`${API_ROOT}/auth/me`);
      const session = { ...stored, user: mapUser(user) };
      setStoredSession(session);
      return { data: { session }, error: null };
    } catch {
      setStoredSession(null);
      return { data: { session: null }, error: null };
    }
  },
  async getUser() {
    const { data } = await auth.getSession();
    return { data: { user: data.session?.user ?? null }, error: null };
  },
  async signInWithPassword(credentials: { email: string; password: string }) {
    try {
      const result = await request<{ token: string; user: WalletManagerUser }>(`${API_ROOT}/auth/login`, {
        method: "POST",
        body: JSON.stringify(credentials),
      });
      const session = createSession(result.token, result.user);
      setStoredSession(session);
      emitAuthEvent("SIGNED_IN", session);
      return { data: { user: session.user, session }, error: null };
    } catch (error) {
      return { data: { user: null, session: null }, error: error instanceof Error ? error : new Error("Login failed.") };
    }
  },
  async signUp() {
    return {
      data: { user: null, session: null },
      error: new Error("Self-registration is disabled. Ask an administrator to create your account."),
    };
  },
  async signOut() {
    try {
      await request(`${API_ROOT}/auth/logout`, { method: "POST" });
    } catch {
      // Clear the local session even if the stateless logout request cannot reach the server.
    }
    setStoredSession(null);
    emitAuthEvent("SIGNED_OUT", null);
    return { error: null };
  },
  functions: {
    async invoke(name: string, options: { body?: Record<string, unknown>; method?: string } = {}) {
      const method = options.method ?? "POST";
      const url = new URL(`${API_ROOT}/functions/${encodeURIComponent(name)}`, window.location.origin);
      if (method === "GET") {
        for (const [key, value] of Object.entries(options.body ?? {})) {
          if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
        }
      }
      try {
        const data = await request(url.pathname + url.search, {
          method,
          body: method === "GET" ? undefined : JSON.stringify(options.body ?? {}),
        });
        return { data, error: null };
      } catch (error) {
        return { data: null, error: error instanceof Error ? error : new Error("Function request failed.") };
      }
    },
  },
};

const client = {
  from: (table: string) => new WalletManagerQuery(table),
  rpc: async (name: string, args: Record<string, unknown> = {}) => {
    try {
      return await request<QueryResult>(`${API_ROOT}/rpc`, {
        method: "POST",
        body: JSON.stringify({ name, args }),
      });
    } catch (error) {
      return { data: null, error: { message: error instanceof Error ? error.message : "Request failed." } };
    }
  },
  functions: auth.functions,
  auth,
};

// Keep the Supabase-shaped types used by existing hooks while all requests are
// handled by the Replit API. The browser never receives database credentials.
export const supabase = client as unknown as SupabaseClient<Database>;
