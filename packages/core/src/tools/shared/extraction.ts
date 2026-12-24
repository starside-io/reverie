import type { Material, TurnRole } from "../../domain/drafting/gates.js";
import { liveSessionNotes } from "../../domain/session-notes.js";
import { dayKey } from "../../schemas/common.js";
import { ToolError, type ToolContext } from "../registry.js";
import { readyForExtraction, transcriptPointers, valuesOf } from "./host-values.js";

/**
 * The extraction read path: what a finished session left behind, handed to
 * the extract job. docs/SPEC.md section 13 (capture, then extract: "turns,
 * rules, schema"), section 15 (memory.session_note is "input to
 * extraction"), section 18 (host.session.ended marks the session ready),
 * section 19 (SessionEnd leaves "a pointer to its transcript").
 *
 * A finished session's material is its live session notes and, when the
 * host has the `transcripts` connector, the turns of its transcript, read
 * through the `connectors` port by session id. Core never opens a file: the
 * host's connector reads the one path the SessionEnd hook stored for that
 * session and nothing else. The material is never stored anywhere: not in the
 * audit line, not in an event, not in host.db. Only ids, counts and the fact
 * that a pointer exists travel.
 *
 * A long transcript comes in pages, so one call never floods the drafter's
 * context. The budget is the whole page as the MCP server prints it
 * (indented JSON). Claude Code writes a tool result past a size well under
 * its token cap to a file instead of handing it over, and a headless dream
 * cannot read that file, so a page is small on purpose. The first page of a
 * session (cursor 0) carries the schema, the rules, the shelf list and the
 * tag list; the pages after it carry a line saying they follow the first
 * page's, then the target, the notice and the turns. The turns get the
 * budget less a fixed reserve for the parts around them, one for the first
 * page and a smaller one for the rest, so where a page ends depends only on
 * the session, the cursor and the budget; memory.draft_context fits the
 * parts around them into the reserve.
 *
 * The page is named by the turn it starts at (`cursor`); propose_draft reads
 * the same page again to check every quote against exactly what the drafter
 * was handed.
 */

/**
 * The most characters one extract page takes, whole, as indented JSON.
 * Starting value. The host value `extract.pageMaxChars` changes it, within
 * EXTRACT_PAGE_MIN_CHARS and EXTRACT_PAGE_LIMIT_CHARS.
 */
export const EXTRACT_PAGE_MAX_CHARS = 24_000;
/** The range the host value may set the page budget to. */
export const EXTRACT_PAGE_MIN_CHARS = 12_000;
export const EXTRACT_PAGE_LIMIT_CHARS = 400_000;
/** The host value that changes the page budget. */
export const EXTRACT_PAGE_MAX_CHARS_KEY = "extract.pageMaxChars";
/**
 * What the first page keeps for the parts around its turns (schema, rules,
 * shelves, tags, target, notices), leaving its turns at least
 * EXTRACT_FIRST_PAGE_MIN_ROOM. Starting value.
 */
export const EXTRACT_FIRST_PAGE_FIXED_CHARS = 14_000;
export const EXTRACT_FIRST_PAGE_MIN_ROOM = 2_000;
/**
 * What a later page keeps for the parts around its turns (target, notice,
 * the line pointing back at the first page), at most a quarter of the
 * budget. Starting value.
 */
export const EXTRACT_PAGE_FIXED_CHARS = 3_500;

/** The room a page has for its notes and turns, as indented JSON. */
export function pageRoom(budget: number, cursor: number): number {
  const reserve =
    cursor === 0
      ? Math.min(EXTRACT_FIRST_PAGE_FIXED_CHARS, budget - EXTRACT_FIRST_PAGE_MIN_ROOM)
      : Math.min(EXTRACT_PAGE_FIXED_CHARS, Math.floor(budget / 4));
  return budget - reserve;
}

/** The most transcript turns one page hands over. Starting value. */
export const EXTRACT_PAGE_MAX_TURNS = 400;
/**
 * The most session notes handed over, and the most characters they take
 * together, at most a third of the page's room for turns. They ride on the
 * first page. Starting values.
 */
export const EXTRACT_NOTES_MAX = 100;
export const EXTRACT_NOTES_MAX_CHARS = 40_000;

/** What one turn costs on top of its own JSON, indented inside the page. */
const TURN_INDENT_CHARS = 40;

/** The page budget: the host value when it holds a whole number in range, else the starting value. */
export async function readExtractPageBudget(ports: ToolContext["ports"]): Promise<number> {
  const values = valuesOf(ports);
  const value = values ? await values.get(EXTRACT_PAGE_MAX_CHARS_KEY) : undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) return EXTRACT_PAGE_MAX_CHARS;
  return Math.min(EXTRACT_PAGE_LIMIT_CHARS, Math.max(EXTRACT_PAGE_MIN_CHARS, value));
}

/** The characters one turn takes in the page's material, indented. */
export function turnSize(turn: { role: string; text: string; at?: string }): number {
  return JSON.stringify(turn, null, 2).length + TURN_INDENT_CHARS;
}

/**
 * A turn too long for the room left, cut to fit, with a marker saying how
 * much was left out. Never ends on half a surrogate pair.
 */
export function cutTurn<T extends { role: string; text: string; at?: string }>(turn: T, room: number): T {
  const marker = (rest: number) => ` [cut: ${rest} more characters of this turn are left out]`;
  const fixed = turnSize({ ...turn, text: "" }) + marker(turn.text.length).length;
  const fits = (n: number) => JSON.stringify(turn.text.slice(0, n)).length - 2 <= room - fixed;
  let low = 0;
  let high = turn.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  let keep = low;
  const last = turn.text.charCodeAt(keep - 1);
  if (keep > 0 && last >= 0xd800 && last <= 0xdbff) keep -= 1;
  return { ...turn, text: `${turn.text.slice(0, keep)}${marker(turn.text.length - keep)}` };
}

/** The connector this path reads, as module.json names it. */
export const TRANSCRIPTS_CONNECTOR = "transcripts";

/**
 * What became of the transcript for one page: `read`, or why not. A refusal
 * from the connector is passed on by its code only, never its message.
 */
export type TranscriptStatus = "read" | "no_connector" | "no_pointer" | "unavailable";

export interface ReadySession {
  session: string;
  /** Live session notes held for it. */
  notes: number;
  /** True when its SessionEnd hook left a transcript pointer. */
  transcript: boolean;
}

export interface SessionPage {
  session: string;
  material: Material;
  /** Notes handed over on this page (the first only), and those left out over the cap. */
  notes: number;
  notesLeftOut: number;
  turns: number;
  characters: number;
  transcript: TranscriptStatus;
  /** The connector's refusal code when the transcript was unavailable. */
  transcriptReason: string | null;
  /** The turn this page starts at, and the one the next page starts at, or null at the end. */
  cursor: number;
  next: number | null;
  sessionDate: string;
  /** The page budget it was read under, whole page, in characters. */
  budget: number;
  /** True when a turn on it was too long for the page and was cut, with a marker. */
  cut: boolean;
}

/** Every finished session waiting for extraction, oldest first, with what each holds. */
export async function readySessions(ctx: ToolContext): Promise<ReadySession[]> {
  const [ready, pointers] = await Promise.all([readyForExtraction(ctx.ports), transcriptPointers(ctx.ports)]);
  const out: ReadySession[] = [];
  for (const session of ready) {
    const notes = await ctx.db.sessionNote.count({ where: { sessionId: session, expiresAt: { gt: ctx.now } } });
    out.push({ session, notes, transcript: typeof pointers[session] === "string" });
  }
  return out;
}

/** Refuses a session that is not waiting for extraction: nothing else is read. */
export async function requireReady(ctx: ToolContext, session: string): Promise<void> {
  if ((await readyForExtraction(ctx.ports)).includes(session)) return;
  throw new ToolError(
    "not_found",
    "No finished session by that id is waiting for extraction. memory_draft_context with job extract and no session lists the ones that are.",
    { session },
  );
}

/** The refusal while incognito is on: no capture runs (section 7). */
export function incognitoCapture(): ToolError {
  return new ToolError(
    "refused",
    "Incognito is on, so no capture runs: a finished session's notes and transcript are not read. The owner turns incognito off in settings to extract again.",
    { incognito: true },
  );
}

function refusalCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "failed";
}

interface PulledTurn {
  role: "user" | "assistant";
  text: string;
  at?: string;
}

function turnOf(payload: unknown): PulledTurn | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as { role?: unknown; text?: unknown; timestamp?: unknown };
  if (value.role !== "user" && value.role !== "assistant") return null;
  if (typeof value.text !== "string" || value.text.trim().length === 0) return null;
  return {
    role: value.role,
    text: value.text,
    ...(typeof value.timestamp === "string" && value.timestamp.length <= 40 ? { at: value.timestamp } : {}),
  };
}

/**
 * One page of a finished session's material: on the first page its live
 * notes, then as many transcript turns as fit the page's room. Without a
 * connector, or with no pointer, the notes alone, and `transcript` says why.
 * The first transcript turn of a page is always taken, cut to the room left
 * when it alone is longer, so every page moves the cursor on.
 */
export async function readSessionPage(
  ctx: ToolContext,
  session: string,
  cursor: number,
  sessionDate: string | undefined,
): Promise<SessionPage> {
  const budget = await readExtractPageBudget(ctx.ports);
  const room = pageRoom(budget, cursor);
  const turns: Array<{ role: TurnRole; text: string; at?: string }> = [];
  const days: string[] = [];
  let used = 0;

  let notes = 0;
  let notesLeftOut = 0;
  let noteChars = 0;
  if (cursor === 0) {
    const noteRoom = Math.min(EXTRACT_NOTES_MAX_CHARS, Math.floor(room / 3));
    const live = await liveSessionNotes(ctx.db, session, ctx.now);
    for (const note of live) {
      const turn = { role: "note" as const, text: note.body, at: note.createdAt.toISOString() };
      const size = turnSize(turn);
      if (notes >= EXTRACT_NOTES_MAX || used + size > noteRoom) {
        notesLeftOut += 1;
        continue;
      }
      turns.push(turn);
      days.push(dayKey(note.createdAt));
      notes += 1;
      noteChars += note.body.length;
      used += size;
    }
  }

  let transcript: TranscriptStatus = "no_connector";
  let transcriptReason: string | null = null;
  let next: number | null = null;
  let turnCount = 0;
  let turnChars = 0;
  let cut = false;
  const connectors = ctx.ports.connectors;
  if (connectors) {
    try {
      // The cursor names the session, never a path: the host's connector
      // looks up the one pointer stored for it. It counts raw characters,
      // and a turn takes more here, so the page is trimmed again below.
      const pulled = await connectors.pull(
        TRANSCRIPTS_CONNECTOR,
        JSON.stringify({ session, offset: cursor, maxTurns: EXTRACT_PAGE_MAX_TURNS, maxChars: room - used }),
      );
      const items = pulled.items.slice(0, EXTRACT_PAGE_MAX_TURNS);
      let consumed = 0;
      let stopped = false;
      for (const item of items) {
        let turn = turnOf(item.payload);
        if (!turn) {
          consumed += 1;
          continue;
        }
        let size = turnSize(turn);
        if (used + size > room) {
          if (turnCount > 0) {
            stopped = true;
            break;
          }
          turn = cutTurn(turn, room - used);
          size = turnSize(turn);
          cut = true;
        }
        turns.push(turn);
        turnCount += 1;
        turnChars += turn.text.length;
        used += size;
        consumed += 1;
        if (turn.at && !Number.isNaN(Date.parse(turn.at))) days.push(dayKey(new Date(turn.at)));
      }
      transcript = "read";
      next = stopped ? cursor + consumed : pulled.cursor ? cursor + pulled.items.length : null;
    } catch (error) {
      const code = refusalCode(error);
      transcript = code === "no_pointer" ? "no_pointer" : "unavailable";
      transcriptReason = code;
    }
  }

  return {
    session,
    material: { kind: "turns", turns },
    notes,
    notesLeftOut,
    turns: turnCount,
    characters: noteChars + turnChars,
    transcript,
    transcriptReason,
    cursor,
    next,
    sessionDate: sessionDate ?? ([...days].sort()[0] ?? dayKey(ctx.now)),
    budget,
    cut,
  };
}

/** One line on what a page holds, for the drafter and the owner. */
export function pageNotice(page: SessionPage): string {
  const parts = [`${page.notes} session ${page.notes === 1 ? "note" : "notes"}`];
  if (page.notesLeftOut > 0) parts.push(`${page.notesLeftOut} more left out over the cap`);
  switch (page.transcript) {
    case "read":
      parts.push(`${page.turns} transcript ${page.turns === 1 ? "turn" : "turns"} from turn ${page.cursor}`);
      break;
    case "no_connector":
      parts.push("no transcript: this host has no transcripts connector, so these are the notes alone");
      break;
    case "no_pointer":
      parts.push("no transcript: the session ended without a transcript pointer, so these are the notes alone");
      break;
    case "unavailable":
      parts.push(`no transcript: it could not be read (${page.transcriptReason}), so these are the notes alone`);
      break;
  }
  if (page.cut) parts.push("a turn too long for one page was cut, and says so where it ends");
  if (page.next !== null) parts.push(`more turns follow: pass the continuation target to read them`);
  return `${parts.join("; ")}.`;
}
