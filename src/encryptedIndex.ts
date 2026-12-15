import {
	decodeUtf8Strict,
	hasLoneSurrogate,
	toBase64,
	toBytes,
	toHex,
	viewBytes,
} from "./bytes";
import { coerceDatetimes } from "./datetimes";
import { renamed, warnDeprecated } from "./deprecation";
import {
	CyborgDBValidationError,
	extractErrorDetail,
	handleApiError,
} from "./errors";
import type {
	BinaryQueryBatch,
	BinaryQueryRequest,
	BinaryUpsertRequest,
	BinaryVectorBatch,
	BM25Config,
	CollectionInfo,
	CollectionOperationRequest,
	CreateUserRequest,
	DeleteRequest,
	GetRequest,
	GetRequestIncludeEnum,
	GetResponse,
	ListIDsRequest,
	MetadataFieldPolicy,
	MetadataResult,
	QueryMetadataRequest,
	QueryMetadataResponse,
	QueryRequest,
	TrainRequest,
	UpsertRequest,
	VectorItem as WireVectorItem,
} from "./models";
import type { ServiceApis } from "./serviceApis";
import type {
	BM25Description,
	CollectionDescription,
	DeleteResponse,
	FilterExpression,
	GetResultItem,
	QueryResponse,
	TrainResponse,
	UpsertResponse,
	VectorItem,
} from "./types";

const QUERY_INCLUDE = ["distance", "metadata"] as const;
const GET_INCLUDE = ["vector", "document", "metadata"] as const;
// Accepted by get() besides GET_INCLUDE: the deprecated name for "document".
const GET_INCLUDE_DEPRECATED = ["contents"] as const;
type QueryIncludeField = (typeof QUERY_INCLUDE)[number];

/**
 * Checks `include` against the fields the service accepts, with the same
 * wording as the service's 422, so a bad value fails before the request is
 * sent. Returning the narrowed type also lets it satisfy the generated
 * request models, which type `include` as an enum array.
 */
function checkInclude<F extends string>(
	include: unknown,
	allowed: readonly F[],
	method: string,
	hint = "",
	deprecated: readonly F[] = [],
): F[] {
	if (!Array.isArray(include)) {
		const message =
			typeof include === "string"
				? `include must be an array of field names, not a single string (got '${include}'; use ['${include}'])`
				: "include must be an array of field names";
		throw new CyborgDBValidationError(message, { detail: message });
	}
	for (const field of include) {
		if (!allowed.includes(field) && !deprecated.includes(field)) {
			const valid = allowed.map((f) => `'${f}'`).join(", ");
			const message = `'${String(field)}' is not a valid include field for ${method}(). Valid values: ${valid}.${hint}`;
			throw new CyborgDBValidationError(message, { detail: message });
		}
	}
	return include as F[];
}

// Filters go out with Date operands coerced to epoch ms (the contract's
// datetime encoding), matching py's coerce_datetimes on the same paths.
const coerceFilters = (
	filters: FilterExpression | undefined,
): FilterExpression | undefined =>
	filters === undefined
		? undefined
		: (coerceDatetimes(filters) as FilterExpression);

const checkQueryInclude = (
	include: unknown,
): QueryIncludeField[] | undefined =>
	include === undefined
		? undefined
		: checkInclude(
				include,
				QUERY_INCLUDE,
				"query",
				' To retrieve documents, call collection.get({ ids, include: ["document"] }) after querying.',
			);

// Defaults follow the index-everything posture: `filterable` is opt-out,
// `pattern` and `fullText` are opt-in.
const fullPolicy = (
	policy: MetadataFieldPolicy,
): Required<MetadataFieldPolicy> => ({
	filterable: policy.filterable ?? true,
	pattern: policy.pattern ?? false,
	fullText: policy.fullText ?? false,
});

const toBM25 = (
	config: BM25Config | null | undefined,
): BM25Description | null =>
	config == null
		? null
		: {
				k1: config.k1,
				b: config.b,
				analyzerVersion: config.analyzerVersion ?? null,
			};

/**
 * Documents are UTF-8 text over the service, so bytes are sent as their text
 * (base64 would be stored and returned as-is) and anything without a UTF-8
 * form is rejected before the request is made.
 */
function documentToText(document: unknown, index: number, id: string): string {
	try {
		if (typeof document === "string") {
			if (hasLoneSurrogate(document)) {
				throw new TypeError("document must be valid UTF-8");
			}
			return document;
		}
		return decodeUtf8Strict(toBytes(document));
	} catch (error) {
		throw new CyborgDBValidationError(
			`Invalid document at index ${index} (id: "${id}"): ${error instanceof Error ? error.message : "Unknown error"}`,
			{ cause: error },
		);
	}
}

/**
 * Whether two document values hold the same text: equal strings, or equal
 * bytes once a string is encoded as UTF-8.
 */
function sameText(
	a: VectorItem["document"],
	b: VectorItem["document"],
): boolean {
	if (a === b) {
		return true;
	}
	if (a == null || b == null) {
		return false;
	}
	try {
		const bytesOf = (v: NonNullable<VectorItem["document"]>) =>
			typeof v === "string" ? new TextEncoder().encode(v) : toBytes(v);
		const x = bytesOf(a);
		const y = bytesOf(b);
		return x.length === y.length && x.every((byte, i) => byte === y[i]);
	} catch {
		return false;
	}
}

/**
 * An item's text, from `document` or its deprecated key `contents`. Both with
 * the same text is accepted, so an item read back by `get()` (which carries
 * both) can be upserted as is; both with different text is a
 * `CyborgDBValidationError`.
 */
function itemDocument(item: VectorItem): VectorItem["document"] {
	if (item.contents !== undefined) {
		if (item.document !== undefined) {
			if (sameText(item.document, item.contents)) {
				return item.document;
			}
			throw new CyborgDBValidationError(
				"an item has both 'document' and its deprecated name 'contents', with different text; use only 'document'",
			);
		}
		warnDeprecated("the item key 'contents'", "'document'");
		return item.contents;
	}
	return item.document;
}

/**
 * `get()`'s include as the request sends it: the deprecated `"contents"`
 * (which warns) becomes `"document"`, without duplicates.
 */
function getIncludeToSend(include: unknown): GetRequestIncludeEnum[] {
	const fields = checkInclude<string>(
		include,
		GET_INCLUDE,
		"get",
		"",
		GET_INCLUDE_DEPRECATED,
	);
	if (fields.includes("contents")) {
		warnDeprecated('include value "contents"', '"document"');
	}
	const sent: GetRequestIncludeEnum[] = [];
	for (const field of fields) {
		const wire = (
			field === "contents" ? "document" : field
		) as GetRequestIncludeEnum;
		if (!sent.includes(wire)) sent.push(wire);
	}
	return sent;
}

/**
 * A handle on one encrypted collection, from `CyborgDB.createCollection` or
 * `CyborgDB.loadCollection`.
 */
export class Collection {
	private collectionName: string = "";
	// Hex-encoded key, computed once in the constructor since the key never
	// changes (mirrors py's `_encryption_key_hex` / go's stored key).
	// undefined when this collection is KMS-backed (the service resolves the
	// key itself).
	private readonly encryptionKeyHex?: string;
	private api: ServiceApis;

	// Lazy-cached describe-derived metadata. `dimension` and `metric`
	// are immutable once set, so the first describe that returns them
	// populates the cache. `n_lists` is NOT cached because
	// training mutates it (default 1 → trained cluster count).
	// `isTrained` is also not cached — same reason.
	private dimensionCached?: number;
	private metricCached?: string;

	// Spread into a request body to conditionally include the key, with the
	// collection's name.
	private withKey<T extends object>(
		body: T,
	): T & { collectionName: string; encryptionKey?: string } {
		const named = { ...body, collectionName: this.collectionName };
		return this.encryptionKeyHex !== undefined
			? { ...named, encryptionKey: this.encryptionKeyHex }
			: named;
	}

	/**
	 * Use `CyborgDB.createCollection` or `CyborgDB.loadCollection` rather than
	 * constructing one directly.
	 */
	constructor(
		collectionName: string,
		encryptionKey: Uint8Array | undefined,
		api: ServiceApis,
	) {
		this.collectionName = collectionName;
		this.encryptionKeyHex = encryptionKey ? toHex(encryptionKey) : undefined;
		this.api = api;
	}

	private async describeCollection(): Promise<CollectionInfo> {
		try {
			// No key for a KMS-backed collection (the service resolves it).
			const request: CollectionOperationRequest = this.withKey({});
			return await this.api.collections.describeCollection({
				collectionOperationRequest: request,
			});
		} catch (error: unknown) {
			handleApiError(error, { collectionName: this.collectionName });
		}
	}
	/** The collection's name. Known at construction — no API call (matches py/go). */
	public async getCollectionName(): Promise<string> {
		return this.collectionName;
	}
	/** @deprecated Use {@link getCollectionName}. */
	public async getIndexName(): Promise<string> {
		warnDeprecated("getIndexName()", "getCollectionName()");
		return this.collectionName;
	}
	public async isTrained(): Promise<boolean> {
		// Not cached — training status changes server-side (matches py/go).
		const response = await this.describeCollection();
		return response.isTrained;
	}
	public async isTraining(): Promise<boolean> {
		try {
			const response = await this.api.collections.getTrainingStatus();
			return (response.trainingCollections ?? []).includes(this.collectionName);
		} catch (error: unknown) {
			handleApiError(error);
		}
	}
	private async refreshDimensionAndMetric(): Promise<{
		dimension: number;
		metric: string;
	}> {
		const response = await this.describeCollection();
		// 0 means the dimension is not set yet (index created without one,
		// no upsert so far); caching it would hide the value the first
		// upsert fixes.
		if (response.dimension !== 0) this.dimensionCached = response.dimension;
		this.metricCached = response.metric;
		return { dimension: response.dimension, metric: response.metric };
	}
	/**
	 * Vector dimension. `0` until the first upsert when the index was created
	 * without an explicit `dimension`; cached once it is known.
	 */
	public async getDimension(): Promise<number> {
		return (
			this.dimensionCached ?? (await this.refreshDimensionAndMetric()).dimension
		);
	}
	public async getMetric(): Promise<string> {
		return this.metricCached ?? (await this.refreshDimensionAndMetric()).metric;
	}
	public async getNLists(): Promise<number> {
		// Fetched fresh on every read — training mutates this server-side.
		const response = await this.describeCollection();
		return response.nLists;
	}
	/**
	 * The collection's configuration and state, from one describe call.
	 *
	 * `embeddingModel` is present only when the collection has one. There is
	 * no `isTrained`; use `trainingState`, or {@link isTrained}. `indexName`
	 * repeats `collectionName` under its deprecated name.
	 *
	 * @returns Promise with the collection description
	 */
	public async describe(): Promise<CollectionDescription> {
		const response = await this.describeCollection();
		return {
			collectionName: response.collectionName,
			indexName: response.collectionName,
			indexType: response.indexType,
			dimension: response.dimension,
			metric: response.metric,
			storagePrecision: response.storagePrecision,
			nLists: response.nLists,
			trainingState: response.trainingState,
			metadataSchema: Object.fromEntries(
				Object.entries(response.metadataSchema ?? {}).map(([field, policy]) => [
					field,
					// `$default` only ever carries `filterable`.
					field === "$default"
						? { filterable: policy.filterable ?? true }
						: fullPolicy(policy),
				]),
			),
			bm25: toBM25(response.bm25),
			...(response.embeddingModel
				? { embeddingModel: response.embeddingModel }
				: {}),
		};
	}
	/**
	 * Number of vectors stored in the collection.
	 * @returns Promise with the vector count
	 */
	public async getNumVectors(): Promise<number> {
		try {
			const response = await this.api.vectors.numVectors({
				collectionOperationRequest: this.withKey({}),
			});
			return response.result;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}
	/**
	 * Delete the collection
	 * @returns Promise with the result of the operation
	 */
	async deleteCollection() {
		try {
			const request: CollectionOperationRequest = this.withKey({});

			// Describe it first, so deleting a missing collection succeeds.
			try {
				await this.api.collections.describeCollection({
					collectionOperationRequest: request,
				});
			} catch (infoError: unknown) {
				// Check if the error is specifically about the index not existing
				const errorDetail = extractErrorDetail(infoError);
				if (errorDetail?.includes("not exist")) {
					return {
						status: "success",
						message: `Collection '${this.collectionName}' was already deleted`,
					};
				}
				// If it's another type of error, rethrow it
				throw infoError;
			}

			const response = await this.api.collections.deleteCollection({
				collectionOperationRequest: request,
			});

			return response;
		} catch (error: unknown) {
			handleApiError(error, { collectionName: this.collectionName });
		}
	}

	/** @deprecated Use {@link deleteCollection}. */
	async deleteIndex() {
		warnDeprecated("deleteIndex()", "deleteCollection()");
		return this.deleteCollection();
	}

	/**
	 * Retrieve vectors by their IDs
	 * @param ids IDs of vectors to retrieve
	 * @param include Fields to return: any of `"vector"`, `"document"`,
	 *   `"metadata"` (`id` is always returned). Defaults to all three.
	 *   `"contents"` is the deprecated name for `"document"`. Any other value
	 *   throws a `CyborgDBValidationError` before the request is sent.
	 * @returns Promise with the retrieved vectors. Each item with a `document`
	 *   also carries it as `contents`, its deprecated name.
	 */
	async get({
		ids,
		include = ["vector", "document", "metadata"],
	}: {
		ids: string[];
		include?: string[];
	}): Promise<GetResultItem[]> {
		const includeFields = getIncludeToSend(include);
		try {
			const getRequest: GetRequest = this.withKey({
				ids: ids,
				include: includeFields,
			});

			const response = await this.api.vectors.getVectors({
				getRequest,
			});

			// Process the results to match Python SDK format
			const responseBody: GetResponse = response;
			const items = responseBody.results || [];

			// Convert results to the expected format
			return items.map((item): GetResultItem => {
				const result: GetResultItem = { id: item.id };

				if (item.vector) result.vector = item.vector;
				if (item.document != null) {
					// Return the document exactly as the service stored it (always
					// a string), matching the Python SDK's get().
					result.document = item.document;
					result.contents = item.document;
				}
				if (item.metadata) result.metadata = item.metadata;
				return result;
			});
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Train the collection for efficient querying
	 * @param batchSize Size of batches for training
	 * @param maxIters Maximum number of iterations
	 * @param tolerance Convergence tolerance
	 * @param nLists Number of Voronoi cells/clusters for IVF indexes
	 * @returns Promise with the result of the operation
	 */
	async train({
		nLists,
		batchSize,
		maxIters,
		tolerance,
		maxMemory,
	}: {
		nLists?: number;
		batchSize?: number;
		maxIters?: number;
		tolerance?: number;
		maxMemory?: number;
	} = {}): Promise<TrainResponse> {
		try {
			const trainRequest: TrainRequest = this.withKey({
				batchSize: batchSize ?? undefined,
				maxIters: maxIters ?? undefined,
				tolerance: tolerance ?? undefined,
				nLists: nLists ?? undefined,
				maxMemory: maxMemory ?? undefined,
			});

			const response = await this.api.collections.trainCollection({
				trainRequest,
			});
			return response as TrainResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Add or update vectors in the collection
	 *
	 * This method accepts either items (VectorItem[]) or parallel arrays (ids + vectors)
	 *
	 * @param items Array of VectorItems containing id, vector, and optional metadata/document
	 * @param ids Array of ID strings for each vector (used with vectors parameter)
	 * @param vectors Array of vector embeddings corresponding to each ID (used with ids parameter)
	 * @param documents Optional text for each ID, parallel to `ids`
	 * @param contents Deprecated name for `documents`; passing both throws
	 * @returns Promise resolving to operation result with status and details
	 * @throws Error with detailed validation information for invalid inputs
	 */
	async upsert({
		items,
		ids,
		vectors,
		metadata,
		documents: newDocuments,
		contents,
	}: {
		items?: VectorItem[];
		ids?: string[];
		vectors?: number[][] | Float32Array;
		metadata?: (Record<string, unknown> | null)[];
		documents?: (string | null)[];
		/** @deprecated Use `documents`. */
		contents?: (string | null)[];
	}): Promise<UpsertResponse> {
		const documents = renamed("documents", newDocuments, "contents", contents);
		// Route to binary endpoint if vectors is Float32Array
		if (vectors instanceof Float32Array) {
			if (!ids) {
				throw new CyborgDBValidationError(
					"Invalid upsert call: 'ids' is required when using Float32Array vectors",
				);
			}
			if (metadata !== undefined && metadata.length !== ids.length) {
				throw new CyborgDBValidationError(
					`Array length mismatch: ${ids.length} IDs provided but ${metadata.length} metadata entries provided`,
				);
			}
			if (documents !== undefined && documents.length !== ids.length) {
				throw new CyborgDBValidationError(
					`Array length mismatch: ${ids.length} IDs provided but ${documents.length} documents provided`,
				);
			}
			return this._upsertBinary({ ids, vectors, metadata, documents });
		}

		try {
			let finalItems: VectorItem[] = [];

			// Case 1: items provided
			if (items !== undefined) {
				if (!Array.isArray(items)) {
					throw new CyborgDBValidationError(
						"Invalid upsert call: items must be an array",
					);
				}

				if (items.length === 0) {
					// Empty array is valid - just return early success
					return { status: "success", message: "No items to upsert" };
				}

				// Validate each VectorItem in detail
				for (let i = 0; i < items.length; i++) {
					const item = items[i];

					if (!item || typeof item !== "object") {
						throw new CyborgDBValidationError(
							`Invalid VectorItem at index ${i}: Item must be an object, got ${typeof item}`,
						);
					}

					if (!item.id) {
						throw new CyborgDBValidationError(
							`Invalid VectorItem at index ${i}: Missing required 'id' field. Each VectorItem must have an 'id' property.`,
						);
					}

					if (typeof item.id !== "string") {
						throw new CyborgDBValidationError(
							`Invalid VectorItem at index ${i}: Field 'id' must be a string, got ${typeof item.id}`,
						);
					}

					// Vector is required unless a document is provided (for auto-embedding)
					if (!item.vector && !itemDocument(item)) {
						throw new CyborgDBValidationError(
							`Invalid VectorItem at index ${i} (id: "${item.id}"): Must provide either 'vector' or 'document' field`,
						);
					}

					// Validate vector if provided
					if (item.vector) {
						if (!Array.isArray(item.vector)) {
							throw new CyborgDBValidationError(
								`Invalid VectorItem at index ${i} (id: "${item.id}"): Field 'vector' must be an array, got ${typeof item.vector}`,
							);
						}

						if (item.vector.length === 0) {
							throw new CyborgDBValidationError(
								`Invalid VectorItem at index ${i} (id: "${item.id}"): Vector array cannot be empty`,
							);
						}

						// Validate vector contains only numbers
						for (let j = 0; j < item.vector.length; j++) {
							if (
								typeof item.vector[j] !== "number" ||
								!Number.isFinite(item.vector[j])
							) {
								throw new CyborgDBValidationError(
									`Invalid VectorItem at index ${i} (id: "${item.id}"): Vector element at position ${j} must be a finite number, got ${typeof item.vector[j]}`,
								);
							}
						}
					}

					// Optional: validate metadata if present
					if (
						item.metadata !== undefined &&
						item.metadata !== null &&
						typeof item.metadata !== "object"
					) {
						throw new CyborgDBValidationError(
							`Invalid VectorItem at index ${i} (id: "${item.id}"): Field 'metadata' must be an object or null, got ${typeof item.metadata}`,
						);
					}
				}

				finalItems = items;
			}

			// Case 2: ids and vectors provided
			else if (ids !== undefined && vectors !== undefined) {
				if (!Array.isArray(ids)) {
					throw new CyborgDBValidationError(
						"Invalid upsert call: ids must be an array of strings",
					);
				}

				if (!Array.isArray(vectors)) {
					throw new CyborgDBValidationError(
						"Invalid upsert call: vectors must be an array of number arrays",
					);
				}

				if (ids.length !== vectors.length) {
					throw new CyborgDBValidationError(
						`Array length mismatch: ${ids.length} IDs provided but ${vectors.length} vectors provided. The number of IDs must match the number of vectors.`,
					);
				}

				if (metadata !== undefined && metadata.length !== ids.length) {
					throw new CyborgDBValidationError(
						`Array length mismatch: ${ids.length} IDs provided but ${metadata.length} metadata entries provided`,
					);
				}

				if (documents !== undefined && documents.length !== ids.length) {
					throw new CyborgDBValidationError(
						`Array length mismatch: ${ids.length} IDs provided but ${documents.length} documents provided`,
					);
				}

				if (ids.length === 0) {
					// Empty arrays are valid - just return early success
					return { status: "success", message: "No items to upsert" };
				}

				// Validate IDs
				for (let i = 0; i < ids.length; i++) {
					if (typeof ids[i] !== "string") {
						throw new CyborgDBValidationError(
							`Invalid ID at index ${i}: IDs must be strings, got ${typeof ids[i]}`,
						);
					}
					if (ids[i].trim() === "") {
						throw new CyborgDBValidationError(
							`Invalid ID at index ${i}: IDs cannot be empty strings`,
						);
					}
				}

				// Validate vectors
				for (let i = 0; i < vectors.length; i++) {
					const vector = vectors[i];
					if (!Array.isArray(vector)) {
						throw new CyborgDBValidationError(
							`Invalid vector at index ${i} (id: "${ids[i]}"): Vector must be an array, got ${typeof vector}`,
						);
					}
					if (vector.length === 0) {
						throw new CyborgDBValidationError(
							`Invalid vector at index ${i} (id: "${ids[i]}"): Vector array cannot be empty`,
						);
					}

					// Validate vector contains only numbers
					for (let j = 0; j < vector.length; j++) {
						if (typeof vector[j] !== "number" || !Number.isFinite(vector[j])) {
							throw new CyborgDBValidationError(
								`Invalid vector at index ${i} (id: "${ids[i]}"): Vector element at position ${j} must be a finite number, got ${typeof vector[j]}`,
							);
						}
					}
				}

				// Create VectorItems from IDs and vectors
				finalItems = ids.map((id, index) => ({
					id: id.toString(),
					vector: vectors[index],
					document: documents?.[index] ?? undefined,
					metadata: metadata?.[index] ?? undefined,
				}));
			} else {
				throw new CyborgDBValidationError(
					"Invalid upsert call: Must provide either 'items' or both 'ids' and 'vectors'",
				);
			}

			// Convert items to the format expected by the API
			const processedItems: WireVectorItem[] = finalItems.map((item, index) => {
				const document = itemDocument(item);
				return {
					id: item.id,
					vector: item.vector,
					document:
						document != null
							? documentToText(document, index, item.id)
							: undefined,
					// Date values become epoch ms (the contract's datetime encoding);
					// left alone they would JSON-serialize as ISO strings.
					metadata: item.metadata
						? (coerceDatetimes(item.metadata) as WireVectorItem["metadata"])
						: undefined,
				};
			});

			const upsertRequest: UpsertRequest = this.withKey({
				items: processedItems,
			});

			const response = await this.api.vectors.upsertVectors({
				upsertRequest,
			});
			return response as UpsertResponse;
		} catch (error: unknown) {
			// Local validation errors are already detailed — re-throw as-is.
			const hasMessage = (
				err: unknown,
			): err is { message: string; stack?: string } => {
				return (
					typeof err === "object" &&
					err !== null &&
					"message" in err &&
					typeof (err as { message: unknown }).message === "string"
				);
			};
			if (
				hasMessage(error) &&
				(error.message.startsWith("Invalid") ||
					error.message.startsWith("Array length mismatch"))
			) {
				throw error;
			}

			// Everything else is a service interaction: route it through the
			// single translation point so callers get a typed error. Previously
			// this branch wrapped API errors in a plain Error, which made the
			// typed path unreachable from upsert.
			handleApiError(error, { collectionName: this.collectionName });
		}
	}

	/**
	 * Search for semantically similar vectors in the collection.
	 * Supports single vector, batch vectors, or content-based queries.
	 *
	 * @param queryVectors Single vector [0.1, 0.2] or batch [[0.1, 0.2], [0.3, 0.4]]
	 * @param queryDocument Optional text to embed and search (alternative to queryVectors)
	 * @param queryContents Deprecated name for `queryDocument`; passing both throws
	 * @param topK Maximum number of results to return per query
	 * @param nProbes Number of cluster centers to search
	 * @param filters Metadata filters (MongoDB-style queries supported)
	 * @param include Fields to return: any of `"distance"`, `"metadata"` (`id`
	 *   is always returned, and hybrid queries always return `score`). Omitted
	 *   means IDs only. Any other value, including `"vector"` and `"document"`,
	 *   throws a `CyborgDBValidationError` before the request is sent; use
	 *   `get()` with the result IDs instead.
	 * @param greedy Use faster approximate search
	 * @param text Query text for a BM25 leg — turns this into a hybrid (BM25 +
	 *   vector) query against a collection with at least one `full_text` field; a
	 *   query vector is still required. Hybrid results carry a fused `score`
	 *   (larger = more relevant) instead of `distance`. Omitted/empty leaves the
	 *   query text-free (pure vector search).
	 * @param textFields `full_text` fields the text leg searches; omitted means
	 *   all of them. Naming a non-full-text field raises.
	 * @param textFieldWeights Per-field weights on the summed per-field BM25
	 *   scores, parallel to the searched fields. Omitted means 1.0 each.
	 * @param requireAllTerms Require every query term to match (AND) instead of
	 *   any (OR, the default).
	 * @param alpha Leg blend in `[0, 1]`: 0 = pure BM25, 1 = pure vector; omitted
	 *   means 0.5.
	 * @param rrfK RRF rank-smoothing constant (> 0; omitted means 60).
	 * @param windowMult Per-leg candidate depth as a multiple of `topK` (>= 1;
	 *   omitted means 3).
	 * @returns Promise resolving to QueryResponse
	 * @throws Error if neither queryVectors nor queryDocument provided
	 */
	async query({
		queryVectors,
		queryDocument: newQueryDocument,
		queryContents,
		topK,
		nProbes,
		filters,
		include,
		greedy,
		rerankMult,
		dimension,
		text,
		textFields,
		textFieldWeights,
		requireAllTerms,
		alpha,
		rrfK,
		windowMult,
	}: {
		queryVectors?: number[] | number[][] | Float32Array;
		queryDocument?: string;
		/** @deprecated Use `queryDocument`. */
		queryContents?: string;
		topK?: number;
		nProbes?: number;
		filters?: FilterExpression;
		include?: string[];
		greedy?: boolean;
		rerankMult?: number;
		dimension?: number;
		text?: string;
		textFields?: string[];
		textFieldWeights?: number[];
		requireAllTerms?: boolean;
		alpha?: number;
		rrfK?: number;
		windowMult?: number;
	}): Promise<QueryResponse> {
		const queryDocument = renamed(
			"queryDocument",
			newQueryDocument,
			"queryContents",
			queryContents,
		);
		// The contract takes exactly one of the two. Checked here, before the
		// Float32Array path, which has no field for a document.
		const hasVectors =
			queryVectors instanceof Float32Array ||
			(Array.isArray(queryVectors) && queryVectors.length > 0);
		if (hasVectors && queryDocument) {
			throw new CyborgDBValidationError(
				"Invalid query call: send exactly one of queryVectors and queryDocument",
			);
		}
		const includeFields = checkQueryInclude(include);

		// Route to binary endpoint if queryVectors is Float32Array
		if (queryVectors instanceof Float32Array) {
			if (!dimension) {
				throw new CyborgDBValidationError(
					"Invalid query call: 'dimension' is required when using Float32Array queryVectors",
				);
			}
			return this._queryBinary({
				queryVectors,
				topK,
				nProbes,
				filters,
				include: includeFields,
				greedy,
				rerankMult,
				dimension,
				text,
				textFields,
				textFieldWeights,
				requireAllTerms,
				alpha,
				rrfK,
				windowMult,
			});
		}

		let isSingleQuery = false;

		let vectors2D: number[][] | undefined;

		if (queryVectors) {
			if (
				Array.isArray(queryVectors) &&
				queryVectors.length > 0 &&
				Array.isArray(queryVectors[0])
			) {
				vectors2D = queryVectors as number[][];
			} else {
				vectors2D = [queryVectors as number[]];
				isSingleQuery = true;
			}
		}

		if (!vectors2D && !queryDocument) {
			throw new CyborgDBValidationError(
				"You must provide queryVectors or queryDocument.",
			);
		}

		try {
			const requestData: QueryRequest = this.withKey({
				topK: topK ?? undefined,
				nProbes: nProbes ?? undefined,
				greedy: greedy ?? undefined,
				rerankMult: rerankMult ?? undefined,
				filters: coerceFilters(filters),
				include: includeFields,
				queryVectors: vectors2D
					? vectors2D.map((vector) => vector.map((v) => Number(v)))
					: [],
				queryDocument: queryDocument ?? undefined,
				// Hybrid text-leg knobs; only forwarded when set so a collection
				// without full_text fields keeps seeing text-free requests.
				text: text ?? undefined,
				textFields: textFields ?? undefined,
				textFieldWeights: textFieldWeights ?? undefined,
				requireAllTerms: requireAllTerms ?? undefined,
				alpha: alpha ?? undefined,
				rrfK: rrfK ?? undefined,
				windowMult: windowMult ?? undefined,
			});

			const response = await this.api.vectors.queryVectors({
				queryRequest: requestData,
			});

			if (!response) {
				throw new Error("No response received from query API");
			}

			const finalResponse = response as QueryResponse;

			if (
				isSingleQuery &&
				finalResponse.results &&
				Array.isArray(finalResponse.results) &&
				finalResponse.results.length === 1 &&
				Array.isArray(finalResponse.results[0])
			) {
				finalResponse.results = finalResponse.results[0];
			}

			return finalResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Delete vectors from the collection
	 * @param ids IDs of vectors to delete
	 * @returns Promise with the result of the operation
	 */
	async delete({ ids }: { ids: string[] }): Promise<DeleteResponse> {
		try {
			const deleteRequest: DeleteRequest = this.withKey({
				ids: ids,
			});

			const response = await this.api.vectors.deleteVectors({
				deleteRequest,
			});
			return response as DeleteResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Find items by metadata alone — no query vector, no distances.
	 *
	 * The filter is resolved entirely from the encrypted metadata index, so this
	 * works on untrained indexes and never decrypts vectors. It is also the one
	 * read path where the index's `metadataSchema` is enforced rather than just
	 * steering performance: `$regex`/`$contains` need a `pattern` field, and a
	 * field created with `filterable: false` cannot be filtered on at all. Both
	 * reject — run the same filter through `query()` with a vector if you need
	 * them, which post-filters on the decrypted metadata instead.
	 *
	 * Returns `MetadataResult` rows (`{ id }`, matching core's
	 * `list[MetadataResult]`). Passing `text` adds a BM25 full-text leg (requires
	 * an index with at least one `full_text` field): results are then ranked by
	 * relevance and each row also carries a `score` (`{ id, score }`, descending
	 * score); `filters` given alongside acts as a pre-filter and `orderBy` is not
	 * supported with `text`.
	 *
	 * @param filters Metadata filters; omitted or empty matches everything
	 * @param topK Cap on results returned, applied AFTER `orderBy`; omit for all
	 * @param orderBy Metadata field to sort matches by, post-filter — either a
	 *   field name or a MongoDB-style single-field object (`{ views: -1 }`,
	 *   which sets the direction too). Not supported with `text`.
	 * @param ascending Sort direction when `orderBy` is a plain field name
	 *   (default true)
	 * @param text Query text for the BM25 leg. Omitted/empty keeps this a
	 *   filter-only query returning `{ id }` rows (no score).
	 * @param textFields `full_text` fields the text leg searches; omitted means
	 *   all of them. Naming a non-full-text field raises.
	 * @param textFieldWeights Per-field weights on the summed per-field BM25
	 *   scores, parallel to the searched fields. Omitted means 1.0 each.
	 * @param requireAllTerms Require every query term to match (AND) instead of
	 *   any (OR, the default).
	 * @returns Promise with a list of `{ id }` rows (`MetadataResult[]`). Without
	 *   `text`: ordered when `orderBy` was given, no `score` key. With `text`:
	 *   each row also carries `score`, ranked by descending BM25 score.
	 */
	async queryMetadata({
		filters,
		topK,
		orderBy,
		ascending = true,
		text,
		textFields,
		textFieldWeights,
		requireAllTerms,
	}: {
		filters?: FilterExpression;
		topK?: number;
		orderBy?: string | { [field: string]: number };
		ascending?: boolean;
		text?: string;
		textFields?: string[];
		textFieldWeights?: number[];
		requireAllTerms?: boolean;
	} = {}): Promise<MetadataResult[]> {
		// Accept core's `{ field: 1 | -1 }` form and normalize it here; the service
		// takes a field name plus a separate direction flag. Validated before the
		// request so a malformed `orderBy` throws as itself, not as an API error.
		let orderByField = typeof orderBy === "string" ? orderBy : undefined;
		let sortAscending = ascending;

		if (typeof orderBy === "object" && orderBy !== null) {
			const entries = Object.entries(orderBy);
			if (Array.isArray(orderBy) || entries.length !== 1) {
				throw new CyborgDBValidationError(
					"Invalid queryMetadata call: orderBy must be a field name or a " +
						"single-field object like { field: 1 } / { field: -1 }",
				);
			}
			const [field, direction] = entries[0];
			if (typeof direction !== "number" || Number.isNaN(direction)) {
				throw new CyborgDBValidationError(
					`Invalid queryMetadata call: orderBy direction for "${field}" must ` +
						`be a number, e.g. { ${field}: -1 }`,
				);
			}
			orderByField = field;
			sortAscending = direction >= 0;
		} else if (orderBy !== undefined && orderByField === undefined) {
			throw new CyborgDBValidationError(
				"Invalid queryMetadata call: orderBy must be a field name or a " +
					"single-field object like { field: 1 } / { field: -1 }",
			);
		}

		try {
			const queryMetadataRequest: QueryMetadataRequest = this.withKey({
				filters: coerceFilters(filters) ?? {},
				ascending: sortAscending,
				...(topK !== undefined && { topK }),
				...(orderByField !== undefined && { orderBy: orderByField }),
				// Text-leg knobs, only forwarded when set so a collection without
				// full_text fields keeps seeing text-free requests.
				...(text !== undefined && { text }),
				...(textFields !== undefined && { textFields }),
				...(textFieldWeights !== undefined && { textFieldWeights }),
				...(requireAllTerms !== undefined && { requireAllTerms }),
			});

			const response: QueryMetadataResponse =
				await this.api.vectors.queryMetadata({
					queryMetadataRequest,
				});

			// Match core's list[MetadataResult]: always { id, ... } rows. A text
			// query is ranked by relevance and each row carries a BM25 `score`; a
			// filter-only query has nothing to score, so the row is just { id }
			// (no `score` key), mirroring core exactly.
			const rows = response.results ?? [];
			if (text) {
				return rows.map((item) => ({ id: item.id, score: item.score }));
			}
			return rows.map((item) => ({ id: item.id }));
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * The per-field metadata indexing policy recorded at create time, as
	 * `{ field: { filterable, pattern, fullText } }`.
	 *
	 * Empty object when the index uses the default index-everything posture, or
	 * when the service predates the feature — callers never have to distinguish
	 * those from a missing field. `fullText` marks a field routed through the
	 * BM25 analyzer (searchable by `query`/`queryMetadata` with `text`); see
	 * {@link bm25} for the scorer config.
	 *
	 * @returns Promise with the policy keyed by field name
	 */
	async metadataSchema(): Promise<{
		[field: string]: Required<MetadataFieldPolicy>;
	}> {
		const response = await this.describeCollection();
		// Normalize each policy to the full { filterable, pattern, fullText }
		// shape (matching py's property), so callers never branch on a missing
		// key.
		return Object.fromEntries(
			Object.entries(response.metadataSchema ?? {}).map(([field, policy]) => [
				field,
				fullPolicy(policy),
			]),
		);
	}

	/**
	 * BM25 scorer config the index reports back, as
	 * `{ k1, b, analyzerVersion }`, or `null` when the index has no `fullText`
	 * field (BM25 is opt-in and derived, never flagged).
	 *
	 * `k1`/`b` are the tuning parameters supplied at create time or their
	 * defaults; `analyzerVersion` identifies the tokenizer/stemmer pipeline the
	 * corpus was indexed with.
	 *
	 * @returns Promise with the BM25 config, or `null` when not configured
	 */
	async bm25(): Promise<BM25Description | null> {
		const response = await this.describeCollection();
		return toBM25(response.bm25);
	}

	/**
	 * List all vector IDs in the collection. Use `ids.length` for the count.
	 * @returns Promise with an object holding the array of vector IDs
	 */
	async listIds(): Promise<{ ids: string[] }> {
		try {
			const listIDsRequest: ListIDsRequest = this.withKey({});

			const response = await this.api.vectors.listIds({
				listIDsRequest,
			});

			return { ids: response.ids };
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Internal method: Add or update vectors using binary format for efficiency.
	 * Called automatically by upsert() when Float32Array is passed.
	 */
	private async _upsertBinary({
		ids,
		vectors,
		metadata,
		documents,
	}: {
		ids: string[];
		vectors: number[][] | Float32Array;
		metadata?: (Record<string, unknown> | null)[];
		documents?: (string | null)[];
	}): Promise<UpsertResponse> {
		try {
			// Validate metadata and documents length if provided
			if (metadata !== undefined && metadata.length !== ids.length) {
				throw new CyborgDBValidationError(
					`Array length mismatch: ${ids.length} IDs provided but ${metadata.length} metadata entries provided`,
				);
			}
			if (documents !== undefined && documents.length !== ids.length) {
				throw new CyborgDBValidationError(
					`Array length mismatch: ${ids.length} IDs provided but ${documents.length} documents provided`,
				);
			}
			const documentsText = documents?.map((value, i) =>
				value == null ? value : documentToText(value, i, ids[i]),
			);

			// Convert vectors to Float32Array if needed and get dimension
			let float32Vectors: Float32Array;
			let dimension: number;

			if (vectors instanceof Float32Array) {
				// Assume vectors is already flattened: n_vectors * dimension
				if (ids.length === 0) {
					return { status: "success", message: "No items to upsert" };
				}
				if (vectors.length % ids.length !== 0) {
					throw new CyborgDBValidationError(
						`Float32Array length (${vectors.length}) must be evenly divisible by number of ids (${ids.length})`,
					);
				}
				dimension = vectors.length / ids.length;
				float32Vectors = vectors;
			} else {
				// vectors is number[][]
				if (vectors.length === 0 || ids.length === 0) {
					return { status: "success", message: "No items to upsert" };
				}

				if (ids.length !== vectors.length) {
					throw new CyborgDBValidationError(
						`Number of ids (${ids.length}) must match number of vectors (${vectors.length})`,
					);
				}

				dimension = vectors[0].length;

				// Flatten to Float32Array
				float32Vectors = new Float32Array(vectors.length * dimension);
				for (let i = 0; i < vectors.length; i++) {
					if (vectors[i].length !== dimension) {
						throw new CyborgDBValidationError(
							`All vectors must have the same dimension. Vector at index ${i} has dimension ${vectors[i].length}, expected ${dimension}`,
						);
					}
					for (let j = 0; j < dimension; j++) {
						float32Vectors[i * dimension + j] = vectors[i][j];
					}
				}
			}

			// Convert Float32Array to base64
			const vectorsB64 = toBase64(viewBytes(float32Vectors));

			// Build the batch
			const batch: BinaryVectorBatch = {
				ids,
				vectorsB64,
				dimension,
				metadata: metadata
					? (coerceDatetimes(metadata) as BinaryVectorBatch["metadata"])
					: undefined,
				document: documentsText as BinaryVectorBatch["document"],
			};

			const binaryUpsertRequest: BinaryUpsertRequest = this.withKey({
				batch,
			});

			const response = await this.api.vectors.upsertVectorsBinary({
				binaryUpsertRequest,
			});
			return response as UpsertResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Internal method: Query vectors using binary format for efficiency.
	 * Called automatically by query() when Float32Array is passed.
	 */
	private async _queryBinary({
		queryVectors,
		topK,
		nProbes,
		filters,
		include,
		greedy,
		rerankMult,
		dimension: providedDimension,
		text,
		textFields,
		textFieldWeights,
		requireAllTerms,
		alpha,
		rrfK,
		windowMult,
	}: {
		queryVectors: number[][] | Float32Array;
		topK?: number;
		nProbes?: number;
		filters?: FilterExpression;
		include?: QueryIncludeField[];
		greedy?: boolean;
		rerankMult?: number;
		dimension?: number;
		text?: string;
		textFields?: string[];
		textFieldWeights?: number[];
		requireAllTerms?: boolean;
		alpha?: number;
		rrfK?: number;
		windowMult?: number;
	}): Promise<QueryResponse> {
		try {
			// Convert vectors to Float32Array if needed and get dimension
			let float32Vectors: Float32Array;
			let dimension: number;

			if (queryVectors instanceof Float32Array) {
				if (!providedDimension) {
					throw new CyborgDBValidationError(
						"dimension is required when using Float32Array for queryVectors",
					);
				}
				float32Vectors = queryVectors;
				dimension = providedDimension;
			} else {
				// queryVectors is number[][]
				if (queryVectors.length === 0) {
					throw new CyborgDBValidationError("queryVectors cannot be empty");
				}

				const numQueries = queryVectors.length;
				dimension = queryVectors[0].length;

				// Flatten to Float32Array
				float32Vectors = new Float32Array(numQueries * dimension);
				for (let i = 0; i < numQueries; i++) {
					if (queryVectors[i].length !== dimension) {
						throw new CyborgDBValidationError(
							`All query vectors must have the same dimension. Vector at index ${i} has dimension ${queryVectors[i].length}, expected ${dimension}`,
						);
					}
					for (let j = 0; j < dimension; j++) {
						float32Vectors[i * dimension + j] = queryVectors[i][j];
					}
				}
			}

			// Convert Float32Array to base64
			const vectorsB64 = toBase64(viewBytes(float32Vectors));

			// Build the batch
			const batch: BinaryQueryBatch = {
				vectorsB64,
				dimension,
			};

			const binaryQueryRequest: BinaryQueryRequest = this.withKey({
				batch,
				topK: topK ?? undefined,
				nProbes: nProbes ?? undefined,
				greedy: greedy ?? undefined,
				rerankMult: rerankMult ?? undefined,
				filters: coerceFilters(filters),
				include: include ?? undefined,
				// Hybrid text-leg knobs, forwarded on the binary path too.
				text: text ?? undefined,
				textFields: textFields ?? undefined,
				textFieldWeights: textFieldWeights ?? undefined,
				requireAllTerms: requireAllTerms ?? undefined,
				alpha: alpha ?? undefined,
				rrfK: rrfK ?? undefined,
				windowMult: windowMult ?? undefined,
			});

			const response = await this.api.vectors.queryVectorsBinary({
				binaryQueryRequest,
			});
			return response as QueryResponse;
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	// ------------------------------------------------------------------
	// RBAC — user management (root API key required)
	//
	// A user is scoped to this one collection with a permission set drawn from
	// {"read", "write"}, enforced cryptographically by the service: the
	// wrapped data-encryption keys that exist for a user *are* their
	// permission set, so there is no policy blob to keep in sync and
	// revoking a user erases their keys. These routes are only accepted
	// when the service runs with CYBORGDB_ROOT_API_KEY set and this client
	// was constructed with that root key.
	// ------------------------------------------------------------------

	/**
	 * Mint a user API key scoped to this collection.
	 *
	 * @param permissions Non-empty subset of `{"read", "write"}`. The grant
	 *   is enforced cryptographically by the service, not by a checked
	 *   policy field.
	 * @returns `{ userId, apiKey }`. The `apiKey` is returned **exactly
	 *   once** and is never stored by the service — capture it now, it
	 *   cannot be recovered. Hand it to the user; they authenticate by
	 *   passing it as `apiKey` to `CyborgDB` and need no encryption key
	 *   of their own.
	 * @throws Error if the user could not be created (e.g. the client is
	 *   not using the root key, or `permissions` is invalid).
	 */
	async createUser({
		permissions,
	}: {
		permissions: string[];
	}): Promise<{ userId: string; apiKey: string }> {
		try {
			// A collection created with an encryptionKey: the service needs
			// the key to unwrap the root DEK and re-wrap it under the new
			// user's key. Like listUsers and deleteUser, it goes in the
			// X-Encryption-Key header; the service rejects it in the body.
			// KMS-backed collections resolve it server-side, so the header is
			// omitted.
			const createUserRequest: CreateUserRequest = { permissions };
			const response = await this.api.users.createUser({
				collectionName: this.collectionName,
				createUserRequest,
				...this.keyHeader(),
			});
			return { userId: response.userId, apiKey: response.apiKey };
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * List the users provisioned for this collection.
	 *
	 * @returns Array of `{ userId, permissions }`. Permissions are derived
	 *   from which wrapped keys exist for each user (the cryptographic
	 *   source of truth), not a stored field.
	 * @throws Error if the users could not be listed (e.g. the client is
	 *   not using the root key).
	 */
	async listUsers(): Promise<{ userId: string; permissions: string[] }[]> {
		try {
			const response = await this.api.users.listUsers({
				collectionName: this.collectionName,
				...this.keyHeader(),
			});
			return response.users.map((u) => ({
				userId: u.userId,
				permissions: u.permissions,
			}));
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	/**
	 * Revoke a user, erasing their wrapped keys for this collection.
	 *
	 * After this returns, the user's API key is rejected on the next
	 * request — the service can no longer unwrap any key for them.
	 *
	 * @param userId The hex `userId` returned by `createUser` (also
	 *   surfaced by `listUsers`).
	 * @throws Error if the user could not be deleted.
	 */
	async deleteUser({ userId }: { userId: string }): Promise<void> {
		try {
			await this.api.users.deleteUser({
				collectionName: this.collectionName,
				userId,
				...this.keyHeader(),
			});
		} catch (error: unknown) {
			handleApiError(error);
		}
	}

	// The users routes take the key as the X-Encryption-Key header.
	private keyHeader(): { xEncryptionKey?: string } {
		return this.encryptionKeyHex !== undefined
			? { xEncryptionKey: this.encryptionKeyHex }
			: {};
	}
}

/** @deprecated Use {@link Collection}. */
export const EncryptedIndex = Collection;
/** @deprecated Use {@link Collection}. */
export type EncryptedIndex = Collection;
