import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FrontDesk } from "@/app/screens/desk";
import { SHELVES, fakeHost } from "./fake-host";

/**
 * The Front desk's duplicate sweep, against a faked host. Every memory and
 * name is invented.
 */

const EMPTY = { notice: "", order: "asc", items: [], nextCursor: null, anchor: null };

function member(id: string, call: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    call,
    title,
    excerpt: `${title}, said Jane Doe.`,
    kind: "fact",
    occurredOn: call.split("/")[2],
    createdAt: "2026-12-01T10:00:00.000Z",
    length: 80,
    sources: 1,
    ...extra,
  };
}

const GROUP = {
  key: "m-1,m-2",
  shelf: "LIF/GTH",
  scope: "global",
  scopeRef: null,
  keep: "LIF/GTH/2026-12-03/001",
  similarity: 0.91,
  members: [
    member("m-2", "LIF/GTH/2026-12-03/001", "Cottage oven runs hot", { length: 120 }),
    member("m-1", "LIF/GTH/2026-12-01/001", "The cottage oven runs hot"),
  ],
};

function desk(routes: Record<string, (body: unknown) => { status?: number; body: unknown }>) {
  return fakeHost(
    {
      "memory.shelves": () => SHELVES,
      "memory.browse": () => EMPTY,
      "memory.review": () => ({
        state: "pending",
        proposals: [],
        groups: [],
        frontDesk: { occasionPending: [], occasionsWithNoStory: [], unresolvedNames: [], notice: null },
      }),
      "memory.stale": () => ({ staleAfterDays: 180, cutoff: "2026-06-01T00:00:00.000Z", items: [], total: 0 }),
      "memory.conflicts": () => ({ pairs: [], total: 0 }),
      "memory.projects": () => ({
        projects: [{ slug: "elmwood-garden", name: "Elmwood Garden", repoUrl: null, shelf: "WRK/ELM", tag: "elmwood", description: null, archived: false, memoryCount: 3, localPaths: [] }],
        current: null,
        localPathsAvailable: true,
      }),
    },
    { routes },
  );
}

describe("finding duplicates on the front desk", () => {
  it("lists the groups the host finds, on one shelf when asked, with the most complete to keep", async () => {
    const host = desk({
      "GET /host/duplicates": () => ({ body: { groups: [GROUP], scanned: 40, truncated: false } }),
      "GET /host/duplicates?shelf=LIF/GTH&project=elmwood-garden": () => ({ body: { groups: [], scanned: 3, truncated: false } }),
    });
    render(<FrontDesk />);
    fireEvent.click(await screen.findByRole("button", { name: "Find duplicates" }));
    const group = await screen.findByRole("listitem", { name: "Duplicates on LIF/GTH: Cottage oven runs hot" });
    expect(screen.getByText("1 group among 40 active memories.")).toBeTruthy();
    expect((within(group).getByLabelText("Keep LIF/GTH/2026-12-03/001") as HTMLInputElement).checked).toBe(true);

    fireEvent.change(screen.getByLabelText("Shelf to look on"), { target: { value: "LIF/GTH" } });
    await waitFor(() => expect(screen.getByRole("option", { name: "Elmwood Garden" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Project to look in"), { target: { value: "elmwood-garden" } });
    fireEvent.click(screen.getByRole("button", { name: "Find duplicates" }));
    await screen.findByText("No duplicates among 3 active memories.");
    expect(host.routed.map((entry) => entry.route)).toEqual([
      "GET /host/duplicates",
      "GET /host/duplicates?shelf=LIF/GTH&project=elmwood-garden",
    ]);
  });

  it("merges into the one picked, behind a confirm that says what a merge does", async () => {
    let merged = false;
    const host = desk({
      "GET /host/duplicates": () => ({ body: { groups: merged ? [] : [GROUP], scanned: 40, truncated: false } }),
      "POST /host/duplicates/merge": () => {
        merged = true;
        return { body: { ok: true, kept: "LIF/GTH/2026-12-01/001", results: [{ call: "LIF/GTH/2026-12-03/001", ok: true }] } };
      },
    });
    render(<FrontDesk />);
    fireEvent.click(await screen.findByRole("button", { name: "Find duplicates" }));
    fireEvent.click(await screen.findByLabelText("Keep LIF/GTH/2026-12-01/001"));
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/call numbers become aliases that still open LIF\/GTH\/2026-12-01\/001/)).toBeTruthy();
    expect(host.routed.some((entry) => entry.route.startsWith("POST"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Merge into LIF/GTH/2026-12-01/001" }));

    await screen.findByText("Merged 1 into LIF/GTH/2026-12-01/001.");
    expect(host.routed.find((entry) => entry.route === "POST /host/duplicates/merge")?.body).toEqual({
      keep: "LIF/GTH/2026-12-01/001",
      absorb: ["LIF/GTH/2026-12-03/001"],
    });
    await screen.findByText("No duplicates among 40 active memories.");
  });

  it("marks a group as not duplicates, so the host stops showing it", async () => {
    let dismissed = false;
    const host = desk({
      "GET /host/duplicates": () => ({ body: { groups: dismissed ? [] : [GROUP], scanned: 40, truncated: false } }),
      "POST /host/duplicates/dismiss": () => {
        dismissed = true;
        return { body: { ok: true, pairs: 1 } };
      },
    });
    render(<FrontDesk />);
    fireEvent.click(await screen.findByRole("button", { name: "Find duplicates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Not duplicates" }));
    await screen.findByText(/as not duplicates\. They will not be shown together again\./);
    expect(host.routed.find((entry) => entry.route === "POST /host/duplicates/dismiss")?.body).toEqual({ ids: ["m-2", "m-1"] });
    await screen.findByText("No duplicates among 40 active memories.");
  });
});
