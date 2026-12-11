import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

import { loadConfig } from "#/config";
import { createServer } from "#/server";

const toolNames = async (env: Record<string, string>) => {
  const { server } = createServer({ config: loadConfig({ COGILOG_ROOT: "/nonexistent", ...env }) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return (await client.listTools()).tools.map((t) => t.name).toSorted();
};

const creds = { COGILOG_USER: "mcp", COGILOG_PASSWORD: "pw" };

describe("tool registration", () => {
  it("exposes only cogilog_status when unconfigured", async () => {
    expect(await toolNames({})).toEqual(["cogilog_status"]);
  });

  it("registers the read tools but not cogilog_execute by default", async () => {
    const names = await toolNames(creds);
    expect(names).toContain("cogilog_query");
    expect(names).toContain("cogilog_get_balance");
    expect(names).toContain("cogilog_list_fixed_assets");
    expect(names).not.toContain("cogilog_execute");
  });

  it("registers cogilog_execute once writes are allowed", async () => {
    expect(await toolNames({ ...creds, COGILOG_ALLOW_WRITES: "1" })).toContain("cogilog_execute");
  });
});
