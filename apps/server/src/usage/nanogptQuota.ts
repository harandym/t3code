import { type HttpQuotaAccount, type ServerProviderUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export const DEFAULT_NANOGPT_USAGE_URL =
  "https://nano-gpt.com/api/management/v1/subscription/usage";

type QuotaAccount = typeof HttpQuotaAccount.Type;
type QuotaWindow = QuotaAccount["windows"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function toIsoDateTime(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const dt = DateTime.make(value);
    return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const dt = DateTime.make(value.trim());
    return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
  }
  return undefined;
}

function extractWindowPercent(
  field: unknown,
  fallbackPercent: number | undefined,
): number | undefined {
  if (isRecord(field)) {
    const used = finiteNumber(field.used);
    const limit = finiteNumber(field.limit);
    if (used !== undefined && limit !== undefined && limit > 0) {
      return clampPercent((used / limit) * 100);
    }
    const remaining = finiteNumber(field.remaining);
    if (remaining !== undefined && limit !== undefined && limit > 0) {
      return clampPercent(((limit - remaining) / limit) * 100);
    }
    // NanoGPT reports percentUsed as a 0..1 fraction (e.g. 0.25 means 25%).
    const percentUsed = finiteNumber(field.percentUsed);
    if (percentUsed !== undefined) return clampPercent(percentUsed * 100);
    return fallbackPercent === undefined ? undefined : clampPercent(fallbackPercent * 100);
  }
  if (finiteNumber(field) !== undefined && fallbackPercent !== undefined) {
    return clampPercent(fallbackPercent * 100);
  }
  return undefined;
}

function isDegradedPayload(raw: Record<string, unknown>): boolean {
  return (
    raw.degraded === true ||
    raw.isDegraded === true ||
    raw.status === "degraded" ||
    raw.state === "degraded"
  );
}

function extractWindowResetAt(
  field: unknown,
  fallbackResetAt: string | undefined,
): string | undefined {
  if (isRecord(field)) {
    return toIsoDateTime(field.resetAt) ?? fallbackResetAt;
  }
  return fallbackResetAt;
}

const DAILY_WINDOW_DURATION_MINS = 24 * 60;
const WEEKLY_WINDOW_DURATION_MINS = 7 * 24 * 60;

function makeWindow(
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  label: string,
  usedPercent: number,
  resetsAt: string | undefined,
  windowDurationMins?: number,
): QuotaWindow {
  return {
    id,
    kind,
    label,
    usedPercent: clampPercent(usedPercent),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

/**
 * Decode a NanoGPT subscription usage payload into display-only quota accounts.
 * Returns `null` when the payload is not a JSON object.
 */
export function decodeNanogptQuota(raw: unknown): ReadonlyArray<QuotaAccount> | null {
  if (!isRecord(raw)) return null;

  const active = raw.active;
  const period = isRecord(raw.period) ? raw.period : undefined;
  const topLevelResetAt = toIsoDateTime(raw.resetAt) ?? toIsoDateTime(period?.currentPeriodEnd);
  const topLevelPercent = finiteNumber(raw.percentUsed);

  const degraded = isDegradedPayload(raw);
  const label = degraded ? "NanoGPT (degraded)" : "NanoGPT";

  if (active === false) {
    return [{ id: "nanogpt", label, windows: [] }];
  }

  const windows: QuotaWindow[] = [];

  if ("dailyInputTokens" in raw) {
    const percent = extractWindowPercent(raw.dailyInputTokens, topLevelPercent);
    if (percent !== undefined) {
      windows.push(
        makeWindow(
          "daily",
          "session",
          "Daily",
          percent,
          extractWindowResetAt(raw.dailyInputTokens, topLevelResetAt),
          DAILY_WINDOW_DURATION_MINS,
        ),
      );
    }
  }

  if ("weeklyInputTokens" in raw) {
    const percent = extractWindowPercent(raw.weeklyInputTokens, topLevelPercent);
    if (percent !== undefined) {
      windows.push(
        makeWindow(
          "weekly",
          "weekly",
          "Weekly",
          percent,
          extractWindowResetAt(raw.weeklyInputTokens, topLevelResetAt),
          WEEKLY_WINDOW_DURATION_MINS,
        ),
      );
    }
  }

  if (windows.length === 0 && topLevelPercent !== undefined) {
    windows.push(makeWindow("usage", "other", "Usage", topLevelPercent * 100, topLevelResetAt));
  }

  if (windows.length === 0 && !degraded) {
    return null;
  }

  return [{ id: "nanogpt", label, windows }];
}

export function decodeNanogptQuotaJson(text: string): ReadonlyArray<QuotaAccount> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return decodeNanogptQuota(parsed);
}
