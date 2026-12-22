import { describe, expect, it } from "@effect/vitest";

import { decodeNanogptQuota, decodeNanogptQuotaJson } from "./nanogptQuota.ts";

describe("decodeNanogptQuota", () => {
  it("decodes nested daily and weekly token usage objects", () => {
    const resetMs = Date.parse("2026-12-23T00:00:00.000Z");
    const periodEndMs = Date.parse("2026-12-30T00:00:00.000Z");
    const accounts = decodeNanogptQuota({
      active: true,
      state: "active",
      dailyInputTokens: {
        used: 250,
        limit: 1000,
        remaining: 750,
        percentUsed: 0.25,
        resetAt: resetMs,
      },
      weeklyInputTokens: {
        used: 300,
        limit: 600,
      },
      period: { currentPeriodEnd: periodEndMs },
      allowOverage: false,
      routing: "standard",
      degraded: false,
    });

    expect(accounts).toEqual([
      {
        id: "nanogpt",
        label: "NanoGPT",
        windows: [
          {
            id: "daily",
            kind: "session",
            label: "Daily",
            usedPercent: 25,
            windowDurationMins: 1440,
            resetsAt: "2026-12-23T00:00:00.000Z",
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 50,
            windowDurationMins: 10080,
            resetsAt: "2026-12-30T00:00:00.000Z",
          },
        ],
      },
    ]);
  });

  it("scales fractional percentUsed and clamps to [0, 100]", () => {
    const accounts = decodeNanogptQuota({
      active: true,
      dailyInputTokens: { percentUsed: 1.42 },
      weeklyInputTokens: { percentUsed: -0.12 },
    });

    expect(accounts?.[0]?.windows).toEqual([
      { id: "daily", kind: "session", label: "Daily", usedPercent: 100, windowDurationMins: 1440 },
      { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 0, windowDurationMins: 10080 },
    ]);
  });

  it("converts epoch-ms and ISO string resetAt values", () => {
    const epochMs = Date.parse("2026-12-25T12:30:00.000Z");
    const accounts = decodeNanogptQuota({
      active: true,
      dailyInputTokens: { percentUsed: 0.1, resetAt: epochMs },
      weeklyInputTokens: { percentUsed: 0.2, resetAt: "2026-12-29T08:00:00Z" },
    });

    expect(accounts?.[0]?.windows[0]?.resetsAt).toBe("2026-12-25T12:30:00.000Z");
    expect(accounts?.[0]?.windows[1]?.resetsAt).toBe("2026-12-29T08:00:00.000Z");
  });

  it("annotates degraded payloads instead of silently showing them as reliable", () => {
    const emptyDegraded = decodeNanogptQuota({
      active: true,
      degraded: true,
    });
    expect(emptyDegraded).toEqual([{ id: "nanogpt", label: "NanoGPT (degraded)", windows: [] }]);

    const withWindows = decodeNanogptQuota({
      active: true,
      status: "degraded",
      dailyInputTokens: { percentUsed: 0.4 },
    });
    expect(withWindows).toEqual([
      {
        id: "nanogpt",
        label: "NanoGPT (degraded)",
        windows: [
          {
            id: "daily",
            kind: "session",
            label: "Daily",
            usedPercent: 40,
            windowDurationMins: 1440,
          },
        ],
      },
    ]);
  });

  it("handles active: false gracefully", () => {
    const accounts = decodeNanogptQuota({
      active: false,
      dailyInputTokens: { percentUsed: 0.8 },
    });
    expect(accounts).toEqual([{ id: "nanogpt", label: "NanoGPT", windows: [] }]);
  });

  it("returns null for invalid JSON or non-object payloads", () => {
    expect(decodeNanogptQuotaJson("{not valid json")).toBeNull();
    expect(decodeNanogptQuotaJson("[]")).toBeNull();
    expect(decodeNanogptQuotaJson("null")).toBeNull();
    expect(decodeNanogptQuotaJson("42")).toBeNull();
  });
});
