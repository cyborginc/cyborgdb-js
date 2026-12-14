/**
 * Documents are UTF-8 text over the service: upsert sends bytes as their UTF-8
 * text rather than base64, and rejects a document with no UTF-8 form before any
 * request is made. Runs offline against a fake API layer.
 */
import { describe, expect, it } from "@jest/globals";
import { Collection } from "../encryptedIndex";
import { CyborgDBValidationError } from "../errors";
import type { ServiceApis } from "../serviceApis";

function recordingIndex() {
	const calls: { json: unknown[]; binary: unknown[] } = {
		json: [],
		binary: [],
	};
	const fakeApi = {
		vectors: {
			upsertVectors: async (args: unknown) => {
				calls.json.push(args);
				return { status: "success", message: "ok" };
			},
			upsertVectorsBinary: async (args: unknown) => {
				calls.binary.push(args);
				return { status: "success", message: "ok" };
			},
		},
	} as unknown as ServiceApis;
	return {
		index: new Collection("idx", new Uint8Array(32), fakeApi),
		calls,
	};
}

function sentDocument(call: unknown): unknown {
	return (call as { upsertRequest: { items: { document?: unknown }[] } })
		.upsertRequest.items[0].document;
}

describe("upsert sends documents as UTF-8 text", () => {
	it("sends bytes as their text, not base64", async () => {
		const { index, calls } = recordingIndex();
		await index.upsert({
			items: [
				{
					id: "a",
					vector: [1, 0],
					document: new TextEncoder().encode("alpha"),
				},
			],
		});
		expect(sentDocument(calls.json[0])).toBe("alpha");
	});

	it("keeps multi-byte text and a leading BOM", async () => {
		const { index, calls } = recordingIndex();
		const text = "\ufeffcafé 日本 😀";
		await index.upsert({
			items: [
				{ id: "a", vector: [1, 0], document: new TextEncoder().encode(text) },
			],
		});
		expect(sentDocument(calls.json[0])).toBe(text);
	});

	it("passes well-formed strings through unchanged", async () => {
		const { index, calls } = recordingIndex();
		await index.upsert({
			items: [{ id: "a", vector: [1, 0], document: "hello 😀" }],
		});
		expect(sentDocument(calls.json[0])).toBe("hello 😀");
	});

	it.each([
		["an empty string", ""],
		["empty bytes", new Uint8Array(0)],
	])("sends %s as an empty string", async (_name, document) => {
		const { index, calls } = recordingIndex();
		await index.upsert({ items: [{ id: "a", vector: [1, 0], document }] });
		expect(sentDocument(calls.json[0])).toBe("");
	});

	it("sends an empty string as an empty string on the binary path", async () => {
		const { index, calls } = recordingIndex();
		await index.upsert({
			ids: ["a"],
			vectors: new Float32Array([1, 0]),
			documents: [""],
		});
		const sent = calls.binary[0] as {
			binaryUpsertRequest: { batch: { document?: unknown[] } };
		};
		expect(sent.binaryUpsertRequest.batch.document).toEqual([""]);
	});
});

describe("upsert rejects documents that are not valid UTF-8", () => {
	const cases: [string, Parameters<Collection["upsert"]>[0]][] = [
		[
			"bytes",
			{
				items: [
					{
						id: "a",
						vector: [1, 0],
						document: new Uint8Array([0x61, 0xff, 0x62]),
					},
				],
			},
		],
		[
			"a string with a lone surrogate",
			{ items: [{ id: "a", vector: [1, 0], document: "a\udcffb" }] },
		],
		[
			"binary path with a lone surrogate",
			{
				ids: ["a"],
				vectors: new Float32Array([1, 0]),
				documents: ["a\ud800b"],
			},
		],
	];

	it.each(cases)("%s", async (_name, args) => {
		const { index, calls } = recordingIndex();
		const err = await index.upsert(args).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CyborgDBValidationError);
		expect((err as Error).message).toContain("valid UTF-8");
		expect((err as Error).message).toContain('id: "a"');
		expect(calls.json).toHaveLength(0);
		expect(calls.binary).toHaveLength(0);
	});
});
