import { DefaultApi } from "./apis/DefaultApi";
import { randomBytes, toHex } from "./bytes";
import { EncryptedIndex } from "./encryptedIndex";
import {
	CyborgDBValidationError,
	handleApiError,
	isDroppedConnectionError,
} from "./errors";
import { createInsecureFetch } from "./insecureFetch";
import type {
	CreateIndexRequest,
	CreateIndexRequestStoragePrecisionEnum,
	IndexInfoResponseModel,
	IndexOperationRequest,
	MetadataFieldPolicy,
} from "./models";
import { isNodeRuntime } from "./nodeInterop";
import { Configuration } from "./runtime";
import type { EmbeddingModel, HealthResponse, TrainingStatus } from "./types";

/**
 * CyborgDB TypeScript SDK
 * Provides an interface to interact with CyborgDB vector database service.
 *
 * The `apiKey` passed at construction is sent as the `X-API-Key` header on
 * every request and may be any of three kinds, depending on how the service
 * is deployed:
 *
 * - **Single service key** — the default; the one `CYBORGDB_API_KEY` the
 *   service was started with. Full access, no RBAC.
 * - **Root key** — when the service runs with `CYBORGDB_SERVICE_ROOT_KEY` set,
 *   RBAC is on. A client using the root key has admin access and can mint
 *   per-user keys via {@link EncryptedIndex.createUser}.
 * - **User key** (`cdbk_...`) — minted by `createUser` and scoped to one
 *   index with `read` / `write` permissions enforced cryptographically.
 *   A user client calls `loadIndex({ indexName })` with **no** `indexKey`
 *   (the service resolves it), then performs the data operations its
 *   permissions allow. User keys work only against KMS-backed indexes
 *   (the service must be able to resolve the index KEK server-side);
 *   SDK-supplied-KEK indexes have no server-side key to resolve for a
 *   user.
 */
/**
 * Reject a `baseUrl` that is not an http(s) URL. `new URL()` throws on
 * unparseable input and accepts other schemes, so both cases are checked.
 */
function assertValidBaseUrl(baseUrl: string): void {
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch (cause) {
		throw new CyborgDBValidationError(
			`Invalid baseUrl: ${JSON.stringify(baseUrl)} is not a valid URL`,
			{ cause },
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new CyborgDBValidationError(
			`Invalid baseUrl: ${JSON.stringify(baseUrl)} must use the http or https scheme`,
		);
	}
}

/**
 * POST endpoints safe to send twice (reads and upserts). Others —
 * create/train/delete/users — could re-execute on replay.
 */
const REPLAYABLE_POST_PATHS = [
	"/v1/vectors/upsert",
	"/v1/vectors/upsert_binary",
	"/v1/vectors/query",
	"/v1/vectors/query_binary",
	"/v1/vectors/query_metadata",
	"/v1/vectors/get",
	"/v1/vectors/list_ids",
	"/v1/vectors/num_vectors",
	"/v1/indexes/describe",
];

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
	return (
		init?.method ?? (input instanceof Request ? input.method : "GET")
	).toUpperCase();
}

function requestPathname(input: RequestInfo | URL): string | null {
	const href =
		typeof input === "string"
			? input
			: input instanceof URL
				? input.href
				: input.url;
	try {
		return new URL(href).pathname;
	} catch {
		return null;
	}
}

function isReplayableRequest(
	input: RequestInfo | URL,
	init?: RequestInit,
): boolean {
	const method = requestMethod(input, init);
	if (method === "GET" || method === "HEAD") return true;
	if (method !== "POST") return false;
	const pathname = requestPathname(input);
	return (
		pathname !== null &&
		REPLAYABLE_POST_PATHS.some((path) => pathname.endsWith(path))
	);
}

/**
 * The service dedups retried upserts by `Idempotency-Key`: a replay carrying
 * the first attempt's key shares that attempt's execution (or its recorded
 * response) instead of running the upsert again, so a replay can neither
 * double the server's work nor race a still-running first attempt. The other
 * replayable paths are reads, which need no key.
 */
const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

const IDEMPOTENT_POST_PATHS = [
	"/v1/vectors/upsert",
	"/v1/vectors/upsert_binary",
];

function isIdempotencyKeyedRequest(
	input: RequestInfo | URL,
	init?: RequestInit,
): boolean {
	if (requestMethod(input, init) !== "POST") return false;
	const pathname = requestPathname(input);
	return (
		pathname !== null &&
		IDEMPOTENT_POST_PATHS.some((path) => pathname.endsWith(path))
	);
}

/**
 * Attach a fresh Idempotency-Key, keeping one already set. Mutates `init`,
 * which a replay resends verbatim, so both attempts carry the same key. An
 * init without headers is left alone: `init.headers` replaces a `Request`'s
 * own headers wholesale, so adding them to a bare init could silently drop
 * the API key.
 */
function ensureIdempotencyKey(init: RequestInit): void {
	const headers = init.headers;
	if (typeof Headers !== "undefined" && headers instanceof Headers) {
		if (!headers.has(IDEMPOTENCY_KEY_HEADER)) {
			headers.set(IDEMPOTENCY_KEY_HEADER, toHex(randomBytes(16)));
		}
	} else if (Array.isArray(headers)) {
		if (!headers.some(([name]) => name.toLowerCase() === "idempotency-key")) {
			headers.push([IDEMPOTENCY_KEY_HEADER, toHex(randomBytes(16))]);
		}
	} else if (headers !== undefined) {
		const record = headers as Record<string, string>;
		const present = Object.keys(record).some(
			(name) => name.toLowerCase() === "idempotency-key",
		);
		if (!present) {
			record[IDEMPOTENCY_KEY_HEADER] = toHex(randomBytes(16));
		}
	}
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Exact-match loopback check, mirroring py's `{"localhost", "127.0.0.1", "::1"}`.
 * `URL.hostname` keeps the brackets on IPv6 literals, so they are stripped.
 */
function isLoopbackHost(baseUrl: string): boolean {
	const hostname = new URL(baseUrl).hostname.replace(/^\[(.*)\]$/, "$1");
	return LOOPBACK_HOSTS.has(hostname);
}

export class CyborgDB {
	private api: DefaultApi;

	/**
	 * Create a new CyborgDB client
	 * @param baseUrl Base URL of the CyborgDB service
	 * @param apiKey API key for authentication
	 * @param verifySsl Optional SSL verification setting. If not provided, auto-detects based on URL
	 */
	constructor({
		baseUrl,
		apiKey,
		verifySsl,
	}: {
		baseUrl: string;
		apiKey?: string;
		verifySsl?: boolean;
	}) {
		// Validate before anything else: an unusable baseUrl otherwise surfaces
		// as a confusing DNS or fetch error on the first call instead of here.
		assertValidBaseUrl(baseUrl);

		const isHttps = new URL(baseUrl).protocol === "https:";
		if (!isHttps) {
			verifySsl = false;
		}

		if (verifySsl === undefined) {
			if (isLoopbackHost(baseUrl)) {
				verifySsl = false;
				console.info(
					"SSL verification disabled for localhost (development mode)",
				);
			} else {
				verifySsl = true;
			}
		} else if (!verifySsl) {
			console.warn(
				"SSL verification is disabled. Not recommended for production.",
			);
		}

		// Configure fetch API based on environment and SSL settings
		let fetchApi: typeof fetch | undefined;

		// Browsers and Edge runtimes can't relax certificate checks at all
		// (security restriction), so only Node gets a custom fetch. Plain http
		// has no certificate to skip, so it keeps the default fetch.
		if (!verifySsl && isHttps && isNodeRuntime()) {
			let insecureFetch: Promise<typeof fetch | undefined> | undefined;
			fetchApi = async (url: RequestInfo | URL, init?: RequestInit) => {
				insecureFetch ??= createInsecureFetch().then((f) => {
					if (!f) {
						console.warn(
							"Could not configure SSL verification - using default fetch",
						);
					}
					return f;
				});
				const f = (await insecureFetch) ?? globalThis.fetch;
				return f(url, init);
			};

			console.warn("SSL verification disabled in Node.js environment");
		}

		// Replay a request once when a kept-alive connection dropped mid-request.
		// The server may still be executing the first attempt, so this is safe
		// only for idempotent operations (see REPLAYABLE_POST_PATHS); streaming
		// bodies can't be resent. Upserts additionally carry an Idempotency-Key
		// so the service can share one execution between the two attempts.
		const transport = fetchApi ?? globalThis.fetch.bind(globalThis);
		const replayOnDroppedConnection: typeof fetch = async (url, init) => {
			if (init && isIdempotencyKeyedRequest(url, init)) {
				ensureIdempotencyKey(init);
			}
			try {
				return await transport(url, init);
			} catch (error) {
				const bodyIsStream =
					typeof ReadableStream !== "undefined" &&
					init?.body instanceof ReadableStream;
				if (
					bodyIsStream ||
					!isReplayableRequest(url, init) ||
					!isDroppedConnectionError(error)
				) {
					throw error;
				}
				return transport(url, init);
			}
		};

		// Pre-read the body of non-2xx responses and stash it on the Response,
		// parsed when it is JSON and as text otherwise.  The generated runtime
		// throws a `ResponseError` whose `response.body` is a `ReadableStream`,
		// so `handleApiError` can't recover the server's `detail` synchronously
		// without this.
		const inner = replayOnDroppedConnection;
		fetchApi = async (url: RequestInfo | URL, init?: RequestInit) => {
			const res = await inner(url, init);
			if (!res.ok) {
				try {
					const text = await res.clone().text();
					let parsed: unknown = text !== "" ? text : undefined;
					try {
						parsed = JSON.parse(text);
					} catch {}
					(res as unknown as { parsedBody?: unknown }).parsedBody = parsed;
				} catch {
					// Unreadable body — leave parsedBody undefined and let
					// handleApiError fall back to its generic message.
				}
			}
			return res;
		};

		// Create configuration
		const config = new Configuration({
			basePath: baseUrl,
			apiKey: apiKey ? () => apiKey : undefined,
			fetchApi,
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				...(apiKey ? { "X-API-Key": apiKey } : {}),
			},
		});

		this.api = new DefaultApi(config);
	}

	/**
	 * List all available indexes
	 * @returns Promise with the list of index names
	 */
	async listIndexes(): Promise<string[]> {
		try {
			const response = await this.api.listIndexesV1IndexesListGet();
			return response.indexes || [];
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Validate an optional index key is exactly 32 bytes. No-op when undefined
	 * (KMS-managed indexes supply no key). Mirrors py's `_validate_index_key`
	 * and go's `keyBytesToHex` length check.
	 */
	private validateKeyLength(indexKey?: Uint8Array): void {
		if (indexKey !== undefined && indexKey.length !== 32) {
			throw new CyborgDBValidationError(
				`indexKey must be 32 bytes, got ${indexKey.length}`,
			);
		}
	}

	/**
	 * Create a new encrypted DiskIVF index
	 *
	 * Two key-management modes — pass exactly one of `indexKey` / `kmsName`:
	 *   - SDK-managed (legacy): pass `indexKey`, omit `kmsName`. The SDK
	 *     supplies the 32-byte key directly; the service records this as
	 *     `provider: none`.
	 *   - KMS-managed: pass `kmsName` (referencing a registry entry), omit
	 *     `indexKey`. The service generates and wraps the KEK internally; the
	 *     SDK never holds a key.
	 *
	 * At least one of `indexKey` / `kmsName` is required. Supplying both is
	 * rejected by the service with a 400 (the named slot already determines
	 * the key source); `none` is not a registry slot you reference by name.
	 *
	 * @param indexName Name of the index
	 * @param indexKey 32-byte encryption key (required unless `kmsName` references a real KMS provider)
	 * @param kmsName Optional name of a `kms.registry` entry in the service config
	 * @param dimension Vector dimensionality (auto-detected from the first upsert if omitted)
	 * @param metric Distance metric for the index (optional)
	 * @param embeddingModel Optional name of embedding model
	 * @param storagePrecision Optional on-disk rerank-vector precision. `'float32'`
	 *   (default) or `'float16'` (half the storage), or a TurboQuant tier
	 *   `'tq12'` / `'tq8'` / `'tq6'` / `'tq4'` (12/8/6/4 bits per dim) that trades
	 *   storage for a small recall/latency cost. `'tq4'` requires the cosine
	 *   metric. Chosen at create time and immutable.
	 * @param metadataSchema Optional per-field metadata indexing policy, fixed at
	 *   create time: `{ title: { filterable: true, pattern: true } }`. Fields left
	 *   out are filterable (opt-out posture); `pattern` requires `filterable` and
	 *   builds the regex dictionary that `$regex`/`$contains` need. On `query()`
	 *   this only decides how a filter resolves; `queryMetadata()` enforces it.
	 *
	 *   A third policy, `full_text`, routes the field's string value through the
	 *   BM25 analyzer instead of exact-match indexing, making it searchable by
	 *   `queryMetadata({ text })` and hybrid `query({ text })`. `full_text: true`
	 *   implies `filterable: false` and is incompatible with `pattern: true`:
	 *   `{ body: { fullText: true } }`.
	 * @param textFields Shorthand for marking fields `full_text: true` in
	 *   `metadataSchema`. A field listed here is analyzed by BM25 and becomes
	 *   searchable by `query({ text })` / `queryMetadata({ text })`.
	 * @param bm25K1 BM25 term-frequency saturation (default 1.2). Requires at
	 *   least one full-text field.
	 * @param bm25B BM25 length-normalization strength (default 0.75). Requires at
	 *   least one full-text field. BM25 search is opt-in and derived — an index
	 *   with no full-text field writes no BM25 config at all.
	 * @returns Promise with the created index
	 */
	async createIndex({
		indexName,
		indexKey,
		kmsName,
		dimension,
		metric,
		embeddingModel,
		storagePrecision,
		metadataSchema,
		textFields,
		bm25K1,
		bm25B,
	}: {
		indexName: string;
		indexKey?: Uint8Array;
		kmsName?: string;
		dimension?: number;
		metric?: "euclidean" | "squared_euclidean" | "cosine";
		embeddingModel?: string;
		storagePrecision?: "float32" | "float16" | "tq12" | "tq8" | "tq6" | "tq4";
		metadataSchema?: { [field: string]: MetadataFieldPolicy };
		textFields?: string[];
		bm25K1?: number;
		bm25B?: number;
	}) {
		// Local guard mirrored from the py/go SDKs: at least one of the two.
		if (indexKey === undefined && kmsName === undefined) {
			throw new CyborgDBValidationError(
				"createIndex requires indexKey, kmsName, or both",
			);
		}
		// Validate the key only when present (still must be 32 bytes).
		this.validateKeyLength(indexKey);

		try {
			const keyHex = indexKey ? toHex(indexKey) : undefined;

			const createRequest: CreateIndexRequest = {
				indexName: indexName,
				dimension: dimension,
				embeddingModel: embeddingModel,
				metric: metric,
				storagePrecision: storagePrecision as
					| CreateIndexRequestStoragePrecisionEnum
					| undefined,
				...(keyHex !== undefined && { indexKey: keyHex }),
				...(kmsName !== undefined && { kmsName }),
				...(metadataSchema !== undefined && { metadataSchema }),
				...(textFields !== undefined && { textFields }),
				...(bm25K1 !== undefined && { bm25K1 }),
				...(bm25B !== undefined && { bm25B }),
			};

			await this.api.createIndexV1IndexesCreatePost({
				createIndexRequest: createRequest,
			});
			return new EncryptedIndex(indexName, indexKey, this.api);
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Retrieve detailed information about an existing index
	 *
	 * This is a low-level method used internally by other operations. It fetches
	 * comprehensive index metadata including configuration, training status, and
	 * operational parameters.
	 *
	 * **Information Retrieved:**
	 * - Index name and type (disk_ivf)
	 * - Current training status (trained/untrained)
	 * - Index configuration (dimensions, metrics, clustering parameters)
	 * - Vector count and other operational statistics
	 *
	 * **Security Note:**
	 * Requires the correct encryption key - invalid keys will result in authentication errors.
	 * The key must be the same 32-byte key used when the index was created.
	 *
	 * **Usage Examples:**
	 * ```typescript
	 * // Typically used internally, but can be called directly
	 * const indexInfo = await client.describeIndex("my-index", indexKey);
	 * console.log(`Is trained: ${indexInfo.isTrained}`);
	 * console.log(`Dimensions: ${indexInfo.dimension}`);
	 * ```
	 *
	 * @param indexName Name of the index to describe
	 * @param indexKey 32-byte encryption key (omit for fully-KMS-managed indexes)
	 * @returns Promise resolving to complete index information and metadata
	 * @throws Error if index doesn't exist, key is invalid, or server unreachable
	 * @private Internal method - consider using loadIndex() for public access
	 */
	private async describeIndex(
		indexName: string,
		indexKey?: Uint8Array,
	): Promise<IndexInfoResponseModel> {
		try {
			// Convert binary key to hex string format expected by API. Omit it
			// entirely for fully-KMS-managed indexes (server resolves the KEK).
			const keyHex = indexKey ? toHex(indexKey) : undefined;

			// Prepare request with index identifier and (optional) authentication key
			const request: IndexOperationRequest = {
				indexName: indexName,
				...(keyHex !== undefined && { indexKey: keyHex }),
			};

			// Make API call to retrieve comprehensive index information
			const apiResponse = await this.api.getIndexInfoV1IndexesDescribePost({
				indexOperationRequest: request,
			});

			// Extract and return the structured response
			return apiResponse;
		} catch (error: unknown) {
			handleApiError(error, { indexName });
		}
	}

	/**
	 * Generate a cryptographically secure 32-byte encryption key
	 *
	 * Creates a random 32-byte (256-bit) key suitable for index encryption.
	 * Each key is unique and provides strong security for your vector data.
	 *
	 * @returns Uint8Array containing 32 cryptographically secure random bytes
	 * @throws If the host provides no Web Crypto implementation
	 */
	generateKey(): Uint8Array {
		// 32 bytes of cryptographically secure random data, from the host's
		// Web Crypto implementation (Node, browser, or Edge runtime alike).
		return randomBytes(32);
	}

	/**
	 * Static method to generate a cryptographically secure 32-byte encryption key
	 *
	 * Creates a random 32-byte (256-bit) key suitable for index encryption.
	 * Each key is unique and provides strong security for your vector data.
	 *
	 * @returns Uint8Array containing 32 cryptographically secure random bytes
	 * @throws If the host provides no Web Crypto implementation
	 */
	static generateKey(): Uint8Array {
		// 32 bytes of cryptographically secure random data, from the host's
		// Web Crypto implementation (Node, browser, or Edge runtime alike).
		return randomBytes(32);
	}

	/**
	 * Load and connect to an existing encrypted index
	 *
	 * Establishes a connection to a previously created index using its name and
	 * (optionally) its encryption key. For fully-KMS-managed indexes the service
	 * resolves the KEK from its own cache, so `indexKey` is optional. For legacy
	 * (SDK-managed) indexes and `provider: none` KMS slots, `indexKey` is required.
	 *
	 * @param indexName Name of the existing index to load
	 * @param indexKey 32-byte encryption key (omit for fully-KMS-managed indexes)
	 * @returns Promise resolving to EncryptedIndex instance ready for vector operations
	 * @throws Error if index doesn't exist, key is incorrect, or connection fails
	 */
	async loadIndex({
		indexName,
		indexKey,
	}: {
		indexName: string;
		indexKey?: Uint8Array;
	}): Promise<EncryptedIndex> {
		// Validate the key only when present (KMS-backed indexes supply none).
		this.validateKeyLength(indexKey);
		// Validate that the index exists and the key is correct
		const response = await this.describeIndex(indexName, indexKey);
		return new EncryptedIndex(response.indexName, indexKey, this.api);
	}

	/**
	 * Which indexes are training or queued to train, and the vector count an
	 * index must reach before its first training.
	 * @returns Promise with the training status
	 */
	async getTrainingStatus(): Promise<TrainingStatus> {
		try {
			const response =
				await this.api.getTrainingStatusV1IndexesTrainingStatusGet();
			// The service also reports its worker and queue internals; those
			// stay out of the public API.
			return {
				trainingIndexes: [...(response.trainingIndexes ?? [])],
				retrainThreshold: response.retrainThreshold,
			};
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * The embedding models the service can embed with, in service order.
	 * @returns Promise with one entry per model
	 */
	async listEmbeddingModels(): Promise<EmbeddingModel[]> {
		try {
			const response = await this.api.listEmbeddingModelsV1EmbeddingModelsGet();
			return (response.models ?? []).map(
				({ name, revision, dimension, maxSeqLength, normalize }) => ({
					name,
					revision,
					dimension,
					maxSeqLength,
					normalize,
				}),
			);
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Check the health of the server
	 * @returns Promise with the health status
	 */
	async getHealth(): Promise<HealthResponse> {
		try {
			const response = await this.api.healthCheckV1HealthGet();
			return response as HealthResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}
}
