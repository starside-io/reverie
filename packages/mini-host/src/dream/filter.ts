/**
 * The cheap filter auto dream runs before any model does. Pure: it is handed
 * the turns a transcript holds and answers whether the session is worth a
 * drafting run. It reads nothing and sends nothing anywhere: the caller reads
 * the transcript off disk, on this machine, and hands the turns over.
 *
 * A session is skipped when incognito was on, when it is short, or when
 * nothing the owner typed carries a sign of something worth keeping: a
 * correction, a standing rule ("always", "never", "don't"), a stated
 * preference, an ask to remember, a decision. Only the owner's turns are
 * searched, since an assistant says "always" and "never" all the time.
 *
 * A session note is the assistant flagging something worth keeping during
 * the session, so a session that holds one passes on that alone.
 */

/** Fewer owner turns than this and the session is too short to dream. Starting value. */
export const DREAM_MIN_OWNER_TURNS = 3;

/** Fewer turns in all (owner and assistant) than this and the session is too short. Starting value. */
export const DREAM_MIN_TURNS = 6;

export interface FilterTurn {
  role: "user" | "assistant";
  text: string;
}

export interface FilterInput {
  turns: readonly FilterTurn[];
  /** Live session notes the session left. */
  notes?: number;
  incognito?: boolean;
}

export type FilterVerdict =
  | { dream: true; reason: "notes" | "signal"; signal: string | null }
  | { dream: false; reason: "incognito" | "short" | "no_signal" };

/**
 * What counts as a keep-worthy signal, in the owner's own words. Each is a
 * label and a pattern; the label is what the verdict names, never the text.
 */
export const KEEP_SIGNALS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "always", pattern: /\balways\b/i },
  { label: "never", pattern: /\bnever\b/i },
  { label: "don't", pattern: /\b(?:don['’]?t|do not|stop)\b/i },
  { label: "prefer", pattern: /\b(?:i|we)\s+(?:prefer|like|want|hate|dislike)\b|\bprefer(?:ence|red)?\b/i },
  { label: "remember", pattern: /\b(?:remember|keep in mind|note that|from now on|going forward|in future|next time)\b/i },
  { label: "correction", pattern: /^\s*(?:no|nope|wrong|not quite|actually)\b|\b(?:that's|that is) (?:wrong|not right|not what)\b|\binstead\b|\bi meant\b/i },
  { label: "decision", pattern: /\b(?:let's go with|we(?:'ll| will) go with|decided|decision|we agreed|settled on|the plan is)\b/i },
];

/** The first signal in the owner's turns, by label, or null. */
export function findSignal(turns: readonly FilterTurn[]): string | null {
  for (const turn of turns) {
    if (turn.role !== "user") continue;
    for (const signal of KEEP_SIGNALS) {
      if (signal.pattern.test(turn.text)) return signal.label;
    }
  }
  return null;
}

export function assessSession(input: FilterInput): FilterVerdict {
  if (input.incognito) return { dream: false, reason: "incognito" };
  if ((input.notes ?? 0) > 0) return { dream: true, reason: "notes", signal: null };
  const owner = input.turns.filter((turn) => turn.role === "user").length;
  if (owner < DREAM_MIN_OWNER_TURNS || input.turns.length < DREAM_MIN_TURNS) return { dream: false, reason: "short" };
  const signal = findSignal(input.turns);
  if (signal === null) return { dream: false, reason: "no_signal" };
  return { dream: true, reason: "signal", signal };
}
