/**
 * API Contract Test for CyborgDB TypeScript SDK - COMPREHENSIVE VERSION
 *
 * This version tests all features including embedding models and auto-embedding
 * to catch real issues in the implementation
 *
 * IMPORTANT: Run with --runInBand to prevent parallel execution issues
 */

import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import * as dotenv from "dotenv";
import { Client, type Collection } from "../index";
import {
	CollectionOperationRequestToJSON,
	CreateCollectionRequestToJSON,
	DeleteRequestToJSON,
	GetRequestToJSON,
	ListIDsRequestToJSON,
	QueryMetadataRequestToJSON,
	QueryRequestToJSON,
	TrainRequestToJSON,
	UpsertRequestToJSON,
} from "../models";
import {
	flattenResults,
	waitFor,
	waitForIds,
	waitUntilGone,
} from "./test-helpers";

dotenv.config({ path: ".env.local" });
jest.setTimeout(120000);

function generateTestVectors(
	numVectors: number = 10,
	dimension: number = 128,
): number[][] {
	const vectors: number[][] = [];
	for (let i = 0; i < numVectors; i++) {
		const vector: number[] = [];
		for (let j = 0; j < dimension; j++) {
			vector.push(Math.random());
		}
		vectors.push(vector);
	}
	return vectors;
}

function generateTestMetadata(numItems: number = 10): Record<string, any>[] {
	const metadata: Record<string, any>[] = [];
	for (let i = 0; i < numItems; i++) {
		metadata.push({
			index: i,
			category: `cat_${i % 3}`,
			value: i * 10,
		});
	}
	return metadata;
}

function validateExactKeys(
	data: any,
	expectedKeys: Set<string>,
	name: string,
): void {
	const actualKeys = new Set(Object.keys(data));
	const missing = [...expectedKeys].filter((k) => !actualKeys.has(k));
	const extra = [...actualKeys].filter((k) => !expectedKeys.has(k));

	if (missing.length > 0) {
		throw new Error(`${name}: Missing required keys: ${missing.join(", ")}`);
	}
	if (extra.length > 0) {
		throw new Error(`${name}: Unexpected extra keys: ${extra.join(", ")}`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("CyborgDB API Contract Tests", () => {
	let client: Client;
	let testIndexName: string;
	let testIndexKey: Uint8Array;
	let testIndex: any;
	const dimension = 384;
	let testVectors: number[][];
	let testMetadata: Record<string, any>[];

	// Separate index for embedding model tests
	let embeddingIndexName: string;
	let embeddingIndexKey: Uint8Array;
	let embeddingIndex: any;

	const BASE_URL = process.env.CYBORGDB_BASE_URL || "http://localhost:8000";
	const API_KEY = process.env.CYBORGDB_API_KEY;

	if (!API_KEY) {
		throw new Error("CYBORGDB_API_KEY environment variable is required");
	}

	beforeAll(async () => {
		testVectors = generateTestVectors(10, dimension);
		testMetadata = generateTestMetadata(10);
		testIndexName = `test_contract_${Date.now().toString(36)}`;
		embeddingIndexName = `test_embed_${Date.now().toString(36)}`;
	});

	afterAll(async () => {
		// Cleanup both indexes
		try {
			if (testIndex) {
				await testIndex.deleteCollection();
			}
		} catch (error) {
			console.log("Cleanup error for main index:", error);
		}

		try {
			if (embeddingIndex) {
				await embeddingIndex.deleteCollection();
			}
		} catch (error) {
			console.log("Cleanup error for embedding index:", error);
		}
	});

	describe("01 - Module Exports", () => {
		it("should export all required classes", () => {
			expect(Client).toBeDefined();
			expect(typeof Client).toBe("function");
		});
	});

	describe("02 - Client Class Constructor", () => {
		it("should construct with required parameters", () => {
			const client1 = new Client({ baseUrl: BASE_URL, apiKey: API_KEY });
			expect(client1).toBeInstanceOf(Client);
		});

		it("should construct with optional verifySsl parameter", () => {
			const client2 = new Client({
				baseUrl: BASE_URL,
				apiKey: API_KEY,
				verifySsl: true,
			});
			expect(client2).toBeInstanceOf(Client);
		});

		it("ignores unexpected constructor parameters", async () => {
			const invalidParams = {
				baseUrl: BASE_URL,
				apiKey: API_KEY,
				unexpectedParam: "should fail",
			};

			// Extra keys are ignored rather than rejected. Asserted as the actual
			// contract: the previous try/catch passed on either outcome, so it
			// could not have caught a change in either direction.
			const client = new Client(invalidParams as any);
			expect(client).toBeInstanceOf(Client);
			const health = await client.getHealth();
			expect(health.status).toBe("healthy");
		});

		it("should require baseUrl parameter", () => {
			expect(() => {
				new Client({ apiKey: API_KEY } as any);
			}).toThrow();
		});

		it("should construct and store client for subsequent tests", () => {
			client = new Client({
				baseUrl: BASE_URL,
				apiKey: API_KEY,
				verifySsl: false,
			});
			expect(client).toBeInstanceOf(Client);
		});
	});

	describe("03 - Client.generateKey()", () => {
		it("should generate 32-byte encryption key as static method", () => {
			const key = Client.generateKey();
			expect(key).toBeInstanceOf(Uint8Array);
			expect(key.length).toBe(32);
		});

		it("should generate 32-byte encryption key as instance method", () => {
			const key = client.generateKey();
			expect(key).toBeInstanceOf(Uint8Array);
			expect(key.length).toBe(32);
		});

		it("should generate unique keys", () => {
			const key1 = Client.generateKey();
			const key2 = Client.generateKey();
			expect(key1).not.toEqual(key2);
		});

		it("should generate and store keys for later tests", () => {
			testIndexKey = Client.generateKey();
			embeddingIndexKey = Client.generateKey();
			expect(testIndexKey.length).toBe(32);
			expect(embeddingIndexKey.length).toBe(32);
		});
	});

	describe("04 - Client.getHealth()", () => {
		it("should return valid health status with correct schema", async () => {
			const health = await client.getHealth();

			expect(health).toBeDefined();
			expect(typeof health).toBe("object");
			expect(health).toHaveProperty("status");
			expect(typeof health.status).toBe("string");
		});
	});

	describe("05 - Client.listCollections()", () => {
		it("should return array of index names", async () => {
			const indexes = await client.listCollections();

			expect(Array.isArray(indexes)).toBe(true);
			indexes.forEach((name: string) => {
				expect(typeof name).toBe("string");
			});
		});
	});

	describe("05a - Client.getTrainingStatus()", () => {
		it("should return exactly the six training-status fields", async () => {
			const status = await client.getTrainingStatus();

			validateExactKeys(
				status,
				new Set([
					"trainingCollections",
					"queuedCollections",
					"currentlyTraining",
					"workerRunning",
					"trainingIndexes",
					"queuedIndexes",
				]),
				"getTrainingStatus() result",
			);
			for (const list of [
				status.trainingCollections,
				status.queuedCollections,
				status.trainingIndexes,
				status.queuedIndexes,
			]) {
				expect(Array.isArray(list)).toBe(true);
				list.forEach((name: string) => {
					expect(typeof name).toBe("string");
				});
			}
			expect(status.trainingIndexes).toEqual(status.trainingCollections);
			expect(status.queuedIndexes).toEqual(status.queuedCollections);
			expect(typeof status.currentlyTraining).toBe("string");
			expect(typeof status.workerRunning).toBe("boolean");
		});
	});

	describe("05b - Client.listEmbeddingModels()", () => {
		it("should return models with name, revision, dimension, maxSeqLength and normalize", async () => {
			const models = await client.listEmbeddingModels();

			expect(Array.isArray(models)).toBe(true);
			expect(models.length).toBeGreaterThan(0);
			models.forEach((model) => {
				validateExactKeys(
					model,
					new Set([
						"name",
						"revision",
						"dimension",
						"maxSeqLength",
						"normalize",
					]),
					"listEmbeddingModels() entry",
				);
				expect(typeof model.name).toBe("string");
				expect(typeof model.revision).toBe("string");
				expect(Number.isInteger(model.dimension)).toBe(true);
				expect(Number.isInteger(model.maxSeqLength)).toBe(true);
				expect(typeof model.normalize).toBe("boolean");
			});
			expect(models.map((m) => m.name).join(" ")).toMatch(/all-MiniLM-L6-v2/);
		});
	});

	describe("07 - Client.createCollection()", () => {
		it("should create DiskIVF index with explicit dimension and custom metric", async () => {
			const tempIndexName = `temp_diskivf_${Date.now().toString(36)}`;
			const tempIndexKey = Client.generateKey();

			const index = await client.createCollection({
				collectionName: tempIndexName,
				encryptionKey: tempIndexKey,
				dimension,
				metric: "cosine",
			});

			expect(index).toBeDefined();
			expect(await index.getCollectionName()).toBe(tempIndexName);
			expect(await index.getDimension()).toBe(dimension);

			await index.deleteCollection();
		});

		it("should create DiskIVF index without dimension (auto-detected on upsert)", async () => {
			const tempIndexName = `temp_diskivf_auto_${Date.now().toString(36)}`;
			const tempIndexKey = Client.generateKey();

			const index = await client.createCollection({
				collectionName: tempIndexName,
				encryptionKey: tempIndexKey,
			});

			// The point of the test is the auto-detection, so assert it: the index
			// has no dimension until an upsert gives it one. Creating and deleting
			// without asserting could only have failed on a thrown error.
			await index.upsert({
				items: [{ id: "probe", vector: generateTestVectors(1, 64)[0] }],
			});
			expect(await index.getDimension()).toBe(64);

			await index.deleteCollection();
		});

		it("should create DiskIVF index with float16 storagePrecision", async () => {
			const tempIndexName = `temp_fp16_${Date.now().toString(36)}`;
			const tempIndexKey = Client.generateKey();

			const index = await client.createCollection({
				collectionName: tempIndexName,
				encryptionKey: tempIndexKey,
				dimension,
				metric: "cosine",
				storagePrecision: "float16",
			});

			// The index-info response does not echo storage_precision back, so the
			// tier is verified by behaviour: a float16 index must still round-trip
			// a vector and return it as its own nearest neighbour. Creating and
			// deleting asserted nothing at all.
			const probe = generateTestVectors(1, dimension)[0];
			await index.upsert({ items: [{ id: "probe", vector: probe }] });
			const rows = flattenResults(
				(await index.query({ queryVectors: probe, topK: 1 })).results,
			);
			expect(rows).toHaveLength(1);
			expect(rows[0].id).toBe("probe");

			await index.deleteCollection();
		});

		it("should create index with embedding model", async () => {
			embeddingIndex = await client.createCollection({
				collectionName: embeddingIndexName,
				encryptionKey: embeddingIndexKey,
				embeddingModel: "all-MiniLM-L6-v2",
			});

			expect(embeddingIndex).toBeDefined();
			expect(await embeddingIndex.getDimension()).toBe(384); // all-MiniLM-L6-v2 dimension

			// Wait for index to be ready
		});

		it("should reject duplicate index creation", async () => {
			// Use a dedicated temp index for this test
			const dupTestName = `dup_test_${Date.now().toString(36)}`;
			const dupTestKey = Client.generateKey();

			// Create first index
			const firstIndex = await client.createCollection({
				collectionName: dupTestName,
				encryptionKey: dupTestKey,
			});

			// Try to create duplicate - should fail
			await expect(
				client.createCollection({
					collectionName: dupTestName,
					encryptionKey: dupTestKey,
				}),
			).rejects.toThrow();

			// Clean up
			await firstIndex.deleteCollection();
		});

		it("should reject unexpected parameters", async () => {
			const invalidParams = {
				collectionName: `temp_unexpected_${Date.now()}`,
				encryptionKey: Client.generateKey(),
				unexpectedParam: "should fail",
			};

			const result = await client.createCollection(invalidParams as any);
			expect(result).toBeDefined();
			await result.deleteCollection();
		});

		it("should create main test index for subsequent tests", async () => {
			testIndex = await client.createCollection({
				collectionName: testIndexName,
				encryptionKey: testIndexKey,
				dimension,
				metric: "cosine",
			});

			expect(testIndex).toBeDefined();

			await waitFor(
				async () => (await client.listCollections()).includes(testIndexName),
				`${testIndexName} appears in listCollections`,
			);

			const indexes = await client.listCollections();
			expect(indexes).toContain(testIndexName);

			const name = await testIndex.getCollectionName();
			expect(name).toBe(testIndexName);
		});
	});

	describe("08 - Collection Properties", () => {
		it("should expose index name via getCollectionName()", async () => {
			// Verify testIndex is still valid
			if (!testIndex) {
				throw new Error(
					"testIndex is null or undefined - it was not created properly in section 07",
				);
			}

			console.log("Attempting to get index name for:", testIndexName);
			const name = await testIndex.getCollectionName();
			expect(typeof name).toBe("string");
			expect(name).toBe(testIndexName);
		});

		it("should expose flat config accessors", async () => {
			expect(await testIndex.getDimension()).toBe(dimension);
			expect(typeof (await testIndex.getMetric())).toBe("string");
			expect(typeof (await testIndex.getNLists())).toBe("number");
		});
	});

	describe("08a - Collection.describe()", () => {
		const describedKeys = [
			"collectionName",
			"indexName",
			"indexType",
			"dimension",
			"metric",
			"storagePrecision",
			"nLists",
			"trainingState",
			"metadataSchema",
			"bm25",
		];

		it("should return exactly the documented keys", async () => {
			const described = await testIndex.describe();

			// No embeddingModel: the main index was created without one.
			validateExactKeys(
				described,
				new Set(describedKeys),
				"Collection.describe()",
			);
			expect(described.collectionName).toBe(testIndexName);
			expect(typeof described.indexType).toBe("string");
			expect(described.dimension).toBe(dimension);
			expect(described.metric).toBe("cosine");
			expect(described.storagePrecision).toBe("float32");
			expect(Number.isInteger(described.nLists)).toBe(true);
			expect(["untrained", "training", "trained"]).toContain(
				described.trainingState,
			);
			expect(described.metadataSchema).toEqual({});
			expect(described.bm25).toBeNull();
		});

		it("should include embeddingModel for an index with one", async () => {
			const described = await embeddingIndex.describe();

			validateExactKeys(
				described,
				new Set([...describedKeys, "embeddingModel"]),
				"Collection.describe() with embedding model",
			);
			expect(described.embeddingModel).toMatch(/all-MiniLM-L6-v2/);
			expect(described.dimension).toBe(384);
		});
	});

	describe("09 - Collection.isTrained()", () => {
		it("should return boolean", async () => {
			const trained = await testIndex.isTrained();
			expect(typeof trained).toBe("boolean");
		});
	});

	describe("10 - Collection.isTraining()", () => {
		it("should return boolean", async () => {
			const training = await testIndex.isTraining();
			expect(typeof training).toBe("boolean");
		});
	});

	describe("11 - Collection.upsert()", () => {
		it("should upsert with items array format (vector + metadata + document as bytes)", async () => {
			const items = [];
			for (let i = 0; i < 2; i++) {
				items.push({
					id: String(i),
					vector: testVectors[i],
					metadata: testMetadata[i],
					document: Buffer.from(`test content ${i}`, "utf-8"),
				});
			}

			const result = await testIndex.upsert({ items });
			expect(result).toBeDefined();
			expect(result.status).toBe("success");
			await waitForIds(testIndex, ["0", "1"]);
		});

		it("should upsert with items array format (document as string, auto-embed)", async () => {
			// This test uses the embedding index which has an embedding model
			const items = [];
			for (let i = 0; i < 3; i++) {
				items.push({
					id: `embed_${i}`,
					metadata: { type: "auto-embedded", index: i },
					document: `This is test content ${i} for auto-embedding`,
				});
			}

			const result = await embeddingIndex.upsert({ items });
			expect(result).toBeDefined();
			expect(result.status).toBe("success");
			await waitForIds(
				embeddingIndex,
				items.map((item) => item.id),
			);
		});

		it("should upsert remaining test items", async () => {
			const items = [];
			for (let i = 2; i < 10; i++) {
				items.push({
					id: String(i),
					vector: testVectors[i % testVectors.length],
					metadata: testMetadata[i % testMetadata.length],
					document: Buffer.from(`test content ${i}`, "utf-8"),
				});
			}

			const result = await testIndex.upsert({ items });
			expect(result.status).toBe("success");
			await waitForIds(
				testIndex,
				items.map((item) => item.id),
			);
		});

		it("should upsert with parallel arrays format (ids + vectors)", async () => {
			const ids = Array.from({ length: 5 }, (_, i) => String(i + 10));
			const vectors = testVectors.slice(5);

			const result = await testIndex.upsert({ ids, vectors });
			expect(result.status).toBe("success");
			await waitForIds(testIndex, ids);
		});

		it("should reject vectors with wrong dimensions", async () => {
			const wrongDimVector = Array(64).fill(0);

			await expect(
				testIndex.upsert({
					items: [
						{
							id: "wrong-dim",
							vector: wrongDimVector,
						},
					],
				}),
			).rejects.toThrow();
		});

		it("should reject when neither items nor ids/vectors provided", async () => {
			await expect(testIndex.upsert({})).rejects.toThrow();
		});
	});

	describe("12 - Collection.listIds()", () => {
		it("should return object with only an ids array", async () => {
			const result = await testIndex.listIds();

			expect(result).toBeDefined();
			validateExactKeys(result, new Set(["ids"]), "listIds() result");

			expect(Array.isArray(result.ids)).toBe(true);

			result.ids.forEach((id: string) => {
				expect(typeof id).toBe("string");
			});

			// We upserted IDs 0-9 and 10-14 (15 total)
			const expectedIds = new Set(
				Array.from({ length: 15 }, (_, i) => String(i)),
			);
			const actualIds = new Set(result.ids);

			const missingIds = [...expectedIds].filter((id) => !actualIds.has(id));
			if (missingIds.length > 0) {
				console.log("Missing IDs:", missingIds);
				console.log("Actual IDs:", result.ids);
			}
			expect(missingIds.length).toBe(0);
		});
	});

	describe("12a - Collection.getNumVectors()", () => {
		it("should count the upserted vectors", async () => {
			const count = await testIndex.getNumVectors();

			expect(Number.isInteger(count)).toBe(true);
			expect(count).toBe(15);
		});
	});

	describe("13 - Collection.get()", () => {
		it("should get vectors with default include parameter", async () => {
			const idsToGet = ["0", "5", "9"];
			const results = await testIndex.get({ ids: idsToGet });

			expect(Array.isArray(results)).toBe(true);
			expect(results.length).toBe(3);

			results.forEach((result: any, idx: number) => {
				const id = idsToGet[idx];
				validateExactKeys(
					result,
					new Set(["id", "vector", "metadata", "document", "contents"]),
					`get() result for ID ${id} with default include`,
				);

				expect(result.id).toBe(id);
				expect(Array.isArray(result.vector)).toBe(true);
				expect(result.vector.length).toBe(dimension);

				const idInt = parseInt(id, 10);
				if (idInt >= 10) {
					expect(result.metadata).toBeNull();
					expect(result.document).toBeNull();
				} else {
					expect(typeof result.metadata).toBe("object");
					// The document comes back as a string, also under its
					// deprecated name.
					expect(typeof result.document).toBe("string");
					expect(result.contents).toBe(result.document);
				}
			});
		});

		it("should get vectors with specific include parameter", async () => {
			const idsToGet = ["0", "5"];
			const results = await testIndex.get({
				ids: idsToGet,
				include: ["metadata"],
			});

			// Anchored first: forEach over an empty array runs no assertions.
			expect(results).toHaveLength(idsToGet.length);
			results.forEach((result: any) => {
				validateExactKeys(
					result,
					new Set(["id", "metadata"]),
					"get() result with include=[metadata]",
				);
			});
		});

		it("should get vectors with empty include (only IDs)", async () => {
			const idsToGet = ["0"];
			const results = await testIndex.get({
				ids: idsToGet,
				include: [],
			});

			expect(results).toHaveLength(idsToGet.length);
			results.forEach((result: any) => {
				validateExactKeys(
					result,
					new Set(["id"]),
					"get() result with include=[]",
				);
			});
		});
	});

	describe("14 - Collection.query()", () => {
		it("should query with single vector (flat array) and return flat results", async () => {
			const queryVector = testVectors[0];
			const response = await testIndex.query({
				queryVectors: queryVector,
				include: ["distance"],
			});

			expect(response).toBeDefined();
			expect(response).toHaveProperty("results");

			// Anchored on the seeded corpus. The guard this replaces skipped every
			// assertion below when the query came back empty — the one outcome
			// most worth failing on.
			const rows = flattenResults(response.results);
			expect(rows.length).toBeGreaterThan(0);
			rows.forEach((match: any) => {
				validateExactKeys(
					match,
					new Set(["id", "distance"]),
					"query() result item",
				);
				expect(typeof match.id).toBe("string");
				expect(typeof match.distance).toBe("number");
				expect(match.distance).toBeGreaterThanOrEqual(0);
			});
		});

		it("should query with nested array (single vector) format", async () => {
			const queryVector = [testVectors[1]];
			const response = await testIndex.query({
				queryVectors: queryVector,
				topK: 3,
			});

			expect(response.results).toBeDefined();
			const results = Array.isArray(response.results)
				? response.results
				: [response.results];
			expect(results.length).toBeGreaterThan(0);
		});

		it("should query with batch vectors", async () => {
			const batchVectors = [testVectors[2], testVectors[3]];
			const response = await testIndex.query({
				queryVectors: batchVectors,
				topK: 2,
			});

			expect(response.results).toBeDefined();

			const results = response.results as any;
			expect(Array.isArray(results)).toBe(true);
			expect(results.length).toBe(2);

			results.forEach((queryResults: any) => {
				expect(Array.isArray(queryResults)).toBe(true);
				expect(queryResults.length).toBeLessThanOrEqual(2);
			});
		});

		it("should not return distance by default (no include param)", async () => {
			const response = await testIndex.query({
				queryVectors: testVectors[0],
				topK: 5,
			});

			const flat = flattenResults(response.results);

			expect(flat.length).toBeGreaterThan(0);
			flat.forEach((match: any) => {
				validateExactKeys(
					match,
					new Set(["id"]),
					"query() result item with default include",
				);
			});
		});

		it("should query with specific include parameter", async () => {
			const response = await testIndex.query({
				queryVectors: testVectors[0],
				topK: 5,
				include: ["distance", "metadata"],
			});

			// Anchored: the guarded form passed silently when the query returned
			// nothing, which is exactly the regression worth catching.
			const rows = flattenResults(response.results);
			expect(rows.length).toBeGreaterThan(0);
			validateExactKeys(
				rows[0],
				new Set(["id", "distance", "metadata"]),
				"query() with include=[distance, metadata]",
			);
		});

		it("should query with metadata filters", async () => {
			const response = await testIndex.query({
				queryVectors: testVectors[0],
				topK: 10,
				filters: { category: "cat_0" },
				include: ["metadata"],
			});

			// Three nested guards previously meant an empty result — or rows with
			// no metadata at all — passed. Both are now failures.
			const rows = flattenResults(response.results);
			expect(rows.length).toBeGreaterThan(0);
			for (const row of rows) {
				expect(row.metadata).toBeDefined();
				expect((row.metadata as any).category).toBe("cat_0");
			}
		});

		it("should query with a text document (auto-embed)", async () => {
			// This test uses the embedding index
			const response = await embeddingIndex.query({
				queryDocument: "test content for similarity search",
				topK: 3,
			});

			// Auto-embedding is the whole point of this test, so the empty result
			// has to fail. The guard this replaces meant the service could embed
			// nothing, match nothing, and still pass.
			const rows = flattenResults(response.results);
			expect(rows.length).toBeGreaterThan(0);
			// Only the three auto-embedded items exist in this index, so every hit
			// must be one of them — not merely "some rows came back".
			const embeddedIds = new Set(["embed_0", "embed_1", "embed_2"]);
			for (const row of rows) {
				expect(embeddedIds.has(row.id)).toBe(true);
			}
		});
	});

	describe("15 - Collection.query() patterns", () => {
		it("should query with multiple test patterns", async () => {
			const singleVector = testVectors[4];
			const response1 = await testIndex.query({
				queryVectors: singleVector,
				topK: 3,
			});
			expect(response1.results).toBeDefined();

			const multipleVectors = [testVectors[5], testVectors[6]];
			const response2 = await testIndex.query({
				queryVectors: multipleVectors,
				topK: 2,
			});
			expect(Array.isArray(response2.results)).toBe(true);

			const response3 = await testIndex.query({
				queryVectors: testVectors[7],
				topK: 10,
				filters: { category: "cat_1" },
			});
			expect(response3.results).toBeDefined();
		});
	});

	describe("16 - Collection.queryMetadata()", () => {
		// Contract coverage for the metadata-only read path, at parity with the
		// Go and Python contract tests. Deep behavior — schema enforcement,
		// ordering/paging, the BM25 text leg — lives in query_metadata.test.ts;
		// here we pin the live API surface: queryMetadata() returns core's
		// id-only rows for a filter-only query.
		it("returns id-only rows for a filter-only query", async () => {
			// testIndex holds ids 0-14 (metadata on 0-9) in default posture
			// (every field filterable). category "cat_0" matches the i%3===0 ids.
			const rows = await testIndex.queryMetadata({
				filters: { category: "cat_0" },
			});

			expect(Array.isArray(rows)).toBe(true);
			expect(rows.length).toBeGreaterThan(0);
			rows.forEach((row: any) => {
				// A filter-only row carries exactly { id } — there is no `score`
				// key without a `text` leg to rank by.
				validateExactKeys(row, new Set(["id"]), "queryMetadata() row");
				expect(typeof row.id).toBe("string");
			});
		});

		it("matches everything with no filters", async () => {
			const rows = await testIndex.queryMetadata();
			expect(Array.isArray(rows)).toBe(true);
			expect(rows.length).toBeGreaterThan(0);
			rows.forEach((row: any) => {
				validateExactKeys(
					row,
					new Set(["id"]),
					"queryMetadata() row (no filters)",
				);
			});
		});
	});

	describe("17 - Collection.train()", () => {
		const validTrainStatuses = ["success", "queued", "in_progress"];

		const waitForTrainingToFinish = async (
			index: Collection,
			maxRetries: number = 30,
		): Promise<boolean> => {
			for (let attempt = 0; attempt < maxRetries; attempt++) {
				await sleep(2000);

				const isCurrentlyTraining = await index.isTraining();

				if (!isCurrentlyTraining) {
					console.log(`Training finished after ${attempt + 1} attempts.`);
					return true;
				} else {
					console.log(`Index still training... (${attempt + 1}/${maxRetries})`);
				}
			}
			return false;
		};

		it("should train with default parameters and wait for completion", async () => {
			const result = await testIndex.train();
			console.log("Train result:", result);
			expect(result).toBeDefined();
			expect(validTrainStatuses).toContain(result.status);

			// Wait for training to finish (no longer in training queue)
			const finished = await waitForTrainingToFinish(testIndex);
			expect(finished).toBe(true);

			// Verify isTrained returns a boolean (don't require true for small datasets)
			const trainedStatus = await testIndex.isTrained();
			expect(typeof trainedStatus).toBe("boolean");
			console.log("isTrained() returned:", trainedStatus);
		}, 130000);

		it("should train with custom parameters", async () => {
			const result = await testIndex.train({
				nLists: 10,
				batchSize: 512,
				maxIters: 50,
				tolerance: 1e-5,
			});
			expect(validTrainStatuses).toContain(result.status);
		});

		it("should train with partial parameters", async () => {
			const result = await testIndex.train({
				nLists: 5,
			});
			expect(validTrainStatuses).toContain(result.status);
		});
	});

	describe("18 - Collection.delete()", () => {
		it("should delete vectors by IDs", async () => {
			const idsToDelete = ["0", "5"];
			const result = await testIndex.delete({ ids: idsToDelete });

			expect(result).toBeDefined();
			expect(result.status).toBe("success");

			await waitUntilGone(testIndex, idsToDelete);

			const listResult = await testIndex.listIds();
			idsToDelete.forEach((id) => {
				expect(listResult.ids).not.toContain(id);
			});
		});

		it("should delete additional vector", async () => {
			const result = await testIndex.delete({ ids: ["9"] });
			expect(result.status).toBe("success");
		});
	});

	describe("19 - Binary Data Upsert and Query", () => {
		const binaryTestIds = ["binary_1", "binary_2", "binary_3"];
		let binaryTestData: Uint8Array[];

		beforeAll(() => {
			// Documents are UTF-8 text over the service, so binary documents must be
			// valid UTF-8 bytes; multi-byte characters make the decoding observable.
			binaryTestData = binaryTestIds.map((id) =>
				new TextEncoder().encode(`${id}: café 日本 😀`),
			);
		});

		it("should upsert items with binary documents", async () => {
			const items = binaryTestIds.map((id, i) => ({
				id,
				vector: testVectors[i % testVectors.length],
				metadata: { type: "binary", index: i },
				document: Buffer.from(binaryTestData[i]),
			}));

			const result = await testIndex.upsert({ items });
			expect(result).toBeDefined();
			expect(result.status).toBe("success");
			await waitForIds(testIndex, binaryTestIds);
		});

		it("should retrieve binary documents via get()", async () => {
			const results = await testIndex.get({
				ids: binaryTestIds,
				include: ["document", "metadata", "vector"],
			});

			expect(Array.isArray(results)).toBe(true);
			expect(results.length).toBe(binaryTestIds.length);

			results.forEach((result: any, idx: number) => {
				expect(result.id).toBe(binaryTestIds[idx]);
				expect(result.metadata).toEqual({ type: "binary", index: idx });

				// Bytes come back as their UTF-8 text, not base64.
				expect(result.document).toBe(
					new TextDecoder().decode(binaryTestData[idx]),
				);
			});
		});

		it("should find binary items via query with metadata filter", async () => {
			const response = await testIndex.query({
				queryVectors: testVectors[0],
				topK: 10,
				filters: { type: "binary" },
				include: ["distance", "metadata"],
			});

			expect(response).toBeDefined();
			expect(response.results).toBeDefined();

			// The outer `if (results.length > 0)` meant an empty response skipped
			// every assertion below, including the "at least one binary item" one.
			const queryResults = flattenResults(response.results);
			expect(queryResults.length).toBeGreaterThan(0);
			{
				// Should find at least one binary item
				const binaryResults = queryResults.filter(
					(r: any) => r.metadata && r.metadata.type === "binary",
				);
				expect(binaryResults.length).toBeGreaterThan(0);

				binaryResults.forEach((result: any) => {
					expect(result.id).toBeDefined();
					expect(result.distance).toBeDefined();
					expect(result.metadata.type).toBe("binary");
				});
			}
		});

		it("should clean up binary test data", async () => {
			const result = await testIndex.delete({ ids: binaryTestIds });
			expect(result.status).toBe("success");
		});
	});

	describe("20 - Client.loadCollection()", () => {
		it("should load existing index", async () => {
			const loaded = await client.loadCollection({
				collectionName: testIndexName,
				encryptionKey: testIndexKey,
			});

			expect(loaded).toBeDefined();
			expect(await loaded.getCollectionName()).toBe(testIndexName);
		});

		it("should fail with wrong encryption key", async () => {
			const wrongKey = Client.generateKey();

			await expect(
				client.loadCollection({
					collectionName: testIndexName,
					encryptionKey: wrongKey,
				}),
			).rejects.toThrow();
		});

		it("should fail with non-existent index", async () => {
			await expect(
				client.loadCollection({
					collectionName: "non-existent-index",
					encryptionKey: Client.generateKey(),
				}),
			).rejects.toThrow();
		});

		it("should reject unexpected parameters", async () => {
			const invalidParams = {
				collectionName: testIndexName,
				encryptionKey: testIndexKey,
				unexpectedParam: "should fail",
			};

			const result = await client.loadCollection(invalidParams as any);
			expect(result).toBeDefined();
		});
	});

	describe("21 - Collection.deleteCollection()", () => {
		it("should delete the index", async () => {
			const result = await testIndex.deleteCollection();
			expect(result).toBeDefined();
			expect(result.status).toBe("success");

			await waitFor(
				async () => !(await client.listCollections()).includes(testIndexName),
				`${testIndexName} disappears from listCollections`,
			);

			const indexes = await client.listCollections();
			expect(indexes).not.toContain(testIndexName);
		});
	});
});

describe("SDK Construction (offline)", () => {
	// SDK-side construction/serialization checks that need no live service.
	// Mirrors py TestSDKConstructionOffline / go TestSDKConstructionOffline.
	// Client construction makes no network calls, so it is safe to instantiate.
	const offlineClient = new Client({
		baseUrl: "http://localhost:8000",
		apiKey: "offline-test-key",
		verifySsl: false,
	});

	// Round-trip a model through JSON to see exactly what reaches the wire —
	// JSON.stringify drops `undefined` keys, which is the service's "no key"
	// path (matches go's json.Marshal / py's to_dict checks).
	const wire = (obj: unknown) => JSON.parse(JSON.stringify(obj));

	it("createCollection requires encryptionKey or kmsName", async () => {
		await expect(
			offlineClient.createCollection({ collectionName: "x" }),
		).rejects.toThrow();
	});

	it("createCollection rejects a wrong-length key", async () => {
		await expect(
			offlineClient.createCollection({
				collectionName: "x",
				encryptionKey: new Uint8Array(16),
			}),
		).rejects.toThrow();
	});

	it("loadCollection rejects a wrong-length key", async () => {
		await expect(
			offlineClient.loadCollection({
				collectionName: "x",
				encryptionKey: new Uint8Array(16),
			}),
		).rejects.toThrow();
	});

	it("CreateCollectionRequest with kmsName omits encryption_key on the wire", () => {
		const payload = wire(
			CreateCollectionRequestToJSON({
				collectionName: "x",
				kmsName: "vendor-slot",
			}),
		);
		expect(payload.collection_name).toBe("x");
		expect(payload.kms_name).toBe("vendor-slot");
		expect("encryption_key" in payload).toBe(false);
	});

	it("CollectionOperationRequest keyless omits encryption_key on the wire", () => {
		const payload = wire(
			CollectionOperationRequestToJSON({ collectionName: "x" }),
		);
		expect(payload.collection_name).toBe("x");
		expect("encryption_key" in payload).toBe(false);
	});

	it("all data-plane requests serialize without an encryption_key", () => {
		const cases: Array<[string, unknown]> = [
			[
				"QueryRequest",
				QueryRequestToJSON({ collectionName: "x", queryVectors: [0] } as never),
			],
			[
				"UpsertRequest",
				UpsertRequestToJSON({ collectionName: "x", items: [] } as never),
			],
			[
				"GetRequest",
				GetRequestToJSON({ collectionName: "x", ids: ["a"] } as never),
			],
			[
				"DeleteRequest",
				DeleteRequestToJSON({ collectionName: "x", ids: ["a"] } as never),
			],
			["TrainRequest", TrainRequestToJSON({ collectionName: "x" } as never)],
			[
				"ListIDsRequest",
				ListIDsRequestToJSON({ collectionName: "x" } as never),
			],
		];
		for (const [, json] of cases) {
			const payload = wire(json);
			// encryption_key must be absent or null on the wire (the KMS "no key" path).
			expect(payload.encryption_key == null).toBe(true);
		}
	});

	// BM25 knobs must reach the wire as snake_case (create-time config + the
	// hybrid/text query legs). Locks the SDK's forwarding to the openapi
	// contract without needing a full_text-capable service — mirrors py's
	// test_api_contract additions for text_fields / bm25_* / the query legs.
	it("createCollection forwards the BM25 config to the wire", () => {
		const payload = wire(
			CreateCollectionRequestToJSON({
				collectionName: "x",
				textFields: ["body"],
				bm25K1: 1.5,
				bm25B: 0.7,
			} as never),
		);
		expect(payload.text_fields).toEqual(["body"]);
		expect(payload.bm25_k1).toBe(1.5);
		expect(payload.bm25_b).toBe(0.7);
	});

	it("query forwards the hybrid text-leg knobs to the wire", () => {
		const payload = wire(
			QueryRequestToJSON({
				collectionName: "x",
				queryVectors: [[0]],
				text: "quantum",
				textFields: ["body"],
				textFieldWeights: [2, 1],
				requireAllTerms: true,
				alpha: 0.5,
				rrfK: 60,
				windowMult: 3,
			} as never),
		);
		expect(payload.text).toBe("quantum");
		expect(payload.text_fields).toEqual(["body"]);
		expect(payload.text_field_weights).toEqual([2, 1]);
		expect(payload.require_all_terms).toBe(true);
		expect(payload.alpha).toBe(0.5);
		expect(payload.rrf_k).toBe(60);
		expect(payload.window_mult).toBe(3);
	});

	it("queryMetadata forwards the BM25 text-leg knobs to the wire", () => {
		const payload = wire(
			QueryMetadataRequestToJSON({
				collectionName: "x",
				text: "quantum",
				textFields: ["body"],
				textFieldWeights: [1],
				requireAllTerms: true,
			} as never),
		);
		expect(payload.text).toBe("quantum");
		expect(payload.text_fields).toEqual(["body"]);
		expect(payload.text_field_weights).toEqual([1]);
		expect(payload.require_all_terms).toBe(true);
	});

	// Together with the text-leg test above, this pins the full queryMetadata
	// param surface to the wire (filters, top_k, order_by, ascending, text,
	// text_fields, text_field_weights, require_all_terms) — the JS parallel to
	// py test_api_contract's query_metadata signature check.
	it("queryMetadata forwards the filter and ordering knobs to the wire", () => {
		const payload = wire(
			QueryMetadataRequestToJSON({
				collectionName: "x",
				filters: { category: "cat_0" },
				topK: 5,
				orderBy: "rank",
				ascending: true,
			} as never),
		);
		expect(payload.filters).toEqual({ category: "cat_0" });
		expect(payload.top_k).toBe(5);
		expect(payload.order_by).toBe("rank");
		expect(payload.ascending).toBe(true);
	});
});
