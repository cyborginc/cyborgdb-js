/**
 * Conformance tests for the typed error taxonomy
 *
 * The expected shape is written out below rather than read from the canonical
 * taxonomy file — the SDK repos are public and that file is not, so a test that
 * reached for it would skip in CI and enforce nothing. The Python and Go suites
 * carry the same table; the three are reviewed together when it changes.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CyborgDB } from "../client";
import type { Collection } from "../encryptedIndex";
import {
	CyborgDBAuthenticationError,
	CyborgDBConflictError,
	CyborgDBError,
	CyborgDBNotFoundError,
	CyborgDBRateLimitError,
	CyborgDBServiceError,
	CyborgDBTransportError,
	CyborgDBValidationError,
	handleApiError,
} from "../errors";
import { FetchError } from "../runtime";

/** status -> [class, retryable]. */
const TAXONOMY: Array<[number, typeof CyborgDBError, boolean]> = [
	[400, CyborgDBValidationError, false],
	[422, CyborgDBValidationError, false],
	[401, CyborgDBAuthenticationError, false],
	[403, CyborgDBAuthenticationError, false],
	[404, CyborgDBNotFoundError, false],
	[409, CyborgDBConflictError, false],
	[429, CyborgDBRateLimitError, true],
	[500, CyborgDBServiceError, true],
	[502, CyborgDBServiceError, true],
	[503, CyborgDBServiceError, true],
	[504, CyborgDBServiceError, true],
];

/** A server that answers every request with one status and a FastAPI body. */
async function serverReturning(
	status: number,
	body: unknown = { detail: "synthetic failure" },
): Promise<{ url: string; close: () => Promise<void> }> {
	const server: Server = createServer((_req, res) => {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"X-Request-Id": "req-abc123",
		};
		if (status === 429) headers["Retry-After"] = "2.5";
		res.writeHead(status, headers);
		res.end(typeof body === "string" ? body : JSON.stringify(body));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function errorFromStatus(
	status: number,
	body?: unknown,
): Promise<unknown> {
	const { url, close } = await serverReturning(status, body);
	try {
		const client = new CyborgDB({ baseUrl: url, apiKey: "test-key" });
		await client.listCollections();
		throw new Error(`HTTP ${status}: expected a rejection, got success`);
	} catch (err) {
		return err;
	} finally {
		await close();
	}
}

describe("status mapping", () => {
	it.each(TAXONOMY)(
		"maps HTTP %i to the class the taxonomy names",
		async (status, expected, retryable) => {
			const err = await errorFromStatus(status);
			expect(err).toBeInstanceOf(expected);
			expect((err as CyborgDBError).retryable).toBe(retryable);
			expect((err as CyborgDBError).statusCode).toBe(status);
		},
	);
});

describe("typed errors", () => {
	it("populates statusCode, requestId and detail", async () => {
		const err = await errorFromStatus(503);
		expect(err).toBeInstanceOf(CyborgDBServiceError);
		const typed = err as CyborgDBServiceError;
		expect(typed.statusCode).toBe(503);
		expect(typed.requestId).toBe("req-abc123");
		expect(typed.detail).toBe("synthetic failure");
		expect(typed.retryable).toBe(true);
		expect(typed).toBeInstanceOf(CyborgDBError);
	});

	it("parses Retry-After on a 429", async () => {
		const err = await errorFromStatus(429);
		expect(err).toBeInstanceOf(CyborgDBRateLimitError);
		expect((err as CyborgDBRateLimitError).retryAfter).toBe(2.5);
	});

	it("preserves the cause chain", async () => {
		const err = await errorFromStatus(500);
		expect((err as CyborgDBError).cause).toBeDefined();
	});

	it.each([405, 413, 418])(
		"throws the base CyborgDBError for unmapped HTTP %i",
		async (status) => {
			const err = await errorFromStatus(status);
			expect(err).toBeInstanceOf(CyborgDBError);
			expect(err?.constructor).toBe(CyborgDBError);
			const typed = err as CyborgDBError;
			expect(typed.statusCode).toBe(status);
			expect(typed.detail).toBe("synthetic failure");
			expect(typed.requestId).toBe("req-abc123");
			expect(typed.retryable).toBe(false);
		},
	);

	it("throws CyborgDBTransportError when nothing answers", async () => {
		const { url, close } = await serverReturning(200);
		await close(); // nothing is listening now
		const client = new CyborgDB({ baseUrl: url, apiKey: "test-key" });
		await expect(client.listCollections()).rejects.toBeInstanceOf(
			CyborgDBTransportError,
		);
	});

	it("names the reason when localhost refuses the connection", async () => {
		const { url, close } = await serverReturning(200);
		await close();
		const port = new URL(url).port;
		const client = new CyborgDB({
			baseUrl: `http://localhost:${port}`,
			apiKey: "test-key",
		});
		const err = await client.listCollections().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CyborgDBTransportError);
		expect((err as Error).message).toMatch(/ECONNREFUSED/);
	});

	it("describes a multi-address failure from its inner errors", () => {
		// What Node raises when every address `localhost` resolves to refuses.
		const aggregate = Object.assign(
			new AggregateError(
				[
					new Error("connect ECONNREFUSED ::1:9"),
					new Error("connect ECONNREFUSED 127.0.0.1:9"),
				],
				"",
			),
			{ code: "ECONNREFUSED" },
		);
		const fetchError = new FetchError(
			new TypeError("fetch failed", { cause: aggregate }),
			"The request failed and the interceptors did not return an alternative response",
		);
		const err = (() => {
			try {
				handleApiError(fetchError);
			} catch (e) {
				return e;
			}
		})();
		expect(err).toBeInstanceOf(CyborgDBTransportError);
		expect((err as Error).message).toBe(
			"Network request failed: connect ECONNREFUSED ::1:9; connect ECONNREFUSED 127.0.0.1:9",
		);
	});

	// Built in this realm on purpose. A real rejection from Jest's global
	// fetch comes from another realm, skips the runtime's FetchError wrapping,
	// and so passes the test above even when unwrapping is broken.
	it("unwraps the runtime's FetchError into CyborgDBTransportError", () => {
		const socketError = Object.assign(
			new Error("connect ECONNREFUSED 127.0.0.1:1"),
			{ code: "ECONNREFUSED" },
		);
		const fetchError = new FetchError(
			new TypeError("fetch failed", { cause: socketError }),
			"The request failed and the interceptors did not return an alternative response",
		);
		let err: unknown;
		try {
			handleApiError(fetchError);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(CyborgDBTransportError);
		const typed = err as CyborgDBTransportError;
		expect(typed.message).toBe(
			"Network request failed: connect ECONNREFUSED 127.0.0.1:1",
		);
		expect(typed.statusCode).toBeNull();
		expect(typed.retryable).toBe(true);
		expect(typed.cause).toBe(fetchError);
	});
});

describe("error kinds", () => {
	it.each([
		[401, "wrong_key", CyborgDBAuthenticationError],
		[401, "unauthenticated", CyborgDBAuthenticationError],
		[403, "quota_exceeded", CyborgDBAuthenticationError],
		[403, "permission_denied", CyborgDBAuthenticationError],
		[400, "failed_precondition", CyborgDBValidationError],
		[500, "data_loss", CyborgDBServiceError],
	] as Array<[number, string, typeof CyborgDBError]>)(
		"carries the service's kind on HTTP %i (%s)",
		async (status, kind, expected) => {
			const err = await errorFromStatus(status, {
				detail: "synthetic failure",
				kind,
			});
			expect(err).toBeInstanceOf(expected);
			expect((err as CyborgDBError).kind).toBe(kind);
		},
	);

	it("passes an unknown kind through", async () => {
		const err = await errorFromStatus(400, {
			detail: "synthetic failure",
			kind: "some_new_kind",
		});
		expect(err).toBeInstanceOf(CyborgDBValidationError);
		expect((err as CyborgDBError).kind).toBe("some_new_kind");
	});

	it.each([
		[400, "invalid_argument"],
		[401, "unauthenticated"],
		[403, "permission_denied"],
		[404, "not_found"],
		[405, "invalid_argument"],
		[409, "already_exists"],
		[422, "invalid_argument"],
		[429, "rate_limited"],
		[500, "internal"],
		[503, "unavailable"],
	])("falls back to the status for HTTP %i (%s)", async (status, kind) => {
		const err = await errorFromStatus(status);
		expect((err as CyborgDBError).kind).toBe(kind);
	});

	it("derives the kind when the body is not JSON", async () => {
		const err = await errorFromStatus(503, "Service Unavailable");
		expect((err as CyborgDBError).kind).toBe("unavailable");
		expect((err as CyborgDBError).detail).toBe("Service Unavailable");
	});

	it("carries the service's per-field rejections", async () => {
		const fieldErrors = [
			{
				field: "body.items.0.vector",
				message: "Field required",
				type: "missing",
			},
		];
		const err = await errorFromStatus(422, {
			detail: "synthetic failure",
			kind: "invalid_argument",
			errors: fieldErrors,
		});
		expect((err as CyborgDBError).errors).toEqual(fieldErrors);
	});

	it("leaves errors empty when there are no field rejections", async () => {
		const err = await errorFromStatus(404, {
			detail: "synthetic failure",
			kind: "not_found",
		});
		expect((err as CyborgDBError).errors).toEqual([]);
	});

	it("defaults client-side validation errors to invalid_argument", () => {
		const err = new CyborgDBValidationError("bad");
		expect(err.kind).toBe("invalid_argument");
		expect(err.errors).toEqual([]);
	});

	it("defaults transport errors to transport", async () => {
		const { url, close } = await serverReturning(200);
		await close(); // nothing is listening now
		const client = new CyborgDB({ baseUrl: url, apiKey: "test-key" });
		const err = await client.listCollections().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CyborgDBTransportError);
		expect((err as CyborgDBError).kind).toBe("transport");
		expect((err as CyborgDBError).errors).toEqual([]);
	});
});

// describeIndex classifies the error first; loadCollection must not re-wrap it.
describe("loadCollection", () => {
	async function loadIndexError(status: number): Promise<unknown> {
		const { url, close } = await serverReturning(status);
		try {
			const client = new CyborgDB({ baseUrl: url, apiKey: "test-key" });
			await client.loadCollection({
				collectionName: "missing",
				encryptionKey: new Uint8Array(32),
			});
			throw new Error(`HTTP ${status}: expected a rejection, got success`);
		} catch (err) {
			return err;
		} finally {
			await close();
		}
	}

	it.each(TAXONOMY)("keeps HTTP %i typed", async (status, expected) => {
		const err = await loadIndexError(status);
		expect(err).toBeInstanceOf(expected);
		const typed = err as CyborgDBError;
		expect(typed.statusCode).toBe(status);
		expect(typed.detail).toBe("synthetic failure");
		expect(typed.collectionName).toBe("missing");
	});

	it("keeps a transport failure typed", async () => {
		const { url, close } = await serverReturning(200);
		await close();
		const client = new CyborgDB({ baseUrl: url, apiKey: "test-key" });
		await expect(
			client.loadCollection({
				collectionName: "missing",
				encryptionKey: new Uint8Array(32),
			}),
		).rejects.toBeInstanceOf(CyborgDBTransportError);
	});
});

describe("handleApiError", () => {
	it("rethrows an already-typed error unchanged", () => {
		const original = new CyborgDBNotFoundError("404 - gone", {
			statusCode: 404,
		});
		expect(() => handleApiError(original)).toThrow(original);
	});
});

// Checks that run before any request: typed as CyborgDBValidationError with
// the original message (not re-wrapped as "HTTP error Unknown: ..."), and
// nothing but the loadCollection describe reaches the server.
describe("pre-flight argument checks", () => {
	let url: string;
	let close: () => Promise<void>;
	const paths: string[] = [];

	beforeAll(async () => {
		const server: Server = createServer((req, res) => {
			paths.push(req.url ?? "");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ collection_name: "idx", dimension: 2 }));
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	});

	afterAll(async () => {
		await close();
	});

	const load = () =>
		new CyborgDB({ baseUrl: url, apiKey: "k" }).loadCollection({
			collectionName: "idx",
			encryptionKey: new Uint8Array(32),
		});

	const cases: Array<[string, (index: Collection) => Promise<unknown>]> = [
		[
			"upsert with mismatched ids and vectors",
			(i) => i.upsert({ ids: ["a", "b"], vectors: [[0.1, 0.2]] }),
		],
		[
			"upsert item without vector or document",
			(i) => i.upsert({ items: [{ id: "a" }] }),
		],
		[
			"upsert document of an unsupported type",
			(i) =>
				i.upsert({
					items: [{ id: "a", vector: [0.1, 0.2], document: 42 as never }],
				}),
		],
		[
			"upsert Float32Array without ids",
			(i) => i.upsert({ vectors: new Float32Array(2) } as never),
		],
		["query with nothing to search", (i) => i.query({})],
		[
			"query Float32Array without dimension",
			(i) => i.query({ queryVectors: new Float32Array(2) }),
		],
		[
			"queryMetadata orderBy with two keys",
			(i) => i.queryMetadata({ orderBy: { a: 1, b: -1 } }),
		],
	];

	it.each(cases)("%s", async (_label, call) => {
		const index = await load();
		paths.length = 0;
		const err = await call(index).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CyborgDBValidationError);
		const typed = err as CyborgDBValidationError;
		expect(typed.statusCode).toBeNull();
		expect(typed.message).not.toMatch(/^HTTP error/);
		expect(paths).toEqual([]);
	});

	it.each([
		[
			"createCollection without encryptionKey or kmsName",
			(c: CyborgDB) => c.createCollection({ collectionName: "idx" }),
		],
		[
			"loadCollection with a short key",
			(c: CyborgDB) =>
				c.loadCollection({
					collectionName: "idx",
					encryptionKey: new Uint8Array(3),
				}),
		],
	])("%s", async (_label, call) => {
		paths.length = 0;
		const err = await call(new CyborgDB({ baseUrl: url, apiKey: "k" })).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(CyborgDBValidationError);
		expect(paths).toEqual([]);
	});
});

describe("baseUrl validation", () => {
	it.each([
		["empty", ""],
		["not a url", "not-a-url"],
		["wrong scheme", "ftp://example.com"],
	])("rejects %s synchronously", (_name, baseUrl) => {
		expect(() => new CyborgDB({ baseUrl, apiKey: "k" })).toThrow(
			CyborgDBValidationError,
		);
	});

	it("reports statusCode null for a pre-flight failure", () => {
		try {
			new CyborgDB({ baseUrl: "not-a-url", apiKey: "k" });
			throw new Error("expected a throw");
		} catch (err) {
			expect((err as CyborgDBValidationError).statusCode).toBeNull();
		}
	});

	it.each([
		"http://localhost:8080",
		"https://api.example.com",
		"http://127.0.0.1:7000",
	])("accepts %s", (baseUrl) => {
		expect(() => new CyborgDB({ baseUrl, apiKey: "k" })).not.toThrow();
	});
});
