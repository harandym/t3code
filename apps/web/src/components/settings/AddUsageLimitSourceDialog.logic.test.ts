import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import { sourceIdFromUrl } from "./AddUsageLimitSourceDialog.logic";

describe("adding usage limit sources", () => {
  it.each([["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"]])(
    "retains saved configurations for %s and %s",
    (firstUrl, secondUrl) => {
      let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const sources = [
        [firstUrl, "First hub", "first-key"],
        [secondUrl, "Second hub", "second-key"],
        [`${secondUrl}/extra`, "Third hub", "third-key"],
      ] as const;
      for (const [url, label, managementKey] of sources) {
        const id = sourceIdFromUrl(url, settings.usageLimitSources);
        settings = applyServerSettingsPatch(settings, {
          usageLimitSources: {
            [id]: { kind: "cliproxy", url, label, managementKey, enabled: true },
          },
        });
      }
      expect(Object.values(settings.usageLimitSources)).toEqual(
        sources.map(([url, label, managementKey]) => ({
          kind: "cliproxy",
          url,
          label,
          managementKey,
          enabled: true,
        })),
      );
    },
  );

  it("generates distinct ids and retains nanogpt source configurations", () => {
    const url = "https://api.nano-gpt.com/api/subscription/v1/usage";
    const id = sourceIdFromUrl(url, DEFAULT_SERVER_SETTINGS.usageLimitSources, "nanogpt");
    expect(id).toBe("nanogpt-api.nano-gpt.com");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      usageLimitSources: {
        [id]: {
          kind: "nanogpt",
          url,
          label: "NanoGPT",
          managementKey: "ng-test-key",
          enabled: true,
        },
      },
    });
    expect(settings.usageLimitSources[id]).toEqual({
      kind: "nanogpt",
      url,
      label: "NanoGPT",
      managementKey: "ng-test-key",
      enabled: true,
    });
    expect(sourceIdFromUrl(url, settings.usageLimitSources, "nanogpt")).toBe(id);
  });
});
