import { randomBytes, toHex } from "./bytes";
import { renamed, warnDeprecated } from "./deprecation";
import { Collection } from "./encryptedIndex";
import {
	CyborgDBValidationError,
	handleApiError,
	isDroppedConnectionError,
} from "./errors";
import { createInsecureFetch } from "./insecureFetch";
import type {
	CollectionInfo,
	CollectionOperationRequest,
	CreateCollectionRequest,
	CreateCollectionRequestStoragePrecisionEnum,
	MetadataFieldPolicy,
} from "./models";
import { isNodeRuntime } from "./nodeInterop";
import { Configuration } from "./runtime";
import { createServiceApis, type ServiceApis } from "./serviceApis";
import type { EmbeddingModel, HealthResponse, TrainingStatus } from "./types";

/**
 * Everything `createCollection` takes besides the name and key. See
 * {@link CyborgDB.createCollection} for what each setting does.
 */
export interface CollectionSettings {
	kmsName?: string;
	dimension?: number;
	metric?: "euclidean" | "squared_euclidean" | "cosine";
	embeddingModel?: string;
	storagePrecision?: "float32" | "float16" | "tq12" | "tq8" | "tq6" | "tq4";
	metadataSchema?: { [field: string]: MetadataFieldPolicy };
	textFields?: string[];
	bm25K1?: number;
	bm25B?: number;
}

/**
 * CyborgDB TypeScript SDK
 * Provides an interface to interact with CyborgDB vector database service.
 *
 * The `apiKey` passed at construction is sent as the `X-API-Key` header on
 * every request. What it must be depends on how the service is deployed:
 *
 * - **No authentication** — the default, when the service runs without
 *   `CYBORGDB_ROOT_API_KEY`. Every request is accepted, so `apiKey` can be
 *   omitted.
 * - **Root key** — when the service runs with `CYBORGDB_ROOT_API_KEY` set,
 *   every request needs a key. The root key has admin access and can mint
 *   per-user keys via {@link Collection.createUser}.
 * - **User key** (`cdbk_...`) — minted by `createUser` and scoped to one
 *   collection with `read` / `write` permissions enforced
 *   cryptographically. A user client calls
 *   `loadCollection({ collectionName })` with **no** `encryptionKey` (the
 *   service resolves it), then performs the data operations its permissions
 *   allow. This holds for KMS-backed collections and for collections created
 *   with an `encryptionKey` alike: `createUser` wraps the collection's key for
 *   the user, so the user never holds it.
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
	"/v1/collections/describe",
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
 * The service dedups retried upserts by `Idempotency-Key`: a replay with the
 * first attempt's key shares its execution instead of re-running the upsert.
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
 * which a replay resends verbatim, so both attempts share the key. A bare
 * init is left alone — setting `init.headers` would mask a `Request`'s own.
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
	private api: ServiceApis;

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
		// bodies can't be resent.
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
		//
		// Redirects are never followed. Fetch drops only `Authorization` on a
		// cross-origin redirect, so X-API-Key, X-Encryption-Key and (on a
		// 307/308) an `encryption_key` body would reach wherever it points. The service never
		// redirects its API, so a 3xx means the base URL or something in front
		// of the service is misconfigured; it is raised as an error naming the
		// target. cyborgdb-py and cyborgdb-go refuse redirects the same way.
		const inner = replayOnDroppedConnection;
		fetchApi = async (url: RequestInfo | URL, init?: RequestInit) => {
			const res = await inner(url, { ...init, redirect: "manual" });
			if (
				res.type === "opaqueredirect" ||
				(res.status >= 300 && res.status < 400)
			) {
				// Browsers hide an opaque redirect's status and Location.
				const target = res.headers.get("location") ?? "another URL";
				(res as unknown as { parsedBody?: unknown }).parsedBody =
					`refusing to follow a redirect to ${target}: check the client's base URL`;
				// Nothing reads a refused redirect's body, and undici holds the
				// connection until the body is consumed or cancelled. Go's
				// net/http closes it and py's clients read it, the same release.
				try {
					await res.body?.cancel();
				} catch {
					// Already closed or errored: nothing left to release.
				}
				return res;
			}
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

		this.api = createServiceApis(config);
	}

	/**
	 * List all available collections
	 * @returns Promise with the list of collection names
	 */
	async listCollections(): Promise<string[]> {
		try {
			const response = await this.api.collections.listCollections();
			return response.collections || [];
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/** @deprecated Use {@link listCollections}. */
	async listIndexes(): Promise<string[]> {
		warnDeprecated("listIndexes()", "listCollections()");
		return this.listCollections();
	}

	/**
	 * Validate an optional encryption key is exactly 32 bytes. No-op when
	 * undefined (KMS-backed collections supply no key). Mirrors py's
	 * `validate_encryption_key` and go's `keyBytesToHex` length check.
	 */
	private validateKeyLength(encryptionKey?: Uint8Array): void {
		if (encryptionKey !== undefined && encryptionKey.length !== 32) {
			throw new CyborgDBValidationError(
				`encryptionKey must be 32 bytes, got ${encryptionKey.length}`,
			);
		}
	}

	/**
	 * Create a new encrypted collection (a DiskIVF index)
	 *
	 * Two key-management modes — pass exactly one of `encryptionKey` / `kmsName`:
	 *   - SDK-managed: pass `encryptionKey`, omit `kmsName`. The SDK supplies
	 *     the 32-byte key directly; the service records this as
	 *     `provider: none`.
	 *   - KMS-managed: pass `kmsName` (referencing a registry entry), omit
	 *     `encryptionKey`. The service generates and wraps the key internally;
	 *     the SDK never holds a key.
	 *
	 * At least one of `encryptionKey` / `kmsName` is required. Supplying both
	 * is rejected by the service with a 400 (the named slot already determines
	 * the key source); `none` is not a registry slot you reference by name.
	 *
	 * @param collectionName Name of the collection
	 * @param encryptionKey 32-byte encryption key (required unless `kmsName` references a real KMS provider)
	 * @param indexKey Deprecated name for `encryptionKey`; passing both throws
	 * @param kmsName Optional name of a `kms.registry` entry in the service config
	 * @param dimension Vector dimensionality (auto-detected from the first upsert if omitted)
	 * @param metric Distance metric for the collection (optional)
	 * @param embeddingModel Optional name of embedding model
	 * @param storagePrecision Optional on-disk rerank-vector precision. `'float32'`
	 *   (default) or `'float16'` (half the storage), or a TurboQuant tier
	 *   `'tq12'` / `'tq8'` / `'tq6'` / `'tq4'` (12/8/6/4 bits per dim) that trades
	 *   storage for a small recall/latency cost. Every tier works with every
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
	 *   least one full-text field. BM25 search is opt-in and derived — a
	 *   collection with no full-text field writes no BM25 config at all.
	 * @returns Promise with the created collection
	 */
	async createCollection({
		collectionName,
		encryptionKey: newKey,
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
		collectionName: string;
		encryptionKey?: Uint8Array;
		/** @deprecated Use `encryptionKey`. */
		indexKey?: Uint8Array;
	} & CollectionSettings): Promise<Collection> {
		const encryptionKey = renamed(
			"encryptionKey",
			newKey,
			"indexKey",
			indexKey,
		);
		// Local guard mirrored from the py/go SDKs: one of the two must be set.
		// Both set is forwarded, and the service rejects it.
		if (encryptionKey === undefined && kmsName === undefined) {
			throw new CyborgDBValidationError(
				"createCollection requires exactly one of encryptionKey or kmsName",
			);
		}
		// Validate the key only when present (still must be 32 bytes).
		this.validateKeyLength(encryptionKey);

		try {
			const keyHex = encryptionKey ? toHex(encryptionKey) : undefined;

			const createRequest: CreateCollectionRequest = {
				collectionName,
				dimension: dimension,
				embeddingModel: embeddingModel,
				metric: metric,
				storagePrecision: storagePrecision as
					| CreateCollectionRequestStoragePrecisionEnum
					| undefined,
				...(keyHex !== undefined && { encryptionKey: keyHex }),
				...(kmsName !== undefined && { kmsName }),
				...(metadataSchema !== undefined && { metadataSchema }),
				...(textFields !== undefined && { textFields }),
				...(bm25K1 !== undefined && { bm25K1 }),
				...(bm25B !== undefined && { bm25B }),
			};

			await this.api.collections.createCollection({
				createCollectionRequest: createRequest,
			});
			return new Collection(collectionName, encryptionKey, this.api);
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * @deprecated Use {@link createCollection}, which takes the same options
	 * with `collectionName` and `encryptionKey` in place of `indexName` and
	 * `indexKey`.
	 */
	async createIndex({
		indexName,
		indexKey,
		...settings
	}: {
		indexName: string;
		indexKey?: Uint8Array;
	} & CollectionSettings): Promise<Collection> {
		warnDeprecated("createIndex()", "createCollection()");
		return this.createCollection({
			...settings,
			collectionName: indexName,
			encryptionKey: indexKey,
		});
	}

	/**
	 * Describe a collection, checking that it exists and that the key opens it.
	 * `encryptionKey` is omitted for a KMS-backed collection.
	 */
	private async describeCollection(
		collectionName: string,
		encryptionKey?: Uint8Array,
	): Promise<CollectionInfo> {
		try {
			// Omit the key entirely for a KMS-backed collection (the service
			// resolves it).
			const keyHex = encryptionKey ? toHex(encryptionKey) : undefined;
			const request: CollectionOperationRequest = {
				collectionName,
				...(keyHex !== undefined && { encryptionKey: keyHex }),
			};
			return await this.api.collections.describeCollection({
				collectionOperationRequest: request,
			});
		} catch (error: unknown) {
			handleApiError(error, { collectionName });
		}
	}

	/**
	 * Generate a cryptographically secure 32-byte encryption key
	 *
	 * Creates a random 32-byte (256-bit) key suitable for collection encryption.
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
	 * Creates a random 32-byte (256-bit) key suitable for collection encryption.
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
	 * Load and connect to an existing encrypted collection
	 *
	 * Establishes a connection to a previously created collection using its
	 * name and (optionally) its encryption key. For a KMS-backed collection the
	 * service resolves the key itself, so `encryptionKey` is optional. For a
	 * collection created with an `encryptionKey`, it is required, except for a
	 * client using a user key from `createUser`, which needs none.
	 *
	 * @param collectionName Name of the existing collection to load
	 * @param encryptionKey 32-byte encryption key (omit for a KMS-backed collection)
	 * @param indexKey Deprecated name for `encryptionKey`; passing both throws
	 * @returns Promise resolving to a Collection ready for vector operations
	 * @throws Error if the collection doesn't exist, the key is incorrect, or the connection fails
	 */
	async loadCollection({
		collectionName,
		encryptionKey: newKey,
		indexKey,
	}: {
		collectionName: string;
		encryptionKey?: Uint8Array;
		/** @deprecated Use `encryptionKey`. */
		indexKey?: Uint8Array;
	}): Promise<Collection> {
		const encryptionKey = renamed(
			"encryptionKey",
			newKey,
			"indexKey",
			indexKey,
		);
		// Validate the key only when present (KMS-backed collections supply none).
		this.validateKeyLength(encryptionKey);
		// Validate that the collection exists and the key is correct
		const response = await this.describeCollection(
			collectionName,
			encryptionKey,
		);
		return new Collection(response.collectionName, encryptionKey, this.api);
	}

	/**
	 * @deprecated Use {@link loadCollection}, which takes `collectionName` and
	 * `encryptionKey` in place of `indexName` and `indexKey`.
	 */
	async loadIndex({
		indexName,
		indexKey,
	}: {
		indexName: string;
		indexKey?: Uint8Array;
	}): Promise<Collection> {
		warnDeprecated("loadIndex()", "loadCollection()");
		return this.loadCollection({
			collectionName: indexName,
			encryptionKey: indexKey,
		});
	}

	/**
	 * The service's training queue: the collections training now or queued to
	 * train. `trainingIndexes` and `queuedIndexes` repeat the two lists under
	 * their deprecated names.
	 * @returns Promise with the training status
	 */
	async getTrainingStatus(): Promise<TrainingStatus> {
		try {
			const response = await this.api.collections.getTrainingStatus();
			const trainingCollections = [...(response.trainingCollections ?? [])];
			const queuedCollections = [...(response.queuedCollections ?? [])];
			return {
				trainingCollections,
				queuedCollections,
				currentlyTraining: response.currentlyTraining,
				workerRunning: response.workerRunning,
				trainingIndexes: [...trainingCollections],
				queuedIndexes: [...queuedCollections],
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
			const response = await this.api.service.listEmbeddingModels();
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
			const response = await this.api.service.healthCheck();
			return response as HealthResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}
}
