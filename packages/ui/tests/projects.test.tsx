import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AutoDreamCard, DREAM_WARNING } from "@/app/components/dream";
import { Rail } from "@/app/components/nav";
import { resetUpdatesForTest } from "@/app/components/updates";
import { Projects } from "@/app/screens/projects";
import { hrefOf, parseRoute } from "@/lib/router";

/**
 * The Projects screen and the auto dream card on Settings, against a faked
 * host. Nothing here reaches a real host, a model or the claude CLI. Every
 * name, path and repository is invented.
 */

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const GARDEN = {
  slug: "elmwood-garden",
  name: "Elmwood Garden",
  repoUrl: "github.com/jane-doe/elmwood-garden",
  shelf: "WRK/ELM",
  tag: "elmwood",
  description: "The allotment planner.",
  archived: false,
  memoryCount: 12,
  localPaths: ["/Users/jane/code/elmwood-garden"],
};

function fakeHost(options: { projects?: unknown[]; current?: string | null; auto?: boolean; ready?: number } = {}) {
  const calls: Call[] = [];
  let settings = { auto: options.auto ?? false, provider: "claude-cli", ollamaUrl: "http://127.0.0.1:11434", ollamaModel: null as string | null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url === "/host/dream" && method === "GET") return json(settings);
      if (url === "/host/dream/settings") {
        if ((init?.headers as Record<string, string> | undefined)?.["content-type"] !== "application/json") return json({ error: "Expected JSON" }, 415);
        const patch = body as Record<string, unknown>;
        if (typeof patch["ollamaUrl"] === "string" && !patch["ollamaUrl"].includes("127.0.0.1")) {
          return json({ error: "Refused: the endpoint must be on this machine." }, 400);
        }
        settings = { ...settings, ...patch } as typeof settings;
        return json(settings);
      }
      if (url === "/host/updates") return json({ enabled: false, installed: null, latest: null, updateAvailable: false, checkedAt: null, error: null, command: null });
      if (url === "/rpc") {
        const tool = (body as { tool: string }).tool;
        if (tool === "memory.projects") {
          return json({
            ok: true,
            tool,
            result: {
              projects: options.projects ?? [GARDEN],
              current: options.current ? { slug: options.current, via: "path" } : null,
              localPathsAvailable: true,
            },
          });
        }
        if (tool === "memory.draft_context") {
          const ready = Array.from({ length: options.ready ?? 0 }, (_, index) => ({ session: `s-${index}`, notes: 0, transcript: true }));
          return json({ ok: true, tool, result: { job: "extract", ready, transcripts: true, incognito: false, next: "" } });
        }
        if (tool === "memory.review") return json({ ok: true, tool, result: { state: "pending", proposals: [], groups: [] } });
      }
      return json({ error: `No fake for ${url}` }, 404);
    }),
  );
  return calls;
}

beforeEach(() => {
  resetUpdatesForTest();
});

describe("the projects route", () => {
  it("is /projects, and sits in the rail after Library", () => {
    expect(parseRoute("/projects")).toEqual({ name: "projects" });
    expect(hrefOf({ name: "projects" })).toBe("/projects");
    fakeHost();
    render(<Rail current={{ name: "projects" }} />);
    const links = screen.getAllByRole("link").map((link) => link.textContent);
    expect(links.indexOf("Projects")).toBe(links.indexOf("Library") + 1);
    expect(screen.getByRole("link", { name: "Projects" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("the Projects screen", () => {
  it("lists each project with its repository, shelf link, tag, count and folders, and says auto dream is off", async () => {
    const calls = fakeHost({ ready: 2 });
    render(<Projects />);

    await screen.findByText("Elmwood Garden");
    expect(screen.getByText("github.com/jane-doe/elmwood-garden")).toBeTruthy();
    expect(screen.getByRole("link", { name: "WRK/ELM" }).getAttribute("href")).toBe("/library/WRK/ELM");
    expect(screen.getByText("#elmwood")).toBeTruthy();
    expect(screen.getByText("12")).toBeTruthy();
    expect(screen.getByText("/Users/jane/code/elmwood-garden")).toBeTruthy();
    expect(screen.queryByText("This session works in this project.")).toBeNull();
    await screen.findByText(/Auto dream is off/);
    expect(screen.getByRole("link", { name: "Change it in Settings" }).getAttribute("href")).toBe("/settings");
    await screen.findByText("2 finished sessions wait for extraction across the library.");
    // Read only: nothing is written from here.
    expect(calls.filter((call) => call.method === "POST" && call.url !== "/rpc")).toEqual([]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names the project the session works in when the host says so, and says when auto dream is on", async () => {
    fakeHost({ current: "elmwood-garden", auto: true });
    render(<Projects />);
    await screen.findByText("This session works in this project.");
    await screen.findByText(/Auto dream is on/);
  });

  it("points at /reverie:setup when no project is registered", async () => {
    fakeHost({ projects: [] });
    render(<Projects />);
    await screen.findByText("No projects yet");
    expect(screen.getByText(/Run \/reverie:setup in Claude Code/)).toBeTruthy();
  });
});

describe("the auto dream card", () => {
  it("starts off, with the warning right under the switch and the review sentence", async () => {
    fakeHost();
    render(<AutoDreamCard />);
    const box = (await screen.findByLabelText("Draft memories after each session")) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.checked).toBe(false);
    const warning = screen.getByText(DREAM_WARNING);
    expect(warning.className).toContain("text-warning");
    expect(DREAM_WARNING).toBe(
      "Activating might send data to models. The session's transcript is read by the provider you choose below.",
    );
    expect(screen.getByText("Drafts still go to Review, and nothing is kept until you say yes there.")).toBeTruthy();
    const select = screen.getByLabelText("Provider") as HTMLSelectElement;
    expect(select.value).toBe("claude-cli");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["Claude CLI", "Ollama (local endpoint)"]);
    expect(screen.queryByLabelText("Endpoint URL")).toBeNull();
  });

  it("turns auto dream on with a JSON post", async () => {
    const calls = fakeHost();
    render(<AutoDreamCard />);
    const box = (await screen.findByLabelText("Draft memories after each session")) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(calls.find((call) => call.url === "/host/dream/settings")).toMatchObject({ method: "POST", body: { auto: true } });
  });

  it("shows the endpoint and model fields for Ollama, saves them, and shows a refusal", async () => {
    const calls = fakeHost();
    render(<AutoDreamCard />);
    const select = (await screen.findByLabelText("Provider")) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "ollama" } });

    const url = (await screen.findByLabelText("Endpoint URL")) as HTMLInputElement;
    expect(url.value).toBe("http://127.0.0.1:11434");
    fireEvent.change(screen.getByLabelText("Model name"), { target: { value: "llama3.2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    expect(calls.filter((call) => call.url === "/host/dream/settings").at(-1)).toMatchObject({
      body: { ollamaUrl: "http://127.0.0.1:11434", ollamaModel: "llama3.2" },
    });

    fireEvent.change(url, { target: { value: "http://models.example.test:11434" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Refused: the endpoint must be on this machine.");
  });
});
