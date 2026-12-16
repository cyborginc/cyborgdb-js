/**
 * Comprehensive TypeScript types for CyborgDB SDK
 *
 * This file provides strongly-typed alternatives to generic `any` and `object` types
 * throughout the SDK, improving type safety and developer experience.
 */

import type {
	GetResultItem as GeneratedGetResultItem,
	QueryResponse as GeneratedQueryResponse,
	VectorItem as GeneratedVectorItem,
	MetadataFieldPolicy,
	QueryResultItem,
} from "./models";

/**
 * Represents any valid JSON primitive value
 */
export type JsonPrimitive = string | number | boolean | null;

/**
 * Represents any valid JSON value (recursive definition)
 * This is used for metadata and other JSON-serializable data
 */
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

/**
 * Represents a JSON object with string keys and JsonValue values
 */
export interface JsonObject {
	[key: string]: JsonValue;
}

/**
 * Represents a JSON array
 */
export type JsonArray = JsonValue[];

/**
 * Metadata type for vector items
 * Metadata must be a valid JSON object
 */
export type VectorMetadata = JsonObject;

/**
 * Filter expressions for querying vectors
 * Supports MongoDB-style query operators
 *
 * Examples:
 * - Simple equality: { category: "tech" }
 * - Comparison: { age: { $gt: 18, $lt: 65 } }
 * - Array operations: { tags: { $in: ["javascript", "typescript"] } }
 * - Logical operators: { $and: [{ price: { $gte: 10 } }, { stock: { $gt: 0 } }] }
 */
export type FilterExpression = {
	// FilterExpression[] admits the top-level logical operators ($and / $or /
	// $nor hold subexpression arrays). A singular FilterExpression branch is
	// deliberately NOT included: it would match any object and bypass
	// FilterOperator's operand checks (e.g. admit { $gt: "iso-string" }).
	[key: string]: FilterValue | FilterOperator | FilterExpression[];
};

/**
 * Possible filter values
 */
export type FilterValue = JsonPrimitive | JsonArray | Date;

/**
 * MongoDB-style filter operators
 */
export interface FilterOperator {
	$eq?: FilterValue;
	$ne?: FilterValue;
	$gt?: number | Date;
	$gte?: number | Date;
	$lt?: number | Date;
	$lte?: number | Date;
	$in?: FilterValue[];
	$nin?: FilterValue[];
	$and?: FilterExpression[];
	$or?: FilterExpression[];
	$nor?: FilterExpression[];
	$not?: FilterExpression;
	$exists?: boolean;
	/**
	 * ECMAScript regex, matched with search semantics (unanchored).
	 *
	 * On `query()` this resolves from the field's regex dictionary when the
	 * collection declared it `pattern: true`, and otherwise falls back to a
	 * post-filter — same rows either way. On `queryMetadata()` there is no
	 * fallback, so a non-pattern field is rejected.
	 */
	$regex?: string;
	/** Substring match. Same index-resolution rules as `$regex`. */
	$contains?: string;
}

/**
 * Response from upsert operations
 */
export interface UpsertResponse {
	/**
	 * Status of the operation
	 */
	status: string;
	/**
	 * Additional message or details
	 */
	message?: string;
}

/**
 * Response from delete operations
 */
export interface DeleteResponse {
	/**
	 * Status of the operation
	 */
	status: string;
	/**
	 * Additional message or details
	 */
	message?: string;
}

/**
 * Response from train operations
 */
export interface TrainResponse {
	/**
	 * Status of the training operation
	 */
	status: string;
	/**
	 * Additional message or details
	 */
	message?: string;
}

/**
 * Response from health check
 */
export interface HealthResponse {
	/**
	 * Status of the service
	 */
	status: string;
	/**
	 * Optional additional health information
	 */
	[key: string]: string;
}

/**
 * An item to upsert. The contract carries `document` as a UTF-8 string; the
 * SDK also takes bytes, which it sends as their UTF-8 text and rejects before
 * the request if they are not valid UTF-8.
 */
export interface VectorItem extends Omit<GeneratedVectorItem, "document"> {
	/** Text, or bytes holding UTF-8 text. */
	document?: string | Uint8Array | ArrayBuffer | null;
	/** @deprecated Use `document`; an item with both is rejected. */
	contents?: string | Uint8Array | ArrayBuffer | null;
}

/**
 * Get operation result item with proper typing
 * Extends GetResultItemModel from models with enhanced type safety for metadata and contents
 */
export interface GetResultItem
	extends Omit<GeneratedGetResultItem, "metadata" | "document"> {
	/**
	 * The stored text, returned verbatim as a string (if included). Documents
	 * are UTF-8 text: bytes upserted as a Uint8Array come back as their UTF-8
	 * text, and bytes that are not valid UTF-8 are rejected at upsert. Text
	 * upserted by SDK versions that base64-encoded bytes comes back as that
	 * base64 text.
	 */
	document?: string;
	/** @deprecated Use `document`, which holds the same value. */
	contents?: string;
	/**
	 * Metadata associated with the vector (if included)
	 */
	metadata?: VectorMetadata;
}

/**
 * Result of `query()` and `rerank()`: one list of matches for a single query,
 * or one list per query vector for a batch.
 *
 * Replaces the generated `QueryResponse`, whose `results` the generator emits
 * as `{}` because the schema is an `anyOf` of the two array shapes.
 */
export interface QueryResponse extends Omit<GeneratedQueryResponse, "results"> {
	results: QueryResultItem[] | QueryResultItem[][];
}

/**
 * BM25 scorer config a collection reports, from `bm25()` and `describe()`.
 */
export interface BM25Description {
	k1: number;
	b: number;
	analyzerVersion?: string | null;
}

/**
 * Result of `Collection.describe()`: the collection's configuration and state
 * from one describe call.
 */
export interface CollectionDescription {
	collectionName: string;
	/** @deprecated Use `collectionName`, which holds the same value. */
	indexName: string;
	/** Index type, for example `disk_ivf`. */
	indexType: string;
	/**
	 * `0` until the first upsert when the collection was created without an
	 * explicit `dimension`.
	 */
	dimension: number;
	metric: string;
	storagePrecision: "float32" | "float16" | "tq12" | "tq8" | "tq6" | "tq4";
	/** `1` until the collection is trained. */
	nLists: number;
	/**
	 * `training` only while a train is running; a collection waiting in the
	 * service's training queue still reports `untrained` or `trained`.
	 */
	trainingState: "untrained" | "training" | "trained";
	/**
	 * Overridden fields as `{ filterable, pattern, fullText }`, plus
	 * `$default: { filterable: false }` under the allowlist posture. `{}` when
	 * the collection uses the default index-everything posture.
	 */
	metadataSchema: { [field: string]: MetadataFieldPolicy };
	/** `null` when the collection has no `fullText` field. */
	bm25: BM25Description | null;
	/** Present only when the collection was created with an embedding model. */
	embeddingModel?: string;
}

/** @deprecated Use `CollectionDescription`. */
export type IndexDescription = CollectionDescription;

/**
 * Result of `Client.getTrainingStatus()`.
 */
export interface TrainingStatus {
	/** Collections training now or queued to train. */
	trainingCollections: string[];
	/** Collections queued to train. */
	queuedCollections: string[];
	/** The collection training now, or `""` when none is. */
	currentlyTraining: string;
	/** Whether the service's training worker is running. */
	workerRunning: boolean;
	/** @deprecated Use `trainingCollections`, which holds the same names. */
	trainingIndexes: string[];
	/** @deprecated Use `queuedCollections`, which holds the same names. */
	queuedIndexes: string[];
}

/**
 * One entry of `Client.listEmbeddingModels()`.
 */
export interface EmbeddingModel {
	name: string;
	/** Pinned upstream revision of the model's weights. */
	revision: string;
	dimension: number;
	maxSeqLength: number;
	/** Whether the model's vectors are unit length, so cosine and inner product rank alike. */
	normalize: boolean;
}

/**
 * Type guard to check if a value is a valid JSON value
 * Handles circular references by tracking visited objects
 */
export function isJsonValue(
	value: unknown,
	visited: WeakSet<object> = new WeakSet(),
): value is JsonValue {
	if (value === null) return true;

	const type = typeof value;
	if (type === "string" || type === "number" || type === "boolean") {
		return true;
	}

	if (Array.isArray(value)) {
		// Check for circular reference
		if (visited.has(value)) return false;
		visited.add(value);
		return value.every((item) => isJsonValue(item, visited));
	}

	if (type === "object") {
		const obj = value as object;
		// Check for circular reference
		if (visited.has(obj)) return false;
		visited.add(obj);
		return Object.values(obj).every((item) => isJsonValue(item, visited));
	}

	return false;
}

/**
 * Type guard to check if an error is an Error instance
 */
export function isError(error: unknown): error is Error {
	return error instanceof Error;
}

/**
 * Helper to safely extract error message from unknown error
 */
export function getErrorMessage(error: unknown): string {
	if (isError(error)) {
		return error.message;
	}
	if (typeof error === "string") {
		return error;
	}
	return String(error);
}
