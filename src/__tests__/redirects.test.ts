/**
 * The client never follows a redirect, to another origin or the same one, so
 * X-API-Key and X-Encryption-Key never reach where it points. The 3xx is raised as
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
			const location = `http://localhost:${target.port}/v1/collections/list`;
			const origin = await listen((_req, res) => {
				res.writeHead(code, { Location: location });
				res.end();
			});
			servers.push(target.server, origin.server);

			const client = new CyborgDB({
				baseUrl: `http://127.0.0.1:${origin.port}`,
				apiKey: "k",
			});
			const err = await client.listCollections().catch((e: unknown) => e);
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
				res.writeHead(307, { Location: "/v1/collections/list" });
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
		const err = await client.listCollections().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CyborgDBError);
		expect(followed).toBe(false);
	});
});

// Node's fetch holds a connection until its body is read or cancelled. When
// the released connection then closes differs by Node version (22 pools it for
// a few idle seconds, 24 closes it at once), so this checks the cancel itself.
test("a refused redirect's body is cancelled, releasing the connection", async () => {
	const server = createServer((_req, res) => {
		res.writeHead(307, { Location: "http://localhost:1/v1/collections/list" });
		res.end("redirect body");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const cancel = jest.spyOn(ReadableStream.prototype, "cancel");
	try {
		const { port } = server.address() as AddressInfo;
		const client = new CyborgDB({
			baseUrl: `http://127.0.0.1:${port}`,
			apiKey: "k",
		});
		await expect(client.listCollections()).rejects.toBeInstanceOf(
			CyborgDBError,
		);
		expect(cancel).toHaveBeenCalled();
	} finally {
		cancel.mockRestore();
		server.closeAllConnections();
		server.close();
	}
});
