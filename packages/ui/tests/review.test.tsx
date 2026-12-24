import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Review } from "@/app/screens/review";
import { fakeHost } from "./fake-host";

const SAID = "We met Sam Rivera for coffee at the station cafe in Elmwood.";

function proposal(id: string, group: { id: string; title: string } | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    tool: "memory.remember",
    payload: {
      kind: "episode",
      title: "Coffee with Sam",
      body: "Met Sam Rivera for coffee at the station cafe in Elmwood.",
      shelf: "LIF/GTH",
      occurredOn: "2026-12-27",
      tags: ["coffee"],
      attendees: ["Sam Rivera"],
      draft: { job: "extract", quote: SAID, source: { kind: "conversation", label: "session of 2026-12-27" }, newTags: ["coffee"] },
    },
    summary: "New episode on LIF/GTH, 2026-12-27: Coffee with Sam",
    memoryId: null,
    call: null,
    group,
    state: "pending",
    createdAt: "2026-12-27T10:00:00.000Z",
    decidedAt: null,
    ...extra,
  };
}

const EMPTY_DESK = { occasionPending: [], occasionsWithNoStory: [], unresolvedNames: [], notice: null };

function review(proposals: unknown[], groups: unknown[] = []) {
  return { state: "pending", proposals, groups, frontDesk: EMPTY_DESK };
}

describe("the review screen", () => {
  it("groups proposals by session or event, each with its verb, proposed shelf and quote", async () => {
    const session = { id: "session:a:2026-12-27", title: "Session of 2026-12-27" };
    const event = { id: "event:e1", title: "Christmas at Elmwood" };
    fakeHost({
      "memory.review": () =>
        review(
          [
            proposal("p1", session),
            proposal("p2", event, {
              tool: "memory.update",
              payload: { call: "LIF/HOM/2026-11-02/001", body: "Prefers oat milk.", draft: { job: "reconcile", quote: "Oat milk, always." } },
              summary: "Refine LIF/HOM/2026-11-02/001",
            }),
          ],
          [
            { id: session.id, title: session.title, detail: null, steps: [] },
            { id: event.id, title: event.title, detail: null, steps: [] },
          ],
        ),
    });
    render(<Review />);

    const first = await screen.findByRole("region", { name: "Session of 2026-12-27" });
    expect(within(first).getByText("Add")).toBeTruthy();
    expect(within(first).getByText("on LIF/GTH")).toBeTruthy();
    expect(within(first).getByText(SAID)).toBeTruthy();
    expect(within(first).getByText(/#coffee \(new tag\)/)).toBeTruthy();

    const second = screen.getByRole("region", { name: "Christmas at Elmwood" });
    expect(within(second).getByText("Refine")).toBeTruthy();
    expect(within(second).getByText("on LIF/HOM")).toBeTruthy();
    expect(within(second).getByText("Oat milk, always.")).toBeTruthy();
  });

  it("confirms through the mini-host's decision route and shows where it was shelved", async () => {
    let decided = false;
    const host = fakeHost(
      { "memory.review": () => review(decided ? [] : [proposal("p1", null)]) },
      {
        decide: () => {
          decided = true;
          return { status: 200, body: { ok: true, state: "confirmed", committed: { call: "LIF/GTH/2026-12-27/001" } } };
        },
      },
    );
    render(<Review />);

    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(host.decisions).toEqual([{ id: "p1", decision: "confirm" }]));
    const done = await screen.findByRole("region", { name: "Decided just now" });
    expect(within(done).getByText(/Confirmed: Coffee with Sam/)).toBeTruthy();
    expect(within(done).getByText("LIF/GTH/2026-12-27/001")).toBeTruthy();
    expect(await screen.findByText("Nothing is waiting")).toBeTruthy();
  });

  it("rejects through the same route and writes nothing", async () => {
    const host = fakeHost({ "memory.review": () => review([proposal("p1", null)]) });
    render(<Review />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    await waitFor(() => expect(host.decisions).toEqual([{ id: "p1", decision: "reject" }]));
    expect(host.callsTo("memory.remember")).toEqual([]);
  });

  it("keeps a refused proposal waiting and says why", async () => {
    fakeHost(
      { "memory.review": () => review([proposal("p1", null)]) },
      {
        decide: () => ({
          status: 409,
          body: { ok: false, error: { code: "refused", message: "The proposed memory.remember was refused, so nothing was written and the proposal stays pending: duplicate." } },
        }),
      },
    );
    render(<Review />);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/stays pending/);
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
  });

  it("decides the parts riding inside a proposal one by one, through memory.decide", async () => {
    const group = { id: "event:e2", title: "Dinner at Port Calder" };
    const host = fakeHost({
      "memory.review": () =>
        review(
          [proposal("p1", group)],
          [
            {
              id: group.id,
              title: group.title,
              detail: null,
              steps: [
                { step: 1, part: "occasion", proposalId: "p1", tool: "people.log_interaction", summary: "Occasion: Dinner, dinner, 2026-12-27, with Sam Rivera" },
                { step: 2, part: "memory", proposalId: "p1", tool: "memory.remember", summary: "New episode" },
                { step: 3, part: "note", proposalId: "p1", noteIndex: 0, tool: "people.add_note", summary: "Note on Sam Rivera: moved to Port Calder" },
              ],
            },
          ],
        ),
      "memory.decide": () => ({ state: "confirmed", committed: { call: "LIF/GTH/2026-12-27/001" } }),
    });
    render(<Review />);

    const note = await screen.findByLabelText(/Note on Sam Rivera/);
    fireEvent.click(note);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(host.callsTo("memory.decide")).toEqual([
        { proposalId: "p1", decision: "confirm", pending: { occasion: "confirm", notes: ["reject"] }, confirmedByUser: true },
      ]),
    );
  });
});

describe("bulk actions in review", () => {
  const session = { id: "session:a:2026-12-27", title: "Session of 2026-12-27" };

  function distinct(id: string, title: string, body: string, extra: Record<string, unknown> = {}) {
    const base = proposal(id, session);
    return { ...base, payload: { ...base.payload, title, body, ...extra }, summary: title };
  }

  it("accepts and rejects what is selected in one request, and says what happened in one line", async () => {
    const host = fakeHost(
      {
        "memory.review": () =>
          review(
            [
              distinct("p1", "Coffee with Sam", "Met Sam Rivera for coffee at the station cafe."),
              distinct("p2", "Oven runs hot", "The cottage oven runs twenty degrees hot."),
              distinct("p3", "First train", "The first train to Port Calder leaves at 6:40."),
            ],
            [{ id: session.id, title: session.title, detail: null, steps: [] }],
          ),
      },
      {
        decide: (id) =>
          id === "p2"
            ? { status: 409, body: { ok: false, error: { code: "refused", message: "Already remembered as LIF/HOM/2026-11-02/001." } } }
            : { status: 200, body: { ok: true, committed: null } },
      },
    );
    render(<Review />);
    fireEvent.click(await screen.findByLabelText("Select all"));
    expect(screen.getByText("3 selected.")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Select First train"));
    fireEvent.click(screen.getByRole("button", { name: "Accept selected" }));

    await waitFor(() =>
      expect(host.decisions).toEqual([
        { id: "p1", decision: "confirm" },
        { id: "p2", decision: "confirm" },
      ]),
    );
    expect((await screen.findByRole("status")).textContent).toBe("Accepted 1, 1 refused: Already remembered as LIF/HOM/2026-11-02/001.");
  });

  it("selects a whole session heading, and rejects it", async () => {
    const host = fakeHost({
      "memory.review": () =>
        review(
          [distinct("p1", "Coffee with Sam", "Met Sam Rivera for coffee."), distinct("p2", "Oven runs hot", "The oven runs hot.")],
          [{ id: session.id, title: session.title, detail: null, steps: [] }],
        ),
    });
    render(<Review />);
    fireEvent.click(await screen.findByLabelText(`Select all in ${session.title}`));
    fireEvent.click(screen.getByRole("button", { name: "Reject selected" }));
    await waitFor(() =>
      expect(host.decisions).toEqual([
        { id: "p1", decision: "reject" },
        { id: "p2", decision: "reject" },
      ]),
    );
    expect((await screen.findByRole("status")).textContent).toBe("Rejected 2.");
  });

  it("puts proposals under their project, with Accept all for that project", async () => {
    const host = fakeHost({
      "memory.review": () =>
        review([
          distinct("p1", "Use pnpm here", "The planner repo uses pnpm.", { scope: "project", scopeRef: "elmwood-garden" }),
          distinct("p2", "Lint first", "Run the linter before a commit.", { scope: "project", scopeRef: "elmwood-garden" }),
          distinct("p3", "Coffee with Sam", "Met Sam Rivera for coffee."),
        ]),
      "memory.projects": () => ({
        projects: [{ slug: "elmwood-garden", name: "Elmwood Garden", repoUrl: null, shelf: "WRK/ELM", tag: "elmwood", description: null, archived: false, memoryCount: 0, localPaths: [] }],
        current: null,
        localPathsAvailable: true,
      }),
    });
    render(<Review />);
    const garden = await screen.findByRole("region", { name: "Project Elmwood Garden" });
    expect(within(garden).getAllByText("Use pnpm here").length).toBeGreaterThan(0);
    expect(within(screen.getByRole("region", { name: "Project Not tied to a project" })).getAllByText("Coffee with Sam").length).toBeGreaterThan(0);
    fireEvent.click(within(garden).getByRole("button", { name: "Accept all for Elmwood Garden" }));
    await waitFor(() =>
      expect(host.decisions).toEqual([
        { id: "p1", decision: "confirm" },
        { id: "p2", decision: "confirm" },
      ]),
    );
  });
});

describe("near identical drafts", () => {
  const session = { id: "session:a:2026-12-27", title: "Session of 2026-12-27" };
  const other = { id: "session:b:2026-12-28", title: "Session of 2026-12-28" };

  it("are collapsed into the most complete one, and accepting it rejects the rest", async () => {
    const short = proposal("p1", session, { createdAt: "2026-12-27T10:00:00.000Z" });
    const long = proposal("p2", other, {
      createdAt: "2026-12-28T10:00:00.000Z",
      payload: { ...proposal("p2", other).payload, body: "Met Sam Rivera for coffee at the station cafe in Elmwood, on Sunday." },
    });
    const host = fakeHost({
      "memory.review": () =>
        review([short, long, proposal("p3", session, { payload: { ...short.payload, title: "Train to Port Calder", body: "Took the first train to Port Calder." }, summary: "Train" })], [
          { id: session.id, title: session.title, detail: null, steps: [] },
          { id: other.id, title: other.title, detail: null, steps: [] },
        ]),
    });
    render(<Review />);
    const shown = await screen.findByRole("button", { name: "+1 similar" });
    // The most complete is the one shown, under its own session.
    const second = screen.getByRole("region", { name: other.title });
    expect(within(second).getByText(/on Sunday/)).toBeTruthy();
    expect(screen.getAllByLabelText("Select Coffee with Sam")).toHaveLength(1);

    fireEvent.click(screen.getByLabelText("Select Coffee with Sam"));
    fireEvent.click(screen.getByRole("button", { name: "Accept selected" }));
    await waitFor(() =>
      expect(host.decisions).toEqual([
        { id: "p2", decision: "confirm" },
        { id: "p1", decision: "reject" },
      ]),
    );
    expect(shown).toBeTruthy();
  });

  it("show every one once expanded, each decided on its own", async () => {
    fakeHost({
      "memory.review": () =>
        review([proposal("p1", session), proposal("p2", session)], [{ id: session.id, title: session.title, detail: null, steps: [] }]),
    });
    render(<Review />);
    fireEvent.click(await screen.findByRole("button", { name: "+1 similar" }));
    expect(screen.getAllByLabelText("Select Coffee with Sam")).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Confirm" })).toHaveLength(2);
  });

  it("are told apart from drafts that only look alike", async () => {
    const { collapseSimilar, tokenJaccard } = await import("@/app/screens/review");
    expect(tokenJaccard("The cottage oven runs hot", "the Cottage oven, runs hot!")).toBe(1);
    expect(tokenJaccard("The cottage oven runs hot", "The first train leaves at 6:40")).toBeLessThan(0.8);
    const a = proposal("p1", null);
    const b = proposal("p2", null, { payload: { ...a.payload, shelf: "LIF/TRV" } });
    // Another shelf is not the same draft.
    expect(collapseSimilar([a, b] as never).map((cluster) => cluster.others.length)).toEqual([0, 0]);
  });
});
