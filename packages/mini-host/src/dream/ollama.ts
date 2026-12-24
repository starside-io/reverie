import { domain, type SessionInfo } from "@reverie/core";

import type { MiniHost } from "../host.js";
import { loopbackUrl } from "../models/endpoint.js";
import { qualityBarText } from "./prompt.js";

/**
 * The Ollama provider: the host drafts on its own, through an Ollama server
 * on this machine. It asks memory.draft_context for one finished session's
 * pages, the same material, rules and schema an assistant gets, sends each to
 * Ollama's /api/chat (not streamed, with the schema as the format, and a
 * timeout), parses the answer, and hands it to memory.propose_draft with the
 * target as returned: the same path, the same gates, the same review queue.
 * Nothing is kept until the owner confirms it.
 *
 * Loopback only, like the embedders: the URL must be 127.0.0.1, localhost or
 * ::1, a redirect is refused, and nothing here sends a key.
 *
 * An answer that is empty or not the JSON the schema asks for queues nothing
 * for its page, and the session stays waiting for extraction, for the owner
 * to dream by hand. A valid answer with no candidates is a valid result: the
 * page is proposed empty and the session stops waiting.
 */

/** How long one page may take. A local model on a laptop is slow. Starting value. */
export const OLLAMA_DREAM_TIMEOUT_MS = 180_000;

/** The most pages one session is drafted over. Starting value. */
export const OLLAMA_DREAM_MAX_PAGES = 20;

export interface OllamaChatOptions {
  url: string;
  model: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class OllamaDreamError extends Error {
  readonly code: "unreachable" | "timeout" | "http_error" | "bad_response";
  constructor(code: OllamaDreamError["code"], message: string) {
    super(message);
    this.name = "OllamaDreamError";
    this.code = code;
  }
}

/** One non-streamed chat turn. The text of the answer, which may be empty. */
export async function ollamaChat(
  options: OllamaChatOptions,
  system: string,
  user: string,
  format: Record<string, unknown>,
): Promise<string> {
  const base = loopbackUrl(options.url);
  const target = new URL(base.toString());
  target.pathname = `${target.pathname.replace(/\/+$/, "")}/api/chat`;
  target.search = "";
  target.hash = "";
  const timeoutMs = options.timeoutMs ?? OLLAMA_DREAM_TIMEOUT_MS;
  const where = `${target.protocol}//${target.host}${target.pathname}`;

  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        stream: false,
        format,
        options: { temperature: 0 },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: string })?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new OllamaDreamError("timeout", `Ollama at ${where} gave no answer within ${timeoutMs}ms.`);
    }
    throw new OllamaDreamError("unreachable", `Nothing answered at ${where}. Is Ollama running?`);
  }
  if (!response.ok) {
    // The status only: an error body may echo the transcript it was sent.
    throw new OllamaDreamError("http_error", `Ollama at ${where} answered ${response.status}. Is the model "${options.model}" pulled?`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OllamaDreamError("bad_response", `Ollama at ${where} did not answer with JSON.`);
  }
  const content = (body as { message?: { content?: unknown } } | null)?.message?.content;
  return typeof content === "string" ? content : "";
}

/**
 * The model's answer as a draft, or why not. A fenced code block around the
 * JSON is tolerated; anything else that is not an object with a candidates
 * list is not a draft.
 */
export function parseDraftAnswer(text: string): { draft: Record<string, unknown> } | { problem: "empty" | "invalid" } {
  let trimmed = text.trim();
  if (trimmed.length === 0) return { problem: "empty" };
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced) trimmed = fenced[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { problem: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { problem: "invalid" };
  if (!Array.isArray((parsed as { candidates?: unknown }).candidates)) return { problem: "invalid" };
  return { draft: parsed as Record<string, unknown> };
}

interface PageContext {
  system?: string;
  prompt: string;
  rules?: string[];
  /** An object, or one line of JSON text when the page needed the room. Only on a session's first page. */
  schema?: Record<string, unknown> | string;
  material?: { turns?: Array<{ role: "user" | "assistant" | "note"; text: string; at?: string }> };
  target: unknown;
  continuation: unknown;
}

/** What a session's first page says around its turns, kept for the pages after it, which leave it out. */
export interface PageFrame {
  system: string;
  prompt: string;
  rules: string[];
  schema: Record<string, unknown>;
}

/** The frame of a first page: its system line, prompt, rules and schema. Null for a page without them. */
export function pageFrame(context: PageContext): PageFrame | null {
  if (typeof context.system !== "string" || context.schema === undefined) return null;
  const schema = typeof context.schema === "string" ? (JSON.parse(context.schema) as Record<string, unknown>) : context.schema;
  return { system: context.system, prompt: context.prompt, rules: context.rules ?? [], schema };
}

/**
 * The page as one text for the model. A finished session's page carries its
 * rules and turns beside the prompt, once each, and a later page leaves the
 * first page's prompt and rules out, so it fits an assistant's tool output
 * cap; here they are put back into the text, from `frame`, as the prompt of
 * any other extract carries them.
 */
export function pageText(context: PageContext, frame: PageFrame): string {
  const turns = context.material?.turns;
  if (!Array.isArray(turns) || context.prompt.includes("\nMaterial:\n")) return context.prompt;
  return [
    frame.prompt,
    "",
    "Rules:",
    ...frame.rules.map((line) => `- ${line}`),
    "",
    "Material:",
    domain.drafting.renderMaterial({ kind: "turns", turns }),
  ].join("\n");
}

interface ProposeAnswer {
  queued: unknown[];
}

export type OllamaDreamOutcome = "drafted" | "nothing" | "empty" | "invalid" | "failed";

export interface OllamaDreamResult {
  outcome: OllamaDreamOutcome;
  /** Proposals queued for review. */
  queued: number;
  pages: number;
  /** A reason in words, when it failed. Never transcript text. */
  reason: string | null;
}

export interface OllamaDreamOptions {
  url: string;
  model: string;
  /** The finished session to draft from. */
  sessionId: string;
  /** Where that session worked, so a project scoped draft lands in its project. */
  session: SessionInfo;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export async function dreamWithOllama(host: MiniHost, options: OllamaDreamOptions): Promise<OllamaDreamResult> {
  const chat: OllamaChatOptions = {
    url: options.url,
    model: options.model,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  const invoke = { session: options.session };
  let target: unknown = { job: "extract", session: options.sessionId };
  let queued = 0;
  let pages = 0;
  let frame: PageFrame | null = null;

  try {
    while (pages < OLLAMA_DREAM_MAX_PAGES) {
      const context = (await host.api.invoke("memory.draft_context", target, invoke)) as PageContext;
      pages += 1;
      frame = pageFrame(context) ?? frame;
      if (!frame) throw new Error("The first page of the session did not carry its schema and rules.");
      const answer = await ollamaChat(
        chat,
        `${frame.system}\n\n${qualityBarText()}`,
        `${pageText(context, frame)}\n\nAnswer with one JSON object and nothing else. It must fit this schema:\n${JSON.stringify(frame.schema)}`,
        frame.schema,
      );
      const parsed = parseDraftAnswer(answer);
      if ("problem" in parsed) return { outcome: parsed.problem, queued, pages, reason: null };

      let proposed: ProposeAnswer;
      try {
        proposed = (await host.api.invoke("memory.propose_draft", { target: context.target, draft: parsed.draft }, invoke)) as ProposeAnswer;
      } catch (error) {
        // The shape the schema asks for, refused by the gates as a whole.
        if ((error as { code?: unknown })?.code === "invalid_input") return { outcome: "invalid", queued, pages, reason: null };
        throw error;
      }
      queued += proposed.queued.length;
      if (!context.continuation) break;
      target = context.continuation;
    }
  } catch (error) {
    return { outcome: "failed", queued, pages, reason: error instanceof Error ? error.message : String(error) };
  }
  return { outcome: queued > 0 ? "drafted" : "nothing", queued, pages, reason: null };
}
