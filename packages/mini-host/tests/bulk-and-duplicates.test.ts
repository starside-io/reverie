import { describe, expect, it } from "vitest";

import { DISMISSED_KEY, dismissDuplicates, groupDuplicates, readDismissed } from "../src/duplicates.js";
import type { MiniHost } from "../src/host.js";
import { createApp, parseBulkDecisions } from "../src/server.js";
import { remember, throwawayHost } from "./harness.js";

/**
 * Review's bulk decisions and the Front desk's duplicate sweep, against a
 * throwaway host. Every name and memory is invented.
 */

const JSON_POST = { method: "POST", headers: { "content-type": "application/json" } } as const;

/** Real proposals, drafted from invented turns the way an assistant drafts them, oldest first. */
async function proposeAll(host: MiniHost, said: string[]): Promise<string[]> {
  const context = (await host.api.invoke("memory.draft_context", {
    job: "extract",
    material: { kind: "turns", turns: said.map((text) => ({ role: "user", text })) },
    sessionDate: "2026-12-23",
  })) as { target: unknown };
  const proposed = (await host.api.invoke("memory.propose_draft", {
    target: context.target,
    draft: {
      candidates: said.map((text) => ({
        kind: "fact",
        title: text.slice(0, 40),
        body: text,
        shelf: "LIF/GTH",
        occurredOn: "2026-12-23",
        tags: [],
        people: [],
        occasion: null,
        quote: text,
      })),
    },
  })) as { queued: Array<{ id: string }> };
  return proposed.queued.map((entry) => entry.id);
}

describe("bulk decisions in Review", () => {
  it("decide each proposal through memory.decide, go on past a refusal, and answer per id", async () => {
    const host = await throwawayHost();
    try {
      const app = createApp(host);
      const [first, second, third] = await proposeAll(host, [
        "The oven at the Elmwood cottage runs hot.",
        "Sam Rivera takes his coffee black.",
        "The station cafe in Elmwood opens at seven.",
      ]);
      const broken = host.store.propose({ tool: "memory.remember", payload: { invented: true }, summary: "Not a memory" }).id;

      const answer = await app.request("/host/review/bulk", {
        ...JSON_POST,
        body: JSON.stringify({
          decisions: [
            { id: first, decision: "confirm" },
            { id: broken, decision: "confirm" },
            { id: second, decision: "confirm" },
            { id: third, decision: "reject" },
            { id: "nope", decision: "reject" },
          ],
        }),
      });
      expect(answer.status).toBe(200);
      const body = (await answer.json()) as {
        confirmed: number;
        rejected: number;
        refused: number;
        results: Array<{ id: string; ok: boolean; committed?: string | null; error?: { code: string; message: string } }>;
      };
      expect(body).toMatchObject({ ok: true, confirmed: 2, rejected: 1, refused: 2 });
      expect(body.results.map((entry) => [entry.id, entry.ok])).toEqual([
        [first, true],
        [broken, false],
        [second, true],
        [third, true],
        ["nope", false],
      ]);
      expect(body.results[0]!.committed).toMatch(/^LIF\/GTH\//);
      expect(body.results[4]!.error?.code).toBe("not_found");
      expect(await host.silo.memory.count()).toBe(2);
      // The refused one is still waiting.
      expect(host.store.listProposals("pending").map((entry) => entry.id)).toEqual([broken]);
    } finally {
      await host.close();
    }
  });

  it("take JSON only, and refuse a body with no decisions", async () => {
    const host = await throwawayHost();
    try {
      const app = createApp(host);
      expect((await app.request("/host/review/bulk", { method: "POST", body: "{}" })).status).toBe(415);
      expect((await app.request("/host/review/bulk", { ...JSON_POST, body: "{}" })).status).toBe(400);
      expect(parseBulkDecisions([{ id: "a", decision: "maybe" }])).toBe("Every decision is confirm or reject.");
      expect(parseBulkDecisions([{ id: "a", decision: "confirm" }, { id: "a", decision: "reject" }])).toEqual([{ id: "a", decision: "confirm" }]);
      const crossOrigin = await app.request("http://127.0.0.1:59999/host/review/bulk", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://example.test" },
        body: JSON.stringify({ decisions: [{ id: "a", decision: "confirm" }] }),
      });
      expect(crossOrigin.status).toBe(403);
    } finally {
      await host.close();
    }
  });
});

function row(id: string, call: string, title: string, body: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    call,
    title,
    excerpt: body,
    kind: "fact",
    occurredOn: call.split("/")[2]!,
    createdAt: "2026-12-01T10:00:00.000Z",
    length: title.length + body.length,
    sources: 1,
    scope: "global",
    scopeRef: null,
    text: `${title}\n${body}`,
    ...extra,
  };
}

describe("grouping near duplicates", () => {
  const OVEN = "The oven at the Elmwood cottage runs about twenty degrees hot, so bake everything a little cooler.";

  it("groups memories on one shelf and scope that say the same, and keeps the most complete by default", () => {
    const groups = groupDuplicates(
      [
        row("a", "LIF/HOM/2026-12-01/001", "Cottage oven runs hot", OVEN),
        row("b", "LIF/HOM/2026-12-03/001", "Cottage oven runs hot", `${OVEN} Noted by Jane Doe.`),
        row("c", "LIF/HOM/2026-12-04/001", "Train times", "The first train to Port Calder leaves at 6:40."),
        // The same words on another shelf, or in another scope, are not in the group.
        row("d", "LIF/GTH/2026-12-01/001", "Cottage oven runs hot", OVEN),
        row("e", "LIF/HOM/2026-12-05/001", "Cottage oven runs hot", OVEN, { scope: "project", scopeRef: "elmwood-garden" }),
      ],
      new Set(),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ shelf: "LIF/HOM", keep: "LIF/HOM/2026-12-03/001", key: "a,b" });
    expect(groups[0]!.members.map((member) => member.call)).toEqual(["LIF/HOM/2026-12-03/001", "LIF/HOM/2026-12-01/001"]);
    expect(groups[0]!.similarity).toBeGreaterThanOrEqual(0.8);
  });

  it("joins pairs into one group, and leaves out a pair the owner dismissed", () => {
    const rows = [
      row("a", "LIF/HOM/2026-12-01/001", "Cottage oven runs hot", OVEN),
      row("b", "LIF/HOM/2026-12-02/001", "Cottage oven runs hot", OVEN),
      row("c", "LIF/HOM/2026-12-03/001", "The cottage oven runs hot", OVEN),
    ];
    expect(groupDuplicates(rows, new Set()).map((group) => group.key)).toEqual(["a,b,c"]);
    expect(groupDuplicates(rows, new Set(["a|b", "a|c", "b|c"]))).toEqual([]);
  });
});

async function nearCopy(host: MiniHost, input: { title: string; body: string; occurredOn: string }) {
  const made = await remember(host, { title: "Placeholder", body: "Jane Doe keeps the spare key under the blue pot.", shelf: "LIF/GTH", occurredOn: input.occurredOn });
  const updated = (await host.api.invoke("memory.update", { call: made.memory.call, title: input.title, body: input.body })) as {
    memory: { id: string; call: string; title: string };
  };
  return { memory: updated.memory };
}

describe("the duplicate routes", () => {
  it("find a group, merge it through memory.merge into the one kept, and find nothing after", async () => {
    const host = await throwawayHost();
    try {
      const app = createApp(host);
      const body = "The oven at the Elmwood cottage runs about twenty degrees hot, so bake everything a little cooler.";
      const one = await remember(host, { title: "Cottage oven runs hot", body, shelf: "LIF/GTH", occurredOn: "2026-12-01" });
      // The duplicate guard refuses a near copy at remember, so it is written as something else and then changed.
      const two = await nearCopy(host, { title: "Cottage oven runs hot.", body: `${body} Really.`, occurredOn: "2026-12-02" });
      await remember(host, { title: "Sam Rivera takes his coffee black", body: "Sam Rivera takes his coffee black, no sugar.", shelf: "LIF/GTH" });

      const found = (await (await app.request("/host/duplicates")).json()) as { groups: Array<{ keep: string; members: Array<{ call: string }> }>; scanned: number };
      expect(found.scanned).toBe(3);
      expect(found.groups).toHaveLength(1);
      expect(found.groups[0]!.members.map((member) => member.call).sort()).toEqual([one.memory.call, two.memory.call].sort());

      // Another shelf has none.
      expect(((await (await app.request("/host/duplicates?shelf=WRK/NST")).json()) as { groups: unknown[] }).groups).toEqual([]);

      const merged = await app.request("/host/duplicates/merge", {
        ...JSON_POST,
        body: JSON.stringify({ keep: one.memory.call, absorb: [two.memory.call] }),
      });
      expect(await merged.json()).toEqual({ ok: true, kept: one.memory.call, results: [{ call: two.memory.call, ok: true }] });
      // The absorbed number now resolves to the one kept.
      const got = (await host.api.invoke("memory.get", { call: two.memory.call })) as { memory: { call: string; aliases: string[] } };
      expect(got.memory.call).toBe(one.memory.call);
      expect(got.memory.aliases).toContain(two.memory.call);
      expect(((await (await app.request("/host/duplicates")).json()) as { groups: unknown[] }).groups).toEqual([]);

      expect((await app.request("/host/duplicates/merge", { ...JSON_POST, body: JSON.stringify({ keep: one.memory.call, absorb: [] }) })).status).toBe(400);
      expect((await app.request("/host/duplicates/merge", { method: "POST", body: "{}" })).status).toBe(415);
    } finally {
      await host.close();
    }
  });

  it("remember a dismissal in host.db, so the group is not shown again", async () => {
    const host = await throwawayHost();
    try {
      const app = createApp(host);
      const body = "The first train to Port Calder leaves at 6:40 from platform two.";
      const one = await remember(host, { title: "First train to Port Calder", body, shelf: "LIF/GTH" });
      const two = await nearCopy(host, { title: "First train to Port Calder", body: `${body} Usually.`, occurredOn: "2026-11-30" });
      expect(((await (await app.request("/host/duplicates")).json()) as { groups: unknown[] }).groups).toHaveLength(1);

      const dismissed = await app.request("/host/duplicates/dismiss", {
        ...JSON_POST,
        body: JSON.stringify({ ids: [one.memory.id, two.memory.id] }),
      });
      expect(await dismissed.json()).toEqual({ ok: true, pairs: 1 });
      expect(host.store.readValue(DISMISSED_KEY)).toEqual([[one.memory.id, two.memory.id].sort().join("|")]);
      expect(((await (await app.request("/host/duplicates")).json()) as { groups: unknown[] }).groups).toEqual([]);
      expect((await app.request("/host/duplicates/dismiss", { ...JSON_POST, body: JSON.stringify({ ids: [one.memory.id] }) })).status).toBe(400);

      // Dismissing again adds no second copy of the pair.
      dismissDuplicates(host.store, [two.memory.id, one.memory.id]);
      expect(readDismissed(host.store).size).toBe(1);
    } finally {
      await host.close();
    }
  });
});
