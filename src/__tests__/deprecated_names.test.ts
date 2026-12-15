/**
 * The pre-0.19 names keep working: each sends the new wire field, warns once
 * naming its replacement, and passing it alongside its replacement throws.
 * Runs against a local stand-in, so no service is needed.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { resetDeprecationWarnings } from "../deprecation";
import { CyborgDBError, CyborgDBValidationError } from "../errors";
import {
	Client,
	Collection,
	type CollectionDescription,
	type CreateCollectionRequest,
	type CreateIndexRequest,
	EncryptedIndex,
	type IndexDescription,
	type IndexOperationRequest,
} from "../index";
import { CyborgVectorStore } from "../integrations/langchain";
import { startStandIn } from "./test-helpers";

const KEY = new Uint8Array(32).fill(7);
const KEY_HEX = "07".repeat(32);

let standIn: Awaited<ReturnType<typeof startStandIn>>;

beforeAll(async () => {
	standIn = await startStandIn(({ url }) => {
		if (url?.endsWith("/collections/describe")) {
			return {
				body: {
					collection_name: "c",
					is_trained: false,
					index_type: "disk_ivf",
					training_state: "untrained",
					storage_precision: "float32",
					dimension: 2,
					metric: "euclidean",
					n_lists: 1,
				},
			};
		}
		if (url?.endsWith("/collections/list")) {
			return { body: { collections: ["c"] } };
		}
		if (url?.endsWith("/collections/training-status")) {
			return {
				body: {
					training_collections: ["c"],
					currently_training: "c",
					queued_collections: [],
					worker_running: true,
				},
			};
		}
		if (url?.endsWith("/vectors/get")) {
			return { body: { results: [{ id: "a", document: "hello" }] } };
		}
		if (url?.endsWith("/vectors/query")) {
			return { body: { results: [] } };
		}
		return { body: { status: "success", message: "ok" } };
	});
});

afterAll(() => standIn.close());

let warnings: string[];

beforeEach(() => {
	standIn.requests.length = 0;
	resetDeprecationWarnings();
	warnings = [];
	jest.spyOn(process, "emitWarning").mockImplementation(((
		warning: string | Error,
	) => {
		warnings.push(String(warning));
	}) as typeof process.emitWarning);
});

afterEach(() => {
	jest.restoreAllMocks();
});

const client = () => new Client({ baseUrl: standIn.url, apiKey: "k" });
const bodies = (suffix: string) =>
	standIn.requests
		.filter((r) => r.url?.endsWith(suffix))
		.map((r) => r.body as Record<string, unknown>);

const loaded = () =>
	client().loadCollection({ collectionName: "c", encryptionKey: KEY });

describe("client methods", () => {
	it("createIndex sends collection_name and encryption_key, and warns", async () => {
		const collection = await client().createIndex({
			indexName: "c",
			indexKey: KEY,
			dimension: 2,
		});
		expect(collection).toBeInstanceOf(Collection);
		expect(bodies("/collections/create")).toEqual([
			{ collection_name: "c", encryption_key: KEY_HEX, dimension: 2 },
		]);
		expect(warnings).toEqual([
			"createIndex() is deprecated and will be removed in a future release; use createCollection() instead",
		]);
	});

	it("loadIndex loads through describe, and warns", async () => {
		const collection = await client().loadIndex({
			indexName: "c",
			indexKey: KEY,
		});
		expect(await collection.getCollectionName()).toBe("c");
		expect(bodies("/collections/describe")).toEqual([
			{ collection_name: "c", encryption_key: KEY_HEX },
		]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("use loadCollection() instead");
	});

	it("listIndexes returns the collections, and warns", async () => {
		expect(await client().listIndexes()).toEqual(["c"]);
		expect(warnings[0]).toContain("use listCollections() instead");
	});

	it("warns once per name", async () => {
		await client().listIndexes();
		await client().listIndexes();
		expect(warnings).toHaveLength(1);
	});

	it.each([
		[
			"createCollection",
			() =>
				client().createCollection({
					collectionName: "c",
					encryptionKey: KEY,
					indexKey: KEY,
				}),
		],
		[
			"loadCollection",
			() =>
				client().loadCollection({
					collectionName: "c",
					encryptionKey: KEY,
					indexKey: KEY,
				}),
		],
	])("%s rejects both encryptionKey and indexKey", async (_name, call) => {
		await expect(call()).rejects.toThrow(CyborgDBValidationError);
		await expect(call()).rejects.toThrow(/pass only encryptionKey/);
		expect(standIn.requests).toHaveLength(0);
	});

	it("createCollection takes indexKey, and warns", async () => {
		await client().createCollection({ collectionName: "c", indexKey: KEY });
		expect(bodies("/collections/create")[0].encryption_key).toBe(KEY_HEX);
		expect(warnings[0]).toContain("indexKey is deprecated");
	});

	it("training status carries the deprecated list names", async () => {
		const status = await client().getTrainingStatus();
		expect(status.trainingIndexes).toEqual(status.trainingCollections);
		expect(status.queuedIndexes).toEqual(status.queuedCollections);
	});
});

describe("collection methods", () => {
	it("deleteIndex deletes the collection, and warns", async () => {
		const collection = await loaded();
		standIn.requests.length = 0;
		await collection.deleteIndex();
		expect(bodies("/collections/delete")).toEqual([
			{ collection_name: "c", encryption_key: KEY_HEX },
		]);
		expect(warnings[0]).toContain("use deleteCollection() instead");
	});

	it("getIndexName returns the name, and warns", async () => {
		const collection = await loaded();
		expect(await collection.getIndexName()).toBe("c");
		expect(warnings[0]).toContain("use getCollectionName() instead");
	});

	it("describe carries indexName", async () => {
		const description: CollectionDescription = await (
			await loaded()
		).describe();
		// The deprecated type name still compiles as the same type.
		const old: IndexDescription = description;
		expect(old).toBe(description);
		expect(description.collectionName).toBe("c");
		expect(description.indexName).toBe("c");
	});

	it("upsert sends an item's contents as document, and warns", async () => {
		await (await loaded()).upsert({
			items: [{ id: "a", vector: [1, 2], contents: "hello" }],
		});
		expect(bodies("/vectors/upsert")[0].items).toEqual([
			{ id: "a", vector: [1, 2], document: "hello" },
		]);
		expect(warnings[0]).toContain("the item key 'contents' is deprecated");
	});

	it("upsert rejects an item whose document and contents differ", async () => {
		const collection = await loaded();
		await expect(
			collection.upsert({
				items: [{ id: "a", vector: [1, 2], document: "x", contents: "y" }],
			}),
		).rejects.toThrow(/use only 'document'/);
	});

	it("upsert takes an item read back by get, with matching document and contents", async () => {
		const collection = await loaded();
		standIn.requests.length = 0;
		await collection.upsert({
			items: [
				{ id: "a", vector: [1, 2], document: "x", contents: "x" },
				{
					id: "b",
					vector: [1, 2],
					document: "é",
					contents: new TextEncoder().encode("é"),
				},
			],
		});
		expect(bodies("/vectors/upsert")[0].items).toEqual([
			{ id: "a", vector: [1, 2], document: "x" },
			{ id: "b", vector: [1, 2], document: "é" },
		]);
		expect(warnings).toEqual([]);
	});

	it("query rejects a vector together with a document, on either endpoint", async () => {
		const collection = await loaded();
		standIn.requests.length = 0;
		for (const call of [
			{ queryVectors: [1, 2], queryDocument: "x" },
			{ queryVectors: [1, 2], queryContents: "x" },
			{
				queryVectors: new Float32Array([1, 2]),
				dimension: 2,
				queryDocument: "x",
			},
		]) {
			await expect(collection.query(call)).rejects.toThrow(
				/exactly one of queryVectors and queryDocument/,
			);
		}
		expect(standIn.requests).toEqual([]);
	});

	it("upsert sends the contents array as document, and warns", async () => {
		await (await loaded()).upsert({
			ids: ["a"],
			vectors: [[1, 2]],
			contents: ["hello"],
		});
		expect(bodies("/vectors/upsert")[0].items).toEqual([
			{ id: "a", vector: [1, 2], document: "hello" },
		]);
		expect(warnings[0]).toContain("contents is deprecated");
	});

	it("upsert rejects both documents and contents", async () => {
		const collection = await loaded();
		await expect(
			collection.upsert({
				ids: ["a"],
				vectors: [[1, 2]],
				documents: ["x"],
				contents: ["x"],
			}),
		).rejects.toThrow(CyborgDBValidationError);
	});

	it("query sends queryContents as query_document, and warns", async () => {
		await (await loaded()).query({ queryContents: "fox" });
		expect(bodies("/vectors/query")[0].query_document).toBe("fox");
		expect(warnings[0]).toContain("use queryDocument instead");
	});

	it("query rejects both queryDocument and queryContents", async () => {
		const collection = await loaded();
		await expect(
			collection.query({ queryDocument: "a", queryContents: "a" }),
		).rejects.toThrow(CyborgDBValidationError);
	});

	it('get sends include "contents" as "document", and warns', async () => {
		const [item] = await (await loaded()).get({
			ids: ["a"],
			include: ["contents", "document"],
		});
		expect(bodies("/vectors/get")[0].include).toEqual(["document"]);
		expect(warnings[0]).toContain('include value "contents" is deprecated');
		expect(item.document).toBe("hello");
		expect(item.contents).toBe("hello");
	});
});

describe("exported names", () => {
	it("EncryptedIndex is Collection", () => {
		expect(EncryptedIndex).toBe(Collection);
	});

	it("CreateIndexRequest is CreateCollectionRequest", () => {
		const request: CreateIndexRequest = { collectionName: "c" };
		const same: CreateCollectionRequest = request;
		expect(same).toBe(request);
	});

	it("the deprecated request types keep only their names, not the old fields", () => {
		// Compile-time checks: ts-jest fails the suite if an error goes away.
		const create: CreateIndexRequest = {
			// @ts-expect-error indexName is now collectionName
			indexName: "c",
		};
		const operation: IndexOperationRequest = {
			collectionName: "c",
			// @ts-expect-error indexKey is now encryptionKey
			indexKey: "00",
		};
		expect([create, operation]).toHaveLength(2);
	});
});

describe("CyborgDBError", () => {
	it("carries collectionName, and indexName with the same value", async () => {
		const failing = await startStandIn(() => ({
			status: 404,
			body: { detail: "missing" },
		}));
		try {
			const err = await new Client({ baseUrl: failing.url, apiKey: "k" })
				.loadCollection({ collectionName: "gone", encryptionKey: KEY })
				.then(
					() => undefined,
					(e: unknown) => e,
				);
			expect(err).toBeInstanceOf(CyborgDBError);
			const typed = err as CyborgDBError;
			expect(typed.collectionName).toBe("gone");
			expect(typed.indexName).toBe("gone");
		} finally {
			await failing.close();
		}
	});
});

describe("CyborgVectorStore", () => {
	const embedding = {
		embedQuery: async () => [1, 2],
		embedDocuments: async (texts: string[]) => texts.map(() => [1, 2]),
	};

	it("takes indexName and indexKey, and warns for each", async () => {
		const store = new CyborgVectorStore(embedding, {
			indexName: "c",
			indexKey: KEY,
			apiKey: "k",
			baseUrl: standIn.url,
			embedding,
		});
		await store.listIds();
		expect(bodies("/collections/describe")).toEqual([
			{ collection_name: "c", encryption_key: KEY_HEX },
		]);
		expect(warnings).toHaveLength(2);
	});

	it("requires a collection name", () => {
		expect(
			() =>
				new CyborgVectorStore(embedding, {
					apiKey: "k",
					baseUrl: standIn.url,
					embedding,
				}),
		).toThrow(/requires collectionName/);
	});

	it("rejects both collectionName and indexName", () => {
		expect(
			() =>
				new CyborgVectorStore(embedding, {
					collectionName: "c",
					indexName: "c",
					apiKey: "k",
					baseUrl: standIn.url,
					embedding,
				}),
		).toThrow(CyborgDBValidationError);
	});
});
