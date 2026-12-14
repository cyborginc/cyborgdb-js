/**
 * Regression tests for Collection.get() document decoding.
 *
 * Bug: get() used to unconditionally run `Buffer.from(contents, "base64")` on
 * the value the service returns. In text-in mode upsert() sends string contents
 * verbatim (so the service can embed them), and the service stores/returns that
 * raw UTF-8 string — base64-decoding it produced garbage ("corrupted/unreadable"
 * text in downstream RAG). These tests pin the round-trip both ways and run
 * fully offline by mocking the API layer the index talks to.
 */
import { describe, expect, it } from "@jest/globals";
import { Collection } from "../encryptedIndex";
import type { ServiceApis } from "../serviceApis";

// Build a Collection whose API layer echoes a fixed `document` wire value
// back from getVectors — i.e. exactly what the service stores.
function indexReturningDocument(wireDocument: string): Collection {
	const fakeApi = {
		vectors: {
			getVectors: async () => ({
				results: [{ id: "doc-1", document: wireDocument }],
			}),
		},
	} as unknown as ServiceApis;
	return new Collection("idx", new Uint8Array(32), fakeApi);
}

describe("Collection.get() document round-trip", () => {
	it("returns a text document verbatim (no base64 mangling)", async () => {
		// What the service stores for a text-in upsert: the raw markdown chunk.
		const text =
			'---\ntitle: "Upsert"\nmode: "wide"\n---\n\nAdds or updates vector ' +
			"embeddings in the index. If an item already exists at `id`, it is " +
			"overwritten.";
		const index = indexReturningDocument(text);

		const [item] = await index.get({ ids: ["doc-1"], include: ["document"] });

		expect(item.document).toBe(text);
		// Guard against the specific regression: base64-decoding the text would
		// have produced different, shorter, garbled bytes.
		expect(item.document).not.toBe(
			Buffer.from(text, "base64").toString("utf-8"),
		);
	});

	it("returns a document stored as base64 by older SDKs verbatim", async () => {
		// SDK versions before documents became UTF-8 text base64-encoded bytes; the
		// service stores that string, and get() must not try to decode it.
		const original = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x7f, 0x80, 0xc3]);
		const wire = original.toString("base64");
		const index = indexReturningDocument(wire);

		const [item] = await index.get({ ids: ["doc-1"], include: ["document"] });

		// Returned verbatim as the base64 string; callers decode to recover bytes.
		expect(item.document).toBe(wire);
		expect(Buffer.from(item.document as string, "base64")).toEqual(original);
	});
});
