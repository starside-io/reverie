import { afterEach, describe, expect, it } from "vitest";

import type { ConnectorsPort } from "../../../src/ports.js";
import { endSession } from "../../../src/tools/shared/host-values.js";
import { testHost, type TestHost } from "../../test-host.js";

/**
 * A memory drafted from a finished session is dated from that session, not
 * from the day the draft runs: never later than the day its quote was said.
 * A session date given to the drafting tools is never in the future. Every turn and name is invented.
 */

const NOW = new Date("2026-12-24T10:00:00.000Z");
const SESSION = "session-in-march";

const TURNS = [
  { role: "user", text: "We settled on weekly seed orders for the allotment.", timestamp: "2026-03-02T09:00:00.000Z" },
  { role: "assistant", text: "Noted: weekly seed orders." },
  { role: "user", text: "Never water the tomatoes after dusk.", timestamp: "2026-03-05T20:00:00.000Z" },
  { role: "user", text: "Last week Jane Doe moved the compost bins.", timestamp: "2026-03-05T20:05:00.000Z" },
];

const transcripts: ConnectorsPort = {
  pull: async (_connector, raw) => {
    const cursor = JSON.parse(raw ?? "{}") as { session: string; offset: number };
    if (cursor.session !== SESSION) throw Object.assign(new Error("no pointer"), { code: "no_pointer" });
    const slice = TURNS.slice(cursor.offset);
    return { items: slice.map((turn, index) => ({ id: `turn:${cursor.offset + index}`, payload: turn })), cursor: null };
  },
};

function candidate(quote: string, occurredOn: string, overrides: Record<string, unknown> = {}) {
  return {
    kind: "fact",
    title: "Allotment note",
    body: quote,
    shelf: "LIF/HOM",
    occurredOn,
    tags: [],
    people: [],
    occasion: null,
    quote,
    ...overrides,
  };
}

interface SessionContext {
  target: Record<string, unknown>;
  prompt: string;
  rules: string[];
  material: { turns: Array<{ role: string; text: string; at?: string }> };
}

let host: TestHost;

afterEach(async () => {
  await host?.close();
});

async function setup(): Promise<void> {
  host = await testHost({ now: NOW, session: { id: "session-now" }, connectors: transcripts });
  await endSession(host.ports, SESSION, "/nowhere/reverie-test/session-in-march.jsonl");
}

const payloads = () => host.proposals.map((row) => row.payload as { occurredOn: string; draft: { sessionDate: string } });

describe("dates of drafts from a past session", () => {
  it("shows each turn's day, and the session's first day as the session date", async () => {
    await setup();
    const context = await host.invoke<SessionContext>("memory.draft_context", { job: "extract", session: SESSION });
    expect(context.target).toMatchObject({ sessionDate: "2026-03-02" });
    expect(context.prompt).toContain("Session date: 2026-03-02");
    // A session page carries its turns once, as data, each with its time when the transcript gave one.
    expect(context.material.turns[0]).toMatchObject({ role: "user", text: expect.stringContaining("We settled on weekly seed orders") });
    expect(context.material.turns[0]?.at?.slice(0, 10)).toBe("2026-03-02");
    expect(context.material.turns[1]).toMatchObject({ role: "assistant", text: expect.stringContaining("Noted") });
    expect(context.rules.join(" ")).toContain("never a later day");
  });

  it("dates a draft from the day its quote was said, not from today, and keeps an earlier day the drafter resolved", async () => {
    await setup();
    const context = await host.invoke<SessionContext>("memory.draft_context", { job: "extract", session: SESSION });
    const { rejected } = await host.invoke<{ rejected: unknown[] }>("memory.propose_draft", {
      target: context.target,
      draft: {
        candidates: [
          // Dated to the day the draft runs: brought back to the day it was said.
          candidate("Never water the tomatoes after dusk.", "2026-12-24", { kind: "preference" }),
          // Dated after the session: the same.
          candidate("We settled on weekly seed orders for the allotment.", "2026-06-10"),
          // An earlier day the drafter resolved from "last week": kept.
          candidate("Last week Jane Doe moved the compost bins.", "2026-02-26", { body: "Jane Doe moved the compost bins around 2026-02-26." }),
        ],
      },
    });
    expect(rejected).toEqual([]);
    expect(payloads().map((payload) => payload.occurredOn)).toEqual(["2026-03-05", "2026-03-02", "2026-02-26"]);
    expect(host.proposals[0]?.summary).toContain("2026-03-05");
  });

  it("keeps the drafter's date when the material says nothing of when it was said", async () => {
    await setup();
    const text = "Always label the seed trays.";
    await host.invoke("memory.propose_draft", {
      target: { job: "extract", material: { kind: "turns", turns: [{ role: "user", text }] } },
      draft: { candidates: [candidate(text, "2026-11-30", { kind: "preference" })] },
    });
    expect(payloads()[0]?.occurredOn).toBe("2026-11-30");
  });

  it("refuses a session date in the future, or one that is not a day", async () => {
    await setup();
    const text = "Always label the seed trays.";
    const material = { kind: "turns", turns: [{ role: "user", text }] };
    // Today is 2026-12-24 in UTC; the 25th is still today somewhere east, the 26th is nowhere yet.
    for (const sessionDate of ["2026-12-26", "2026-02-30"]) {
      await expect(
        host.invoke("memory.propose_draft", {
          target: { job: "extract", material, sessionDate },
          draft: { candidates: [candidate(text, "2026-12-01")] },
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      await expect(host.invoke("memory.draft_context", { job: "extract", material, sessionDate })).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    expect(host.proposals).toEqual([]);
  });
});
