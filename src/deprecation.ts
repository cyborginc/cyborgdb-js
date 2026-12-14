/**
 * Deprecated names: the v0.19 renames (index → collection, indexKey →
 * encryptionKey, contents → document) keep every old name working, with a
 * one-time deprecation warning naming its replacement. The old names will be
 * removed in a future release.
 */

import { CyborgDBValidationError } from "./errors";

const warned = new Set<string>();

/**
 * Warn, once per process for each `old`, that `old` is deprecated in favour of
 * `replacement`. On Node this is a `DeprecationWarning` (so `--no-deprecation`
 * and `--throw-deprecation` apply); elsewhere it is a `console.warn`.
 */
export function warnDeprecated(old: string, replacement: string): void {
	if (warned.has(old)) return;
	warned.add(old);
	const message = `${old} is deprecated and will be removed in a future release; use ${replacement} instead`;
	if (
		typeof process !== "undefined" &&
		typeof process.emitWarning === "function"
	) {
		process.emitWarning(message, {
			type: "DeprecationWarning",
			code: "CYBORGDB_DEPRECATED",
		});
	} else {
		console.warn(`DeprecationWarning: ${message}`);
	}
}

/** Forget which warnings were shown, so tests can see each one again. */
export function resetDeprecationWarnings(): void {
	warned.clear();
}

/**
 * The value of an option that has a deprecated name. Passing the old name
 * warns; passing both is a `CyborgDBValidationError`, even with equal values,
 * as the service does for its own renamed fields. `undefined` counts as not
 * passed.
 */
export function renamed<T>(
	name: string,
	value: T | undefined,
	oldName: string,
	oldValue: T | undefined,
): T | undefined {
	if (oldValue === undefined) return value;
	if (value !== undefined) {
		throw new CyborgDBValidationError(
			`${oldName} is the deprecated name for ${name}; pass only ${name}`,
		);
	}
	warnDeprecated(oldName, name);
	return oldValue;
}
