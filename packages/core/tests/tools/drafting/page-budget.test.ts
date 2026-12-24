import { afterEach, describe, expect, it } from "vitest";

import type { ConnectorsPort } from "../../../src/ports.js";
import { printedSize } from "../../../src/tools/drafting/draft-context.js";
import {
  EXTRACT_FIRST_PAGE_FIXED_CHARS,
  EXTRACT_PAGE_LIMIT_CHARS,
  EXTRACT_PAGE_MAX_CHARS,
  EXTRACT_PAGE_MAX_CHARS_KEY,
  EXTRACT_PAGE_MIN_CHARS,
} from "../../../src/tools/shared/extraction.js";
import { endSession, readyForExtraction } from "../../../src/tools/shared/host-values.js";
import { testHost, type TestHost } from "../../test-host.js";

/**
 * A finished session's pages stay under the page budget, whole, as the MCP
 * server prints them, however long the session and however full the
 * library: Claude Code refuses an MCP tool result past its output cap, and a
 * headless dream then drafts nothing. Every turn, name and shelf is invented.
 */

const NOW = new Date("2026-11-26T10:00:00.000Z");
const SESSION = "session-long-1";

/** One invented turn of a given length, with quotes, backslashes and new lines, which take more room as JSON. */
function turnText(index: number, length: number): string {
  const line = `Turn ${index}: Jane Doe said "the north bed gets the beans" \\ and John Doe agreed.\n`;
  return line.repeat(Math.ceil(length / line.length)).slice(0, length);
}

/** A thousand turns, most of them long, and one far longer than any page. */
function longTranscript(): Array<{ role: string; text: string; timestamp?: string }> {
  return Array.from({ length: 1000 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: index === 500 ? turnText(index, 90_000) : turnText(index, 200 + ((index * 7919) % 6000)),
    ...(index % 10 === 0 ? { timestamp: "2026-11-24T18:00:00.000Z" } : {}),
  }));
}

/** A transcripts double that pages as the real connector does: raw characters, at least one turn a page. */
function transcriptsDouble(turns: Array<{ role: string; text: string; timestamp?: string }>): ConnectorsPort {
  return {
    pull: async (_connector, raw) => {
      const cursor = JSON.parse(raw ?? "{}") as { session: string; offset: number; maxTurns: number; maxChars: number };
      if (cursor.session !== SESSION) throw Object.assign(new Error("no pointer"), { code: "no_pointer" });
      const items = [];
      let chars = 0;
      let index = cursor.offset;
      while (index < turns.length && items.length < cursor.maxTurns) {
        const turn = turns[index]!;
        if (items.length > 0 && chars + turn.text.length > cursor.maxChars) break;
        items.push({ id: `turn:${index}`, payload: turn });
        chars += turn.text.length;
        index += 1;
      }
      return { items, cursor: index < turns.length ? JSON.stringify({ ...cursor, offset: index }) : null };
    },
  };
}

interface Page {
  schema?: Record<string, unknown> | string;
  rules?: string[];
  material: { turns: Array<{ role: string; text: string }> };
  target: Record<string, unknown>;
  continuation: Record<string, unknown> | null;
  counts: Record<string, number>;
  prompt: string;
  session: { notice: string };
}

let host: TestHost;

afterEach(async () => {
  await host?.close();
});

/** Fifty invented shelves in five sections, and a hundred and fifty tags in use. */
async function fillLibrary(descriptionLength: number): Promise<void> {
  for (let s = 0; s < 5; s += 1) {
    const section = await host.db.section.create({
      data: { code: `Q${String.fromCharCode(65 + s)}X`, name: `Invented section ${s}`, order: 100 + s },
    });
    for (let n = 0; n < 10; n += 1) {
      const description = `Shelf ${s}-${n}: notes on the allotment, the greenhouse and the seed orders. `.repeat(10).slice(0, descriptionLength);
      await host.db.shelf.create({
        data: { sectionId: section.id, code: `Z${String.fromCharCode(65 + s)}${String.fromCharCode(65 + n)}`, name: `Invented shelf ${s}-${n}`, description, order: n },
      });
    }
  }
  for (let t = 0; t < 150; t += 1) {
    await host.db.tag.create({ data: { slug: `invented-tag-${t}-allotment`, colour: "#336699" } });
  }
}

async function setup(descriptionLength: number): Promise<Array<{ role: string; text: string; timestamp?: string }>> {
  const turns = longTranscript();
  host = await testHost({ now: NOW, session: { id: "session-now" }, connectors: transcriptsDouble(turns) });
  await fillLibrary(descriptionLength);
  await host.db.sessionNote.create({
    data: {
      sessionId: SESSION,
      body: "Jane Doe keeps the greenhouse keys under the blue pot.",
      createdAt: new Date("2026-11-24T17:00:00.000Z"),
      expiresAt: new Date("2026-11-28T00:00:00.000Z"),
    },
  });
  await endSession(host.ports, SESSION, "/nowhere/reverie-test/session-long-1.jsonl");
  return turns;
}

/** Every page of the session, each proposed as it comes, the last one clearing it. */
async function walk(): Promise<Page[]> {
  const pages: Page[] = [];
  let target: Record<string, unknown> = { job: "extract", session: SESSION };
  for (;;) {
    const page = await host.invoke<Page>("memory.draft_context", target);
    pages.push(page);
    await host.invoke("memory.propose_draft", { target: page.target, draft: { candidates: [] } });
    if (!page.continuation) break;
    target = page.continuation;
    expect(pages.length).toBeLessThan(2000);
  }
  return pages;
}

describe("a long session's pages", () => {
  it("each fit the page budget, whole, with fifty shelves and their descriptions and a hundred and fifty tags", async () => {
    const turns = await setup(200);
    const pages = await walk();
    expect(EXTRACT_PAGE_MAX_CHARS).toBe(24_000);
    expect(pages.length).toBeGreaterThan(10);
    for (const page of pages) {
      expect(printedSize(page)).toBeLessThanOrEqual(EXTRACT_PAGE_MAX_CHARS);
      expect(page.counts["pageMaxCharacters"]).toBe(EXTRACT_PAGE_MAX_CHARS);
    }
    // The first page carries the schema, the rules and every shelf, compacted to fit; its parts around the turns stay within their share.
    const [first, ...later] = pages;
    expect(first!.schema).toBeDefined();
    expect(first!.rules!.length).toBeGreaterThan(10);
    expect(first!.prompt).toContain("Invented shelf 4-9");
    expect(printedSize({ ...first!, material: { ...first!.material, turns: [] } })).toBeLessThanOrEqual(EXTRACT_FIRST_PAGE_FIXED_CHARS);
    // The pages after it carry none of that, so their turns get most of the page.
    for (const page of later) {
      expect(page.schema).toBeUndefined();
      expect(page.rules).toBeUndefined();
      expect(page.prompt).not.toContain("Invented shelf");
      expect(page.prompt).toContain("cursor 0");
    }
    const laterTurns = later.slice(0, -1).map((page) => printedSize(page.material.turns));
    expect(Math.min(...laterTurns)).toBeGreaterThan(EXTRACT_PAGE_MAX_CHARS / 2);

    // The continuation covers every turn once, in order: the note first, then the transcript.
    const handed = pages.flatMap((page) => page.material.turns);
    expect(handed[0]).toMatchObject({ role: "note" });
    const transcript = handed.slice(1);
    expect(transcript).toHaveLength(turns.length);
    transcript.forEach((turn, index) => {
      const original = turns[index]!;
      expect(turn.role).toBe(original.role);
      if (index === 500) {
        // Longer than a page: cut, and it says so.
        expect(turn.text).toMatch(/ \[cut: \d+ more characters of this turn are left out\]$/);
        expect(original.text.startsWith(turn.text.replace(/ \[cut: \d+ more characters of this turn are left out\]$/, ""))).toBe(true);
      } else {
        expect(turn.text).toBe(original.text);
      }
    });
    const cutPage = pages.find((page) => page.material.turns.some((turn) => turn.text.includes("[cut: ")));
    expect(cutPage?.session.notice).toContain("was cut");

    // Proposing the last page took the session off the waiting list.
    expect(await readyForExtraction(host.ports)).toEqual([]);
  }, 60_000);

  it("compact the shelf and tag lists and the schema, never the turns, when the descriptions are long", async () => {
    await setup(500);
    const first = await host.invoke<Page>("memory.draft_context", { job: "extract", session: SESSION });
    expect(printedSize(first)).toBeLessThanOrEqual(EXTRACT_PAGE_MAX_CHARS);
    // The schema as one line of JSON text: the same schema.
    expect(typeof first.schema).toBe("string");
    expect(JSON.parse(first.schema as string)).toMatchObject({ type: "object" });
    // Every shelf is still listed, by path and name.
    expect(first.prompt).toContain("Invented shelf 4-9");
    expect(first.counts["shelves"]).toBeGreaterThanOrEqual(50);
    // A quote from this page is checked against the same page, read again.
    const quote = first.material.turns[1]!.text.slice(0, 60);
    const proposed = await host.invoke<{ queued: unknown[]; rejected: unknown[] }>("memory.propose_draft", {
      target: first.target,
      draft: {
        candidates: [
          {
            kind: "fact",
            title: "North bed",
            body: "The north bed gets the beans.",
            shelf: null,
            occurredOn: "2026-11-24",
            tags: [],
            people: [],
            occasion: null,
            quote,
          },
        ],
      },
    });
    expect(proposed.rejected).toEqual([]);
    expect(proposed.queued).toHaveLength(1);
  }, 60_000);

  it("follow the budget the host value sets, within its range", async () => {
    await setup(200);
    await host.ports.settings.values!.set(EXTRACT_PAGE_MAX_CHARS_KEY, 45_000);
    const page = await host.invoke<Page>("memory.draft_context", { job: "extract", session: SESSION });
    expect(page.counts["pageMaxCharacters"]).toBe(45_000);
    expect(printedSize(page)).toBeLessThanOrEqual(45_000);

    await host.ports.settings.values!.set(EXTRACT_PAGE_MAX_CHARS_KEY, 1000);
    const floor = await host.invoke<Page>("memory.draft_context", { job: "extract", session: SESSION });
    expect(floor.counts["pageMaxCharacters"]).toBe(EXTRACT_PAGE_MIN_CHARS);
    expect(EXTRACT_PAGE_MIN_CHARS).toBe(12_000);
    // At the floor the pages after the first still fit, with room for turns.
    const second = await host.invoke<Page>("memory.draft_context", floor.continuation!);
    expect(printedSize(second)).toBeLessThanOrEqual(EXTRACT_PAGE_MIN_CHARS);
    expect(second.material.turns.length).toBeGreaterThan(0);

    await host.ports.settings.values!.set(EXTRACT_PAGE_MAX_CHARS_KEY, 10_000_000);
    const ceiling = await host.invoke<Page>("memory.draft_context", { job: "extract", session: SESSION });
    expect(ceiling.counts["pageMaxCharacters"]).toBe(EXTRACT_PAGE_LIMIT_CHARS);
  }, 60_000);

  it("fit the floor budget whole, first page included, with the starting library", async () => {
    const turns = longTranscript();
    host = await testHost({ now: NOW, session: { id: "session-now" }, connectors: transcriptsDouble(turns) });
    await endSession(host.ports, SESSION, "/nowhere/reverie-test/session-long-1.jsonl");
    await host.ports.settings.values!.set(EXTRACT_PAGE_MAX_CHARS_KEY, EXTRACT_PAGE_MIN_CHARS);
    const pages = await walk();
    for (const page of pages) expect(printedSize(page)).toBeLessThanOrEqual(EXTRACT_PAGE_MIN_CHARS);
    expect(pages.flatMap((page) => page.material.turns)).toHaveLength(turns.length);
  }, 60_000);
});
