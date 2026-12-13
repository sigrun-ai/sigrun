/**
 * Hand-written types for `index.js` (tsconfig has no `allowJs`, so a test
 * importing the fixture's module state needs them).
 */

/** Every call of THIS provider's `sigrun.redact-text`: `{text, tool}`. */
export declare const redactCalls: { text: string; tool: string }[];

/** Clear the records (tests own their fixtures' state). */
export function resetFixtureSpill(): void;

/** Choose the text the hook hands back to the spill. */
export function setMaskedText(text: string): void;

/**
 * The fixture factory. `host` is declared because sigrun passes the host
 * only to factories whose arity is greater than zero, and typed loosely so
 * this typechecks against core with and without the `spillHints` seam.
 */
declare function createFixtureSpillRedact(host: {
	spillHints?: { set(tool: string, text: string): void };
}): unknown;
export default createFixtureSpillRedact;
