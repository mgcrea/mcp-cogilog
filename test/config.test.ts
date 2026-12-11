import { describe, expect, it } from "vitest";

import { isConfigured, loadConfig } from "#/config";

describe("loadConfig", () => {
  it("defaults to the local COGILOG install, read-only, autostart on", () => {
    const c = loadConfig({});
    expect(c).toMatchObject({
      root: "/Users/Shared/COGILOG",
      host: "127.0.0.1",
      port: 64998,
      database: "serveur",
      allowWrites: false,
      autostart: true,
      detection: true,
      maxRows: 500,
    });
    expect(isConfigured(c)).toBe(false);
  });

  it("reads overrides", () => {
    const c = loadConfig({
      COGILOG_USER: "mcp",
      COGILOG_PASSWORD: "pw",
      COGILOG_ALLOW_WRITES: "true",
      COGILOG_AUTOSTART: "0",
      COGILOG_PORT: "5432",
      COGILOG_DOSSIER: "00002",
    });
    expect(c).toMatchObject({ allowWrites: true, autostart: false, port: 5432, dossier: "00002" });
    expect(isConfigured(c)).toBe(true);
  });

  it("rejects a malformed company suffix", () => {
    expect(() => loadConfig({ COGILOG_DOSSIER: "1" })).toThrow(/5-digit/);
  });
});
