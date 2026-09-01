import { describe, expect, it } from "vitest";
import { IMAGE_DEFAULTS, RECEIVE_DEFAULTS, resolveSnowLumaAccount } from "../src/config.js";
import type { SnowLumaHostConfig } from "../src/types.js";

function hostConfig(snowluma: Record<string, unknown>): SnowLumaHostConfig {
  return { channels: { snowluma } } as SnowLumaHostConfig;
}

// ── debug ────────────────────────────────────────────────────────────────

describe("resolveSnowLumaAccount — debug", () => {
  it("defaults debug to false", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/" }));
    expect(account.debug).toBe(false);
  });

  it("honours an explicit debug flag", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/", debug: true }));
    expect(account.debug).toBe(true);
  });

  it("ignores a non-boolean debug value and falls back to false", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/", debug: "yes" }));
    expect(account.debug).toBe(false);
  });
});

// ── receive.history ────────────────────────────────────────────────────────

describe("resolveSnowLumaAccount — receive.history", () => {
  it("applies the built-in history defaults when unset", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/" }));
    expect(account.receive.history).toEqual(RECEIVE_DEFAULTS.history);
    expect(account.receive.history.enabled).toBe(true);
  });

  it("resolves explicit history overrides", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({
        wsUrl: "ws://x/",
        receive: { history: { enabled: false, maxMessages: 5, maxChars: 1000, maxAgeMs: 60000 } },
      }),
    );
    expect(account.receive.history).toEqual({ enabled: false, maxMessages: 5, maxChars: 1000, maxAgeMs: 60000 });
  });

  it("falls back to defaults for invalid history numbers, and allows maxAgeMs 0", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({
        wsUrl: "ws://x/",
        receive: { history: { maxMessages: -3, maxChars: 0, maxAgeMs: 0 } },
      }),
    );
    expect(account.receive.history.maxMessages).toBe(RECEIVE_DEFAULTS.history.maxMessages);
    expect(account.receive.history.maxChars).toBe(RECEIVE_DEFAULTS.history.maxChars);
    expect(account.receive.history.maxAgeMs).toBe(0);
  });

  it("keeps the history queue independent of the digest queue in the resolved account", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({
        wsUrl: "ws://x/",
        receive: { digest: { enabled: true }, history: { enabled: true } },
      }),
    );
    expect(account.receive.digest.enabled).toBe(true);
    expect(account.receive.history.enabled).toBe(true);
  });
});

// ── image ──────────────────────────────────────────────────────────────────

describe("resolveSnowLumaAccount — image", () => {
  it("applies the documented defaults", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/" }));
    expect(account.image).toEqual(IMAGE_DEFAULTS);
  });

  it("honours explicit overrides", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({
        wsUrl: "ws://x/",
        image: {
          enabled: false,
          maxPerMessage: 1,
          maxBytes: 1024,
          timeoutMs: 5000,
          allowPrivateNetwork: true,
          tool: false,
          allowedHosts: ["example.com", " "],
        },
      }),
    );
    expect(account.image).toMatchObject({
      enabled: false,
      maxPerMessage: 1,
      maxBytes: 1024,
      timeoutMs: 5000,
      allowPrivateNetwork: true,
      tool: false,
      allowedHosts: ["example.com"],
    });
  });

  it("treats maxDimensionPx 0 as 'never resize' rather than a missing value", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({ wsUrl: "ws://x/", image: { maxDimensionPx: 0 } }),
    );
    expect(account.image.maxDimensionPx).toBe(0);
  });

  it("falls back to the built-in hosts when allowedHosts is empty", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({ wsUrl: "ws://x/", image: { allowedHosts: [] } }),
    );
    expect(account.image.allowedHosts).toEqual(IMAGE_DEFAULTS.allowedHosts);
  });

  it("ignores nonsensical numbers and keeps the defaults", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({
        wsUrl: "ws://x/",
        image: { maxPerMessage: 0, maxBytes: -1, timeoutMs: "soon", maxDimensionPx: -5 },
      }),
    );
    expect(account.image.maxPerMessage).toBe(IMAGE_DEFAULTS.maxPerMessage);
    expect(account.image.maxBytes).toBe(IMAGE_DEFAULTS.maxBytes);
    expect(account.image.timeoutMs).toBe(IMAGE_DEFAULTS.timeoutMs);
    expect(account.image.maxDimensionPx).toBe(IMAGE_DEFAULTS.maxDimensionPx);
  });
});

// ── image — channel-standard key interop ────────────────────────────────────

describe("resolveSnowLumaAccount — image and the shared channel keys", () => {
  it("takes maxBytes from the account's mediaMaxMb when image.maxBytes is unset", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/", mediaMaxMb: 2 }));
    expect(account.image.maxBytes).toBe(2 * 1024 * 1024);
  });

  it("falls back to agents.defaults.mediaMaxMb below the account key", () => {
    const cfg = {
      channels: { snowluma: { wsUrl: "ws://x/" } },
      agents: { defaults: { mediaMaxMb: 3 } },
    } as SnowLumaHostConfig;
    expect(resolveSnowLumaAccount(cfg).image.maxBytes).toBe(3 * 1024 * 1024);
  });

  it("prefers the account's mediaMaxMb over the global default", () => {
    const cfg = {
      channels: { snowluma: { wsUrl: "ws://x/", mediaMaxMb: 2 } },
      agents: { defaults: { mediaMaxMb: 3 } },
    } as SnowLumaHostConfig;
    expect(resolveSnowLumaAccount(cfg).image.maxBytes).toBe(2 * 1024 * 1024);
  });

  it("lets the more specific image.maxBytes win over both", () => {
    const cfg = {
      channels: { snowluma: { wsUrl: "ws://x/", mediaMaxMb: 2, image: { maxBytes: 4096 } } },
      agents: { defaults: { mediaMaxMb: 3 } },
    } as SnowLumaHostConfig;
    expect(resolveSnowLumaAccount(cfg).image.maxBytes).toBe(4096);
  });

  it.each([
    ["dangerouslyAllowPrivateNetwork", { dangerouslyAllowPrivateNetwork: true }],
    ["allowPrivateNetwork", { allowPrivateNetwork: true }],
    ["network.dangerouslyAllowPrivateNetwork", { network: { dangerouslyAllowPrivateNetwork: true } }],
    ["network.allowPrivateNetwork", { network: { allowPrivateNetwork: true } }],
  ])("honours the channel-standard %s opt-in", (_label, patch) => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/", ...patch }));
    expect(account.image.allowPrivateNetwork).toBe(true);
  });

  it("lets an explicit image.allowPrivateNetwork:false override the account-level opt-in", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({
        wsUrl: "ws://x/",
        dangerouslyAllowPrivateNetwork: true,
        image: { allowPrivateNetwork: false },
      }),
    );
    expect(account.image.allowPrivateNetwork).toBe(false);
  });

  it("stays off when nothing opts in", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/" }));
    expect(account.image.allowPrivateNetwork).toBe(false);
  });
});

// ── image.totalTimeoutMs ────────────────────────────────────────────────────

describe("resolveSnowLumaAccount — image.totalTimeoutMs", () => {
  it("defaults to 30s", () => {
    const account = resolveSnowLumaAccount(hostConfig({ wsUrl: "ws://x/" }));
    expect(account.image.totalTimeoutMs).toBe(30_000);
  });

  it("is clamped up so it can never pre-empt a single download", () => {
    // A budget below one image's own timeout would cut off even the first
    // download, which is never what an operator means by it.
    const account = resolveSnowLumaAccount(
      hostConfig({ wsUrl: "ws://x/", image: { timeoutMs: 45_000, totalTimeoutMs: 5_000 } }),
    );
    expect(account.image.totalTimeoutMs).toBe(45_000);
  });

  it("honours a larger explicit budget", () => {
    const account = resolveSnowLumaAccount(
      hostConfig({ wsUrl: "ws://x/", image: { timeoutMs: 10_000, totalTimeoutMs: 90_000 } }),
    );
    expect(account.image.totalTimeoutMs).toBe(90_000);
  });
});
