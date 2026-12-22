import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  isMistralVibeAgent,
  MAX_RESPONSE_BYTES,
  MISTRAL_USAGE_ENDPOINT,
  readMistralVibeUsageLimits,
  resolveMistralVibeApiKey,
} from "./mistralVibeUsageLimits.ts";

describe("mistralVibeUsageLimits", () => {
  it("matches only the mistral-vibe registry agent", () => {
    expect(isMistralVibeAgent({ source: "registry", agentId: "mistral-vibe" })).toBe(true);
    expect(isMistralVibeAgent({ source: "registry", agentId: "other-agent" })).toBe(false);
    expect(isMistralVibeAgent({ source: "local", agentId: "mistral-vibe" })).toBe(false);
  });

  it.layer(NodeServices.layer)("probe & credential resolution", (it) => {
    it.effect(
      "maps monthly Vibe, API monthly, and pay-as-you-go windows from /v1/billing/budget",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
          const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
            new Response(
              JSON.stringify({
                vibe_budget: {
                  usage_percentage: 35,
                  initial_budget: 150,
                  currency: "USD",
                  reset_at: "2027-01-01T00:00:00.000Z",
                  payg_enabled: false,
                },
                api_budget: {
                  usage_percentage: 62.5,
                  initial_budget: 15,
                  reset_at: "2027-01-01T00:00:00.000Z",
                },
                payg_enabled: false,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );

          const limits = yield* readMistralVibeUsageLimits({
            environment: { MISTRAL_API_KEY: "test-key" },
            homeDir: home,
            fetch: fetchMock,
            usageAccess: Effect.succeed(true),
          });

          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(fetchMock.mock.calls[0]?.[0]).toBe(MISTRAL_USAGE_ENDPOINT);
          expect(MISTRAL_USAGE_ENDPOINT).toBe("https://api.mistral.ai/v1/billing/budget");
          const sentHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
          expect(sentHeaders["x-api-key"]).toBe("test-key");
          expect(sentHeaders.Authorization).toBe("Bearer test-key");
          expect(limits.unavailable).toBeUndefined();
          expect(limits.windows).toEqual([
            {
              id: "api_monthly",
              kind: "monthly",
              label: "API monthly",
              usedPercent: 62.5,
              windowDurationMins: 30 * 24 * 60,
              resetsAt: "2027-01-01T00:00:00.000Z",
            },
            {
              id: "vibe_monthly",
              kind: "monthly",
              label: "Vibe monthly",
              usedPercent: 35,
              windowDurationMins: 30 * 24 * 60,
              resetsAt: "2027-01-01T00:00:00.000Z",
            },
          ]);
        }),
    );

    it.effect("shows pay-as-you-go when enabled and hides an unconfigured budget", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
        const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
          new Response(
            JSON.stringify({
              vibe_budget: {
                usage_percentage: 10,
                initial_budget: 150,
                payg_enabled: true,
              },
              api_budget: { usage_percentage: 100, initial_budget: 0 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );

        const limits = yield* readMistralVibeUsageLimits({
          environment: { MISTRAL_API_KEY: "test-key" },
          homeDir: home,
          fetch: fetchMock,
          usageAccess: Effect.succeed(true),
        });

        expect(limits.windows.map((window) => window.id)).toEqual(["vibe_monthly", "paygo"]);
        expect(limits.windows.find((window) => window.id === "paygo")?.usedPercent).toBe(0);
      }),
    );

    it.effect("reports unsupported when credentials are missing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
        const fetchMock = vi.fn<typeof globalThis.fetch>();
        const limits = yield* readMistralVibeUsageLimits({
          environment: { MISTRAL_VIBE_DISABLE_KEYRING: "1" },
          homeDir: home,
          fetch: fetchMock,
          usageAccess: Effect.succeed(true),
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable?.reason).toBe("unsupported");
      }),
    );

    it.effect("fails closed when usageAccess is absent or denied", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
        const fetchMock = vi.fn<typeof globalThis.fetch>();
        const absent = yield* readMistralVibeUsageLimits({
          environment: { MISTRAL_API_KEY: "test-key" },
          homeDir: home,
          fetch: fetchMock,
        });
        const denied = yield* readMistralVibeUsageLimits({
          environment: { MISTRAL_API_KEY: "test-key" },
          homeDir: home,
          fetch: fetchMock,
          usageAccess: Effect.succeed(false),
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(absent.needsUsageAccess).toBe(true);
        expect(absent.windows).toEqual([]);
        expect(denied.needsUsageAccess).toBe(true);
        expect(denied.windows).toEqual([]);
      }),
    );

    it.effect("resolves credentials from ~/.vibe config files and falls back to keyring", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
        const vibeDir = path.join(home, ".vibe");
        yield* fs.makeDirectory(vibeDir, { recursive: true });
        yield* fs.writeFileString(path.join(vibeDir, ".env"), 'MISTRAL_API_KEY="from-env"\n');
        expect(yield* resolveMistralVibeApiKey({}, home)).toBe("from-env");

        yield* fs.remove(path.join(vibeDir, ".env"));
        yield* fs.writeFileString(path.join(vibeDir, "config.toml"), 'api_key = "from-toml"\n');
        expect(yield* resolveMistralVibeApiKey({}, home)).toBe("from-toml");

        yield* fs.remove(path.join(vibeDir, "config.toml"));
        yield* fs.writeFileString(
          path.join(vibeDir, "auth.json"),
          JSON.stringify({ api_key: "from-auth" }),
        );
        expect(yield* resolveMistralVibeApiKey({}, home)).toBe("from-auth");

        yield* fs.remove(path.join(vibeDir, "auth.json"));
        expect(
          yield* resolveMistralVibeApiKey({}, home, () => Effect.succeed("from-keyring")),
        ).toBe("from-keyring");
      }),
    );

    it.effect("rejects oversized responses exceeding the byte cap", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
        const oversized = "x".repeat(MAX_RESPONSE_BYTES + 10);
        const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
          new Response(oversized, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );

        const limits = yield* readMistralVibeUsageLimits({
          environment: { MISTRAL_API_KEY: "test-key" },
          homeDir: home,
          fetch: fetchMock,
          usageAccess: Effect.succeed(true),
        });

        expect(limits.windows).toEqual([]);
        expect(limits.unavailable?.reason).toBe("probeFailed");
        expect(limits.unavailable?.message).toContain("size limit");
      }),
    );

    it.effect.each([401, 429, 500])(
      "maps HTTP %d responses to probeFailed and preserves last-good limits",
      (status) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mistral-vibe-" });
          const good = yield* readMistralVibeUsageLimits({
            environment: { MISTRAL_API_KEY: "test-key" },
            homeDir: home,
            usageAccess: Effect.succeed(true),
            fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(
              new Response(
                JSON.stringify({
                  vibe_budget: { used: 20, limit: 100 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          });

          const failed = yield* readMistralVibeUsageLimits({
            environment: { MISTRAL_API_KEY: "test-key" },
            homeDir: home,
            usageAccess: Effect.succeed(true),
            fetch: vi
              .fn<typeof globalThis.fetch>()
              .mockResolvedValue(new Response("error", { status })),
          });

          expect(failed.unavailable?.reason).toBe("probeFailed");
          expect(failed.windows).toEqual([]);

          const resolved = resolveUsageLimitsAfterProbe({
            published: good,
            probed: failed,
          });
          expect(resolved).toEqual(good);
        }),
    );
  });
});
