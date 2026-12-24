import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { ORDER_KEY, Timeline, onOneAxis, shiftMonth } from "@/app/screens/timeline";
import { entry, fakeHost } from "./fake-host";

beforeEach(() => {
  window.localStorage.removeItem(ORDER_KEY);
});

describe("the timeline", () => {
  it("moves a month at a time across a year end", () => {
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2027-01", -1)).toBe("2026-12");
  });

  it("puts every shelf on one axis, newest day first", async () => {
    // browse walks by call number, so WRK sorts after LIF whatever the day.
    const pages = [
      {
        items: [entry("LIF/GTH/2026-12-24/001", "Christmas"), entry("LIF/TRV/2026-12-02/001", "Train to Port Calder")],
        nextCursor: "LIF/TRV/2026-12-02/001",
      },
      { items: [entry("WRK/NST/2026-12-10/001", "Pricing call")], nextCursor: null },
    ];
    const host = fakeHost({
      "memory.tags": () => ({ tags: [] }),
      "memory.browse": () => ({ notice: "", order: "asc", anchor: null, ...pages.shift() }),
    });
    window.history.replaceState({}, "", "/timeline");
    render(<Timeline />);

    await waitFor(() => expect(screen.getAllByRole("link").length).toBe(3));
    const order = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(order).toEqual([
      "/memory/LIF/GTH/2026-12-24/001",
      "/memory/WRK/NST/2026-12-10/001",
      "/memory/LIF/TRV/2026-12-02/001",
    ]);
    expect(host.callsTo("memory.browse")[1]).toMatchObject({ cursor: "LIF/TRV/2026-12-02/001" });
    expect(within(screen.getByRole("region", { name: "2 December 2026" })).getByText("Train to Port Calder")).toBeTruthy();
  });

  it("sorts newest day first, then the latest call number within a day", () => {
    const sorted = onOneAxis([
      { occurredOn: "2026-12-24", call: "LIF/HOM/2026-12-24/001" },
      { occurredOn: "2026-12-24", call: "LIF/GTH/2026-12-24/002" },
      { occurredOn: "2026-12-01", call: "WRK/NST/2026-12-01/001" },
    ]);
    expect(sorted.map((item) => item.call)).toEqual([
      "LIF/HOM/2026-12-24/001",
      "LIF/GTH/2026-12-24/002",
      "WRK/NST/2026-12-01/001",
    ]);
  });
});

describe("the timeline's order", () => {
  const items = [entry("LIF/GTH/2026-12-24/001", "Christmas"), entry("LIF/TRV/2026-12-02/001", "Train to Port Calder"), entry("WRK/NST/2026-12-10/001", "Pricing call")];

  function serve() {
    fakeHost({
      "memory.tags": () => ({ tags: [] }),
      "memory.browse": () => ({ notice: "", order: "asc", anchor: null, items, nextCursor: null }),
    });
  }

  const hrefs = () => screen.getAllByRole("link").map((link) => link.getAttribute("href"));

  it("is newest first by default, turns to oldest first next to the month, and is remembered", async () => {
    serve();
    const { unmount } = render(<Timeline />);
    await waitFor(() => expect(screen.getAllByRole("link").length).toBe(3));
    expect((screen.getByLabelText("Order") as HTMLSelectElement).value).toBe("newest");
    expect(hrefs()[0]).toBe("/memory/LIF/GTH/2026-12-24/001");

    fireEvent.change(screen.getByLabelText("Order"), { target: { value: "oldest" } });
    expect(hrefs()).toEqual(["/memory/LIF/TRV/2026-12-02/001", "/memory/WRK/NST/2026-12-10/001", "/memory/LIF/GTH/2026-12-24/001"]);
    expect(window.localStorage.getItem(ORDER_KEY)).toBe("oldest");
    unmount();

    serve();
    render(<Timeline />);
    await waitFor(() => expect(screen.getAllByRole("link").length).toBe(3));
    expect((screen.getByLabelText("Order") as HTMLSelectElement).value).toBe("oldest");
    expect(hrefs()[0]).toBe("/memory/LIF/TRV/2026-12-02/001");
  });

  it("sorts oldest first the other way round, call numbers within a day too", () => {
    const sorted = onOneAxis(
      [
        { occurredOn: "2026-12-24", call: "LIF/HOM/2026-12-24/001" },
        { occurredOn: "2026-12-01", call: "WRK/NST/2026-12-01/001" },
        { occurredOn: "2026-12-24", call: "LIF/GTH/2026-12-24/002" },
      ],
      "oldest",
    );
    expect(sorted.map((item) => item.call)).toEqual(["WRK/NST/2026-12-01/001", "LIF/GTH/2026-12-24/002", "LIF/HOM/2026-12-24/001"]);
  });
});
