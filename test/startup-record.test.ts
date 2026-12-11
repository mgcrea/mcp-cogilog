import { describe, expect, it } from "vitest";

import { buildStartupRecord } from "#/engine/startup-record";

const info = {
  macos: "27.2.1",
  major: 17,
  update: 12,
  startup: "2026.3",
  backup: "2026.4",
  startedAt: new Date(2026, 11, 11, 10, 46, 20),
};

describe("buildStartupRecord", () => {
  it("rewrites the engine fields and keeps the ones it does not understand", () => {
    const previous =
      "27.2.1;17;10;2026.1;2026.1;2026-11-25 23:08:08;22301;127.0.0.1-0.0.0.0-192.168.6.230;COGILOG Startup.app;";
    expect(buildStartupRecord(previous, info)).toBe(
      "27.2.1;17;12;2026.3;2026.4;2026-12-11 10:46:20;22301;127.0.0.1-0.0.0.0-192.168.6.230;COGILOG Startup.app;",
    );
  });

  it("fills sensible defaults when there is no previous record", () => {
    expect(buildStartupRecord(null, info)).toBe(
      "27.2.1;17;12;2026.3;2026.4;2026-12-11 10:46:20;2;127.0.0.1;COGILOG Startup.app;",
    );
  });
});
