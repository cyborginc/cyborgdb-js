<p align="center">
  <a href="https://www.cyborg.co">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/cyborginc/cyborgdb-js/main/assets/cyborgdb-logo-dark.svg">
      <img src="https://raw.githubusercontent.com/cyborginc/cyborgdb-js/main/assets/cyborgdb-logo-light.svg" alt="CyborgDB" width="320">
    </picture>
  </a>
</p>

# CyborgDB JavaScript/TypeScript SDK

![NPM Version](https://img.shields.io/npm/v/cyborgdb)
![NPM License](https://img.shields.io/npm/l/cyborgdb)
![Node Current](https://img.shields.io/node/v/cyborgdb)

The **CyborgDB JavaScript/TypeScript SDK** is the JavaScript/TypeScript client for [CyborgDB](https://www.cyborg.co), an encrypted vector database from Cyborg Inc. CyborgDB performs vector search on encrypted data (encryption-in-use) and is self-hosted in your environment: Cyborg Inc. never receives your keys, vectors, or queries. The backing store holds only ciphertext, and only the final top-k candidates are decrypted, transiently, to rerank. Built with TypeScript, it ships full type definitions for JavaScript and TypeScript apps.

This SDK talks to `cyborgdb-service`, which you self-host alongside your app. The [Quickstart](https://docs.cyborg.co/quickstart) starts the service and reaches a first query in a few minutes.

## Key Features

- **Encryption-in-use**: Search runs over ciphertext; only the final top-k candidates are decrypted, transiently, in the service to rerank
- **Encrypted ANN**: Disk-backed encrypted DiskIVF index ([benchmarks](https://www.cyborg.co/performance))
- **Filters on encrypted metadata**: Combine vector similarity with equality and range predicates in a single request
- **BYOK / HYOK**: Wrap per-collection keys with AWS KMS or AWS Secrets Manager, or hold the key client-side — you control the key material
- **Per-tenant key isolation**: Per-collection, per-user keys with cryptographic RBAC; revoke a user and their keys are erased
- **TypeScript-first API**: Complete type definitions and IntelliSense for JavaScript and TypeScript apps

## Getting Started

To get started in minutes, check out our [Quickstart Guide](https://docs.cyborg.co/quickstart).

### Installation

1. Install [cyborgdb-service](https://hub.docker.com/r/cyborginc/cyborgdb-service) — the [Docker quickstart](https://docs.cyborg.co/versions/latest/service/guides/intro/quickstart-docker) walks through it:

```bash
# Pull the CyborgDB Service image
docker pull cyborginc/cyborgdb-service
```

2. Install `cyborgdb` SDK:

```bash
# Install the CyborgDB TypeScript SDK
npm install cyborgdb
```

### Usage

```typescript
import { Client } from 'cyborgdb';

// Initialize the client
const client = new Client({ 
  baseUrl: 'http://localhost:8000', 
  apiKey: 'your-api-key' // optional; only if the service was started with one
});

// Generate a 32-byte encryption key
const encryptionKey = client.generateKey();

// Create an encrypted collection
const collection = await client.createCollection({
  collectionName: 'my-collection',
  encryptionKey,
});

// Add encrypted vector items
const items = [
  {
    id: 'doc1',
    vector: [0.1, 0.2, 0.3, /* ... 128 dimensions */],
    document: 'Hello world!',
    metadata: { category: 'greeting', language: 'en' }
  },
  {
    id: 'doc2', 
    vector: [0.4, 0.5, 0.6, /* ... 128 dimensions */],
    document: 'Bonjour le monde!',
    metadata: { category: 'greeting', language: 'fr' }
  }
];

await collection.upsert({ items });

// Query the encrypted collection
const queryVector = [0.1, 0.2, 0.3, /* ... 128 dimensions */];
const results = await collection.query({
  queryVectors: queryVector,
  topK: 10,
  include: ['distance']
});

// Print the results
results.results.flat().forEach(result => {
  console.log(`ID: ${result.id}, Distance: ${result.distance}`);
});
```

### Advanced Usage

#### Batch Queries

```typescript
// Search with multiple query vectors simultaneously
const queryVectors = [
  [0.1, 0.2, 0.3, /* ... */],
  [0.4, 0.5, 0.6, /* ... */]
];

const batchResults = await collection.query({
  queryVectors: queryVectors,
  topK: 5
});
```

#### Metadata Filtering

```typescript
// Search with metadata filters
const results = await collection.query({
  queryVectors: queryVector,
  topK: 10,
  nProbes: 1,
  greedy: false,
  filters: { category: 'greeting', language: 'en' },
  include: ['distance', 'metadata']
});
```

#### Inspecting Collections and the Service

```typescript
// Configuration and state of a collection, from one call
const info = await collection.describe();
// { collectionName, indexType, dimension, metric, storagePrecision, nLists,
//   trainingState: 'untrained' | 'training' | 'trained',
//   metadataSchema, bm25, embeddingModel? }

// Number of vectors stored in the collection
const count = await collection.getNumVectors();

// The service's training queue: which collections are training or queued
const { trainingCollections, queuedCollections, currentlyTraining, workerRunning } =
  await client.getTrainingStatus();

// Embedding models the service can embed with: [{ name, dimension, maxSeqLength }, ...]
const models = await client.listEmbeddingModels();
```

`embeddingModel` is present only when the collection was created with one.

#### Bring Your Own Key (BYOK) via KMS

Collections can be encrypted under a key managed by a KMS instead of one held by
the SDK. The KMS entries (`kms.registry`) are configured **server-side** in the
cyborgdb-service YAML and referenced by name via `kmsName`. The SDK has no KMS
management surface — see the [KMS and BYOK guide](https://docs.cyborg.co/versions/latest/service/guides/advanced/kms-byok)
for operator/customer setup.

There are two key-management modes — supply **exactly one** of `encryptionKey` /
`kmsName`:

```typescript
// Mode 1 — SDK-managed (default): the SDK supplies the 32-byte key.
const encryptionKey = client.generateKey();
const collection = await client.createCollection({
  collectionName: 'my-collection',
  encryptionKey,
});
// Loading requires the same key:
await client.loadCollection({ collectionName: 'my-collection', encryptionKey });

// Mode 2 — KMS-managed: the service generates and wraps the key.
// Pass a `kmsName` that references a registry entry (`aws-kms` or
// `aws`/Secrets Manager) and omit `encryptionKey`.
const kmsCollection = await client.createCollection({
  collectionName: 'tenant-acme',
  kmsName: 'customer-acme',
});
// No key needed to load — the service resolves it from its KMS:
await client.loadCollection({ collectionName: 'tenant-acme' });
```

At least one of `encryptionKey` / `kmsName` is required on `createCollection`, and you
must not supply both — the service rejects that with a 400 (the named slot
already determines the key source). Mode 1 is recorded server-side as
`provider: none`; `none` is not a registry slot you reference by name. The
LangChain integration accepts the same `kmsName` option in its store config.

#### Names renamed in v0.19

v0.19 renames indexes to collections, the index key to the encryption key, and
an item's contents to its document. The old names still work and emit a
`DeprecationWarning` (once per name) naming the replacement; they will be
removed in a future release. Passing an old name together with its new one
throws a `CyborgDBValidationError`.

| Old name | New name |
| --- | --- |
| `createIndex`, `loadIndex`, `listIndexes` | `createCollection`, `loadCollection`, `listCollections` |
| `EncryptedIndex` | `Collection` |
| `indexName`, `indexKey` | `collectionName`, `encryptionKey` |
| `deleteIndex()`, `getIndexName()` | `deleteCollection()`, `getCollectionName()` |
| `IndexDescription` (type) | `CollectionDescription` |
| item key `contents`, `include: ['contents']` | `document`, `include: ['document']` |
| `upsert({ contents: [...] })` | `upsert({ documents: [...] })` |
| `query({ queryContents })` | `query({ queryDocument })` |
| `CreateIndexRequest`, `IndexOperationRequest` (types) | `CreateCollectionRequest`, `CollectionOperationRequest` |

The deprecated type names alias the new types, fields included: a value typed
`CreateIndexRequest` or `IndexOperationRequest` uses `collectionName` and
`encryptionKey`, and `indexName` / `indexKey` no longer type-check there. The
SDK methods themselves (`createIndex()`, `loadIndex()`, `indexKey:`) still
accept the old names.

Results keep the old keys alongside the new ones for now: `get()` items carry
`contents` next to `document`, `describe()` carries `indexName` next to
`collectionName`, errors carry `indexName` next to `collectionName`, and
`getTrainingStatus()` carries `trainingIndexes` and `queuedIndexes` next to
`trainingCollections` and `queuedCollections`. `getTrainingStatus()` no longer
returns `retrainThreshold`, and nothing replaces it: in JavaScript it reads as
`undefined`, and TypeScript code that uses it no longer compiles. `listIds()`
now returns only `{ ids }`; use `ids.length` for the count.

## Supported runtimes

The SDK ships as a single dependency-free bundle that imports and runs on any JavaScript runtime with `fetch` and Web Crypto:

| Runtime | Supported | Notes |
| --- | --- | --- |
| Node.js | >= 18 | Full functionality, including the on-disk sample-dataset cache. |
| Bun / Deno | Yes | Node-compatible; same functionality as Node. |
| Browsers | Yes (modern) | `verifySsl: false` has no effect. |
| Vercel Edge Runtime | Yes | - |
| Cloudflare Workers | Yes | - |


## Documentation

For more information on CyborgDB, see the [Cyborg Docs](https://docs.cyborg.co).

## License

The CyborgDB JavaScript/TypeScript SDK is licensed under the MIT License.
