import { z } from "zod";

import { QUOTE_MAX_LENGTH } from "../storage/enum-checks.js";
import { dateTimeSchema, idSchema } from "./common.js";
import { SourceKind, TrustTier } from "./enums.js";

export { QUOTE_MAX_LENGTH };

/**
 * A short quote from the material. Never the transcript: at most 500
 * characters, the same cap the CHECK in the migration holds.
 */
export const quoteSchema = z
  .string()
  .trim()
  .min(1, "A quote is required")
  .max(QUOTE_MAX_LENGTH, `A quote holds at most ${QUOTE_MAX_LENGTH} characters`);

/**
 * The quote a citation holds when the memory has no words of the owner to
 * cite: a memory.remember with no `said`, whose body the assistant wrote.
 * The column is NOT NULL, so "no quote" is stored as the empty string and
 * every view reads it back as null. Never a cut of the body: a summary is
 * not the owner's words.
 */
export const NO_QUOTE = "";

/**
 * A citation's quote as stored: a quote, or NO_QUOTE. Tool inputs that take
 * a quote keep `quoteSchema`, which requires one.
 */
export const citationQuoteSchema = z
  .string()
  .trim()
  .max(QUOTE_MAX_LENGTH, `A quote holds at most ${QUOTE_MAX_LENGTH} characters`);

/** A stored quote as a view shows it: null when there is none. */
export function quoteOrNull(quote: string): string | null {
  return quote.trim().length > 0 ? quote : null;
}

/** A new Source row: where something was read or said. */
export const sourceCreateSchema = z.object({
  kind: SourceKind,
  uri: z.string().trim().min(1).max(2000).optional(),
  /** "session of 2026-12-27". Never the transcript itself. */
  label: z.string().trim().min(1, "A label is required").max(200),
  occurredAt: dateTimeSchema.optional(),
  trust: TrustTier,
});

/**
 * One citation on a memory: a quote (or NO_QUOTE), and either a new source or
 * an existing one by id.
 */
export const memorySourceInputSchema = z.union([
  z.object({ sourceId: idSchema, quote: citationQuoteSchema }),
  z.object({ source: sourceCreateSchema, quote: citationQuoteSchema }),
]);

/** A citation that must quote something: memory.add_source adds words, never none. */
export const quotedSourceInputSchema = z.union([
  z.object({ sourceId: idSchema, quote: quoteSchema }),
  z.object({ source: sourceCreateSchema, quote: quoteSchema }),
]);

export type SourceCreateInput = z.input<typeof sourceCreateSchema>;
export type MemorySourceInput = z.input<typeof memorySourceInputSchema>;
export type ParsedMemorySource = z.output<typeof memorySourceInputSchema>;
