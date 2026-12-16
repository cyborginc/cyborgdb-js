/**
 * Entry point for the `cyborgdb` package.
 *
 * Everything reachable from here must run on Node, in browsers, and on Edge
 * runtimes (Vercel Edge, Cloudflare Workers), which provide no Node builtins.
 * The LangChain integration is deliberately *not* re-exported: it imports
 * `@langchain/core`, an optional peer dependency, so pulling it in here would
 * make the whole package fail to import for anyone who hasn't installed it.
 * Import it from `cyborgdb/integrations/langchain` instead.
 */

import type {
	CollectionOperationRequest,
	CreateCollectionRequest,
	QueryRequest,
} from "./models";

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const VERSION = require("../package.json").version;

// Main SDK exports
export { type CollectionSettings, CyborgDB as Client } from "./client";
// Export sample dataset loader
export {
	DEFAULT_SAMPLE_DATASET,
	type LoadSampleDatasetOptions,
	loadSampleDataset,
	SAMPLE_DATASETS_BASE_URL,
	type SampleDataset,
	type SampleFilter,
} from "./datasets";
// Export demo utilities
export { getDemoApiKey } from "./demo";
export { Collection, EncryptedIndex } from "./encryptedIndex";
// Export the typed error classes
export {
	CyborgDBAuthenticationError,
	CyborgDBConflictError,
	CyborgDBError,
	type CyborgDBErrorContext,
	CyborgDBNotFoundError,
	CyborgDBRateLimitError,
	CyborgDBServiceError,
	CyborgDBTransportError,
	CyborgDBValidationError,
} from "./errors";
// The contract dropped FastAPI's `...Model` suffixes and merged the batch query
// shape into QueryRequest (queryVectors takes one vector or a list of them).
// The old names stay exported so code written against them keeps compiling.
export type {
	ErrorResponse as ErrorResponseModel,
	GetResponse as GetResponseModel,
} from "./models";
export type BatchQueryRequest = Omit<QueryRequest, "queryVectors"> & {
	queryVectors: number[][];
};
/** @deprecated Use `CreateCollectionRequest`. */
export type CreateIndexRequest = CreateCollectionRequest;
/** @deprecated Use `CollectionOperationRequest`. */
export type IndexOperationRequest = CollectionOperationRequest;
// Export commonly used types and interfaces
export {
	BM25Config,
	CollectionOperationRequest,
	CreateCollectionRequest,
	DeleteRequest,
	FieldError,
	GetRequest,
	MetadataFieldPolicy,
	MetadataResult,
	QueryResultItem,
	TrainRequest,
	UpsertRequest,
} from "./models";
// Export custom strongly-typed interfaces
export {
	BM25Description,
	CollectionDescription,
	DeleteResponse,
	EmbeddingModel,
	FilterExpression,
	FilterOperator,
	FilterValue,
	GetResultItem,
	getErrorMessage,
	HealthResponse,
	IndexDescription,
	isError,
	isJsonValue,
	JsonArray,
	JsonObject,
	JsonPrimitive,
	JsonValue,
	QueryResponse,
	TrainingStatus,
	TrainResponse,
	UpsertResponse,
	VectorItem,
	VectorMetadata,
} from "./types";
