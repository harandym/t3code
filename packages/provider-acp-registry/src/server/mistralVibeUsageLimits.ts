import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";

const MONTHLY_WINDOW_DURATION_MINS = 30 * 24 * 60;
const MISTRAL_VIBE_AGENT_ID = "mistral-vibe";
export const MISTRAL_USAGE_ENDPOINT = "https://api.mistral.ai/v1/billing/budget";
const PROBE_TIMEOUT_MS = 10_000;
const KEYRING_TIMEOUT_MS = 1_500;
export const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

export interface MistralVibeUsageLimitsOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly usageAccess?: Effect.Effect<boolean>;
  readonly readKeyring?: () => Effect.Effect<string | undefined>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseKeyFromEnvOrToml(content: string): string | undefined {
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?(MISTRAL_API_KEY|api_key)\s*=\s*(.+)$/iu);
    if (!match?.[2]) continue;
    const value = stripQuotes(match[2].split(/\s+#/u, 1)[0] ?? "");
    if (value.length > 0) return value;
  }
  return undefined;
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function parseKeyFromAuthJson(content: string): string | undefined {
  const parsed = decodeUnknownJson(content);
  if (Option.isNone(parsed) || !isRecord(parsed.value)) return undefined;
  return (
    asNonEmptyString(parsed.value.api_key) ??
    asNonEmptyString(parsed.value.apiKey) ??
    asNonEmptyString(parsed.value.MISTRAL_API_KEY) ??
    asNonEmptyString(parsed.value.access_token)
  );
}

const runKeyringCommand = Effect.fn("MistralVibeUsageLimits.runKeyringCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
): Effect.fn.Return<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make(command, [...args])).pipe(
    Effect.map(asNonEmptyString),
    Effect.timeout(Duration.millis(KEYRING_TIMEOUT_MS)),
    Effect.orElseSucceed(() => undefined),
  );
});

const readKeyFromOsKeyring = Effect.fn("MistralVibeUsageLimits.readKeyFromOsKeyring")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (environment.MISTRAL_VIBE_DISABLE_KEYRING === "1") return undefined;
  const platform = yield* HostProcess.Platform;
  if (platform === "darwin") {
    return (
      (yield* runKeyringCommand("security", [
        "find-generic-password",
        "-s",
        "mistral-vibe",
        "-w",
      ])) ?? (yield* runKeyringCommand("security", ["find-generic-password", "-s", "vibe", "-w"]))
    );
  }
  if (platform === "linux") {
    return (
      (yield* runKeyringCommand("secret-tool", ["lookup", "service", "mistral-vibe"])) ??
      (yield* runKeyringCommand("secret-tool", ["lookup", "service", "vibe"]))
    );
  }
  return undefined;
});

export const resolveMistralVibeApiKey = Effect.fn("MistralVibeUsageLimits.resolveApiKey")(
  function* (
    environment: NodeJS.ProcessEnv,
    homeDir?: string,
    readKeyring?: () => Effect.Effect<string | undefined>,
  ): Effect.fn.Return<
    string | undefined,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const fromEnv = asNonEmptyString(environment.MISTRAL_API_KEY);
    if (fromEnv) return fromEnv;

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedHome = homeDir ?? (yield* HostProcess.HomeDirectory);
    const vibeDir = path.join(resolvedHome, ".vibe");

    const readTextIfPresent = (filePath: string) =>
      fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));

    const envFile = yield* readTextIfPresent(path.join(vibeDir, ".env"));
    if (envFile) {
      const key = parseKeyFromEnvOrToml(envFile);
      if (key) return key;
    }

    const configToml = yield* readTextIfPresent(path.join(vibeDir, "config.toml"));
    if (configToml) {
      const key = parseKeyFromEnvOrToml(configToml);
      if (key) return key;
    }

    const authJson = yield* readTextIfPresent(path.join(vibeDir, "auth.json"));
    if (authJson) {
      const key = parseKeyFromAuthJson(authJson);
      if (key) return key;
    }

    return readKeyring ? yield* readKeyring() : yield* readKeyFromOsKeyring(environment);
  },
);

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error("Mistral Vibe usage response exceeded size limit.");
    }
  }

  let text: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error("Mistral Vibe usage response exceeded size limit.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const buffer = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      buffer.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(buffer);
  } else {
    text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Mistral Vibe usage response exceeded size limit.");
    }
  }

  return JSON.parse(text);
}

function windowUsedPercent(entry: unknown): number | undefined {
  if (!isRecord(entry)) return undefined;
  const direct =
    asFiniteNumber(entry.usage_percentage) ??
    asFiniteNumber(entry.usagePercentage) ??
    asFiniteNumber(entry.used_percent) ??
    asFiniteNumber(entry.usedPercent);
  if (direct !== undefined) return clampPercent(direct);
  const used = asFiniteNumber(entry.used) ?? asFiniteNumber(entry.spent);
  const limit = asFiniteNumber(entry.limit);
  if (used !== undefined && limit !== undefined && limit > 0) {
    return clampPercent((used / limit) * 100);
  }
  const remaining = asFiniteNumber(entry.remaining);
  if (remaining !== undefined && limit !== undefined && limit > 0) {
    return clampPercent(((limit - remaining) / limit) * 100);
  }
  return undefined;
}

function windowResetAt(entry: unknown): string | undefined {
  if (!isRecord(entry)) return undefined;
  const raw =
    asNonEmptyString(entry.reset_at) ??
    asNonEmptyString(entry.resetAt) ??
    asNonEmptyString(entry.resets_at) ??
    asNonEmptyString(entry.resetsAt) ??
    asNonEmptyString(entry.period_end) ??
    asNonEmptyString(entry.periodEnd);
  if (!raw) return undefined;
  const dt = DateTime.make(raw);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

/** A budget entry whose allowance is absent or zero is "not configured", not 0% used. */
function isUnconfiguredBudget(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const initial = asFiniteNumber(entry.initial_budget) ?? asFiniteNumber(entry.initialBudget);
  return initial !== undefined && initial <= 0;
}

function paygoEnabledFlag(entry: unknown): boolean | undefined {
  if (!isRecord(entry)) return undefined;
  if (typeof entry.payg_enabled === "boolean") return entry.payg_enabled;
  if (typeof entry.enabled === "boolean") return entry.enabled;
  return undefined;
}

function mapMistralUsagePayloadToLimits(
  payload: unknown,
  checkedAt: string,
): ServerProviderUsageLimits {
  if (!isRecord(payload)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Mistral Vibe returned an invalid usage response.",
    });
  }

  const windows: ServerProviderUsageWindow[] = [];

  const vibeEntry = payload.vibe_budget ?? payload.vibeBudget;
  const vibeUsed = windowUsedPercent(vibeEntry);
  if (!isUnconfiguredBudget(vibeEntry) && vibeUsed !== undefined) {
    const resetsAt = windowResetAt(vibeEntry);
    windows.push({
      id: "vibe_monthly",
      kind: "monthly",
      label: "Vibe monthly",
      usedPercent: vibeUsed,
      windowDurationMins: MONTHLY_WINDOW_DURATION_MINS,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  const apiEntry = payload.api_budget ?? payload.apiBudget;
  const apiUsed = windowUsedPercent(apiEntry);
  if (!isUnconfiguredBudget(apiEntry) && apiUsed !== undefined) {
    const resetsAt = windowResetAt(apiEntry);
    windows.push({
      id: "api_monthly",
      kind: "monthly",
      label: "API monthly",
      usedPercent: apiUsed,
      windowDurationMins: MONTHLY_WINDOW_DURATION_MINS,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  const paygoEntry = payload.paygo ?? payload.pay_as_you_go;
  const paygoUsed = windowUsedPercent(paygoEntry);
  if (paygoUsed !== undefined) {
    const resetsAt = windowResetAt(paygoEntry);
    windows.push({
      id: "paygo",
      kind: "other",
      label: "Pay-as-you-go",
      usedPercent: paygoUsed,
      ...(resetsAt ? { resetsAt } : {}),
    });
  } else {
    const paygoEnabled =
      paygoEnabledFlag(paygoEntry) ??
      paygoEnabledFlag(vibeEntry) ??
      paygoEnabledFlag(apiEntry) ??
      (typeof payload.payg_enabled === "boolean" ? payload.payg_enabled : undefined) ??
      (typeof payload.pay_as_you_go_enabled === "boolean"
        ? payload.pay_as_you_go_enabled
        : undefined);
    if (paygoEnabled === true) {
      windows.push({
        id: "paygo",
        kind: "other",
        label: "Pay-as-you-go (enabled)",
        usedPercent: 0,
      });
    }
  }

  if (windows.length === 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Mistral Vibe did not return usable quota information.",
    });
  }

  return makeUsageLimits({ checkedAt, windows });
}

export function isMistralVibeAgent(settings: {
  readonly source?: string;
  readonly agentId?: string;
}): boolean {
  return settings.source !== "local" && settings.agentId?.trim() === MISTRAL_VIBE_AGENT_ID;
}

export function readMistralVibeUsageLimits(
  options: MistralVibeUsageLimitsOptions,
): Effect.Effect<ServerProviderUsageLimits> {
  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const apiKey = yield* resolveMistralVibeApiKey(
      options.environment,
      options.homeDir,
      options.readKeyring,
    );

    if (!apiKey) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Configure MISTRAL_API_KEY or sign in to Mistral Vibe to see limits.",
      });
    }

    const fetchFn = options.fetch ?? globalThis.fetch;
    const endpoint = options.endpoint ?? MISTRAL_USAGE_ENDPOINT;

    const response = yield* Effect.tryPromise({
      try: () =>
        fetchFn(endpoint, {
          method: "GET",
          headers: {
            // DashboardContextAuth expects `x-api-key`; Vibe API keys are accepted as Bearer.
            "x-api-key": apiKey,
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        }),
      catch: (error) =>
        error instanceof Error ? error.message : "Could not reach Mistral usage endpoint.",
    });

    if (!response.ok) {
      const message =
        response.status === 401 || response.status === 403
          ? "Mistral API key was rejected when checking usage limits."
          : response.status === 429
            ? "Mistral usage endpoint rate-limited the check. Refresh to retry."
            : `Could not read Mistral Vibe limits (HTTP ${response.status}).`;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message,
      });
    }

    const payload = yield* Effect.tryPromise({
      try: () => readBoundedJson(response, MAX_RESPONSE_BYTES),
      catch: (error) =>
        error instanceof Error && error.message.includes("size limit")
          ? error.message
          : "Mistral Vibe returned an invalid JSON usage response.",
    });

    return mapMistralUsagePayloadToLimits(payload, checkedAt);
  }).pipe(
    Effect.timeout(PROBE_TIMEOUT_MS),
    Effect.catch((error) =>
      Effect.map(DateTime.now, (now) =>
        makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(now),
          reason: "probeFailed",
          message:
            typeof error === "string"
              ? error
              : "Could not read Mistral Vibe limits. Refresh provider status to retry.",
        }),
      ),
    ),
  );

  // Fail closed when usageAccess is absent or denied.
  return withUsageAccess(
    options.usageAccess ?? Effect.succeed(false),
    read.pipe(Effect.provide(NodeServices.layer)),
  );
}
