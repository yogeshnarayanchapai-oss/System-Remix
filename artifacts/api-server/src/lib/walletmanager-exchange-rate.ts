import { eq } from "drizzle-orm";
import { db, walletNetworthSettings } from "@workspace/db";
import { logger } from "./logger";

const RATE_URL = "https://open.er-api.com/v6/latest/USD";
const NPT_ZONE = "Asia/Kathmandu";
const SIX_AM_NPT_UTC_MINUTES = 15; // Nepal is UTC+05:45 year-round.
const DAY_MS = 24 * 60 * 60 * 1000;

interface OpenExchangeRateResponse {
  result: string;
  base_code: string;
  time_last_update_unix: number;
  rates: Record<string, number>;
}

function kathmanduParts(date: Date): Record<string, string> {
  return Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: NPT_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
}

function kathmanduDateKey(date: Date): string {
  const parts = kathmanduParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function minutesSinceMidnightNpt(date: Date): number {
  const parts = kathmanduParts(date);
  return Number(parts.hour) * 60 + Number(parts.minute);
}

function nextSixAmNpt(now: Date): Date {
  const dateKey = kathmanduDateKey(now);
  const [year, month, day] = dateKey.split("-").map(Number);
  const nextRun = Date.UTC(year, month - 1, day, 0, SIX_AM_NPT_UTC_MINUTES);
  return new Date(nextRun <= now.getTime() ? nextRun + DAY_MS : nextRun);
}

export async function refreshUsdNprRate(): Promise<{ rate: number; updatedAt: Date }> {
  const response = await fetch(RATE_URL, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Exchange-rate provider returned HTTP ${response.status}.`);

  const payload = await response.json() as OpenExchangeRateResponse;
  const rate = payload.rates?.NPR;
  if (payload.result !== "success" || payload.base_code !== "USD" ||
      typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 ||
      typeof payload.time_last_update_unix !== "number") {
    throw new Error("Exchange-rate provider returned an invalid USD/NPR rate.");
  }

  const updatedAt = new Date(payload.time_last_update_unix * 1000);
  if (Number.isNaN(updatedAt.getTime())) throw new Error("Provider returned an invalid update time.");

  const [settings] = await db.select({ id: walletNetworthSettings.id })
    .from(walletNetworthSettings)
    .limit(1);
  if (settings) {
    await db.update(walletNetworthSettings)
      .set({ usdNprRate: String(rate), usdNprUpdatedAt: updatedAt })
      .where(eq(walletNetworthSettings.id, settings.id));
  } else {
    await db.insert(walletNetworthSettings).values({
      usdNprRate: String(rate),
      usdNprUpdatedAt: updatedAt,
    });
  }

  return { rate, updatedAt };
}

export function startDailyUsdNprRefresh(): void {
  const scheduleNext = () => {
    const now = new Date();
    const nextRun = nextSixAmNpt(now);
    const delay = Math.max(1_000, nextRun.getTime() - now.getTime());
    setTimeout(async () => {
      try {
        const result = await refreshUsdNprRate();
        logger.info({ rate: result.rate, updatedAt: result.updatedAt }, "Daily USD/NPR rate refreshed");
      } catch (error) {
        logger.error({ error }, "Daily USD/NPR rate refresh failed");
      } finally {
        scheduleNext();
      }
    }, delay);
    logger.info({ nextRun }, "Scheduled daily USD/NPR refresh");
  };

  void (async () => {
    const now = new Date();
    if (minutesSinceMidnightNpt(now) >= 6 * 60) {
      try {
        const [settings] = await db.select({ usdNprUpdatedAt: walletNetworthSettings.usdNprUpdatedAt })
          .from(walletNetworthSettings)
          .limit(1);
        const refreshedToday = settings?.usdNprUpdatedAt &&
          kathmanduDateKey(settings.usdNprUpdatedAt) === kathmanduDateKey(now);
        if (!refreshedToday) {
          const result = await refreshUsdNprRate();
          logger.info({ rate: result.rate, updatedAt: result.updatedAt }, "Caught up missed USD/NPR refresh");
        }
      } catch (error) {
        logger.error({ error }, "Startup USD/NPR refresh failed");
      }
    }
    scheduleNext();
  })();
}
