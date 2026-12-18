import test from "node:test";
import assert from "node:assert/strict";
import { HostSessionsAdapter } from "../src/dsh/host-sessions.js";

test("v1.3.0 HostSessionsAdapter.listUserSessions: excludes subagents, titles, sorts newest first", async () => {
  const rows = [
    { header: { id: "s1", origin: "user", createdAt: "2026-01-01T00:00:00.000Z" } },
    { header: { id: "s2", origin: "subagent", createdAt: "2026-01-03T00:00:00.000Z" } },
    { header: { id: "s3", origin: "user", createdAt: "2026-01-02T00:00:00.000Z" } },
  ];
  const adapter = new HostSessionsAdapter({
    getServices: () => ({
      sessionQuery: {
        listSessions: async () => rows,
        readTitleSnapshots: async (ids: string[]) =>
          ids.map((id, i) => ({
            status: "fulfilled",
            sessionId: id,
            value: { title: { title: `T-${id}`, updatedAt: i === 0 ? "2026-01-02T00:00:00.000Z" : "2026-01-04T00:00:00.000Z" } },
          })),
      },
    }),
  });
  const listed = await adapter.listUserSessions();
  assert.deepEqual(listed.sessions.map((s) => s.sessionId), ["s3", "s1"]);
  assert.equal(listed.sessions[0]!.title, "T-s3");
  assert.equal(listed.sessions[0]!.lastActive, "2026-01-04T00:00:00.000Z");
});
