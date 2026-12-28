import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import type { Context } from "../helpers/suite";

// Synthetic self-signed CA and its public test-only key. The CONNECT fixture
// cannot resolve DNS or connect anywhere except the local ephemeral TLS port.
export const fixtureTls = {
	cert: `-----BEGIN CERTIFICATE-----
MIIBijCCATGgAwIBAgIULB+QGu9hyju35+jgGkCc4GjkwVYwCgYIKoZIzj0EAwIw
ADAeFw0yMDAxMDEwMDAwMDBaFw00NjAxMDEwMDAwMDBaMAAwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAARI5tEr/S6cFIjiysT5jN4VjUnkfM1H26XpSFUDUcyVwoDl
0tTFVj6ivHDYeS9o+ITDqV3UXQG0KuXYINYJd8eNo4GIMIGFMB0GA1UdDgQWBBTt
znMSGb5wavM1rRb73mHFw+4rMzAPBgNVHRMBAf8EBTADAQH/MFMGA1UdEQRMMEqC
GG1vZGVscy5hc2NlbmQuaHVhd2VpLmNvbYIfcmVkaXJlY3QuYXNjZW5kLmZpeHR1
cmUuaW52YWxpZIINb3BlbnJvdXRlci5haTAKBggqhkjOPQQDAgNHADBEAiBrVu4l
MRru+XWBE2t4n7TanRWpbCE0u+Ma98TMu3P9MQIgVhtDv5lONRWSZrJEcR7Pdavo
sC5hAdNthCD/4IAKxUA=
-----END CERTIFICATE-----`,
	key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgPX7Aj4Q9de8rgR1Q
33dEo6Fkxvqr2tqH7yR7QgUNjzihRANCAARI5tEr/S6cFIjiysT5jN4VjUnkfM1H
26XpSFUDUcyVwoDl0tTFVj6ivHDYeS9o+ITDqV3UXQG0KuXYINYJd8eN
-----END PRIVATE KEY-----`,
};

export async function connectProxy(t: Context, tlsOrigin: string, hosts: string[]) {
	const tlsPort = Number(new URL(tlsOrigin).port);
	const allowed = new Set(hosts.map(host => `${host}:443`));
	const requested: string[] = [];
	const sockets = new Set<Duplex>();
	const proxy = http.createServer((_request, response) => response.writeHead(502).end());
	proxy.on("connect", (request, client, head) => {
		if (!request.url || !allowed.has(request.url)) {
			client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
			return;
		}
		requested.push(request.url);
		const upstream = net.connect({ host: "127.0.0.1", port: tlsPort });
		sockets.add(client).add(upstream);
		client.once("error", () => upstream.destroy());
		upstream.once("error", () => client.destroy());
		client.once("close", () => {
			sockets.delete(client);
			upstream.destroy();
		});
		upstream.once("close", () => {
			sockets.delete(upstream);
			client.destroy();
		});
		upstream.once("connect", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			client.pipe(upstream).pipe(client);
		});
	});
	const listening = Promise.withResolvers<void>();
	proxy.once("error", listening.reject);
	proxy.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	t.defer(async () => {
		for (const socket of sockets) socket.destroy();
		const closed = Promise.withResolvers<void>();
		proxy.close(error => (error ? closed.reject(error) : closed.resolve()));
		await closed.promise;
	});
	const address = proxy.address();
	if (!address || typeof address === "string") throw new Error("Loopback CONNECT proxy did not publish a TCP port");
	return { origin: `http://127.0.0.1:${address.port}`, requested };
}
