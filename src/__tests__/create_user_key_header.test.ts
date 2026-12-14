/**
 * The service takes the index key for user endpoints as the X-Encryption-Key
 * header (a key in the create-user body is rejected since service PR #350).
 */
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { CyborgDB } from "../client";

interface Captured {
	indexKeyHeader: string | undefined;
	body: Record<string, unknown>;
}

const describeBody = JSON.stringify({
	collection_name: "idx",
	is_trained: false,
	index_type: "ivfflat",
	training_state: "untrained",
	storage_precision: "float32",
	dimension: 4,
	metric: "euclidean",
	n_lists: 1,
});

async function serveCreateUser(): Promise<{
	url: string;
	captured: Captured[];
	close: () => Promise<void>;
}> {
	const captured: Captured[] = [];
	const server: Server = createServer(
		(req: IncomingMessage, res: ServerResponse) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				res.writeHead(200, { "Content-Type": "application/json" });
				if (req.url?.endsWith("/v1/collections/describe")) {
					res.end(describeBody);
					return;
				}
				captured.push({
					indexKeyHeader: req.headers["x-encryption-key"] as string | undefined,
					body: JSON.parse(Buffer.concat(chunks).toString()),
				});
				res.end(JSON.stringify({ user_id: "u1", api_key: "cdbk_test" }));
			});
		},
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		captured,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("createUser index key", () => {
	it("sends the key as the X-Encryption-Key header, never in the body", async () => {
		const srv = await serveCreateUser();
		try {
			const client = new CyborgDB({ baseUrl: srv.url, apiKey: "test-key" });
			const encryptionKey = new Uint8Array(32).fill(7);
			const index = await client.loadCollection({
				collectionName: "idx",
				encryptionKey,
			});
			await expect(
				index.createUser({ permissions: ["read"] }),
			).resolves.toEqual({ userId: "u1", apiKey: "cdbk_test" });

			expect(srv.captured).toHaveLength(1);
			expect(srv.captured[0].indexKeyHeader).toBe("07".repeat(32));
			expect(srv.captured[0].body).toEqual({ permissions: ["read"] });
		} finally {
			await srv.close();
		}
	});

	it("omits the header when the index has no SDK-supplied key", async () => {
		const srv = await serveCreateUser();
		try {
			const client = new CyborgDB({ baseUrl: srv.url, apiKey: "test-key" });
			const index = await client.loadCollection({ collectionName: "idx" });
			await index.createUser({ permissions: ["read", "write"] });

			expect(srv.captured).toHaveLength(1);
			expect(srv.captured[0].indexKeyHeader).toBeUndefined();
		} finally {
			await srv.close();
		}
	});
});
