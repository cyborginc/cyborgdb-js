/**
 * The client never follows a redirect, to another origin or the same one, so
 * X-API-Key and X-Index-Key never reach where it points. The 3xx is raised as
 * a CyborgDBError naming the target. Matches cyborgdb-py and cyborgdb-go.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CyborgDB } from "../client";
import { CyborgDBError } from "../errors";

function listen(
	handler: (
		req: IncomingMessage,
		res: import("node:http").ServerResponse,
	) => void,
): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer(handler);
		server.listen(0, "127.0.0.1", () =>
			resolve({ server, port: (server.address() as AddressInfo).port }),
		);
	});
}

describe("redirects", () => {
	const servers: Server[] = [];
	afterEach(() => {
		for (const s of servers.splice(0)) s.close();
	});

	test.each([307, 308, 302])(
		"a %i to another origin is refused and the target sees nothing",
		async (code) => {
			const seen: IncomingMessage[] = [];
			const target = await listen((req, res) => {
				seen.push(req);
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ indexes: [] }));
			});
			const location = `http://localhost:${target.port}/v1/indexes/list`;
			const origin = await listen((_req, res) => {
				res.writeHead(code, { Location: location });
				res.end();
			});
			servers.push(target.server, origin.server);

			const client = new CyborgDB({
				baseUrl: `http://127.0.0.1:${origin.port}`,
				apiKey: "k",
			});
			const err = await client.listIndexes().catch((e: unknown) => e);
			expect(err).toBeInstanceOf(CyborgDBError);
			expect((err as CyborgDBError).statusCode).toBe(code);
			expect((err as Error).message).toContain(location);
			expect(seen).toHaveLength(0);
		},
	);

	test("a same-origin redirect is not followed either", async () => {
		let followed = false;
		const server = await listen((req, res) => {
			if (req.url?.startsWith("/old/")) {
				res.writeHead(307, { Location: "/v1/indexes/list" });
				res.end();
				return;
			}
			followed = true;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ indexes: [] }));
		});
		servers.push(server.server);

		const client = new CyborgDB({
			baseUrl: `http://127.0.0.1:${server.port}/old`,
			apiKey: "k",
		});
		const err = await client.listIndexes().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CyborgDBError);
		expect(followed).toBe(false);
	});
});

test("a refused redirect's body is released, so no connection is left open", async () => {
	const open = new Set<import("node:net").Socket>();
	// A body large enough that undici can't have read it all ahead of time.
	const body = "x".repeat(1 << 20);
	const server = createServer((_req, res) => {
		res.writeHead(307, {
			Location: "http://localhost:1/v1/indexes/list",
			"Content-Length": String(body.length),
		});
		res.end(body);
	});
	server.on("connection", (socket) => {
		open.add(socket);
		socket.on("close", () => open.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = server.address() as AddressInfo;
		const client = new CyborgDB({
			baseUrl: `http://127.0.0.1:${port}`,
			apiKey: "k",
		});
		for (let i = 0; i < 3; i++) {
			await expect(client.listIndexes()).rejects.toBeInstanceOf(CyborgDBError);
		}
		// A released body frees its socket; an unread one holds it open.
		for (let waited = 0; open.size > 0 && waited < 2000; waited += 50) {
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(open.size).toBe(0);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});
