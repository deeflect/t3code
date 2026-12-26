import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeNet from "node:net";
import type * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { attachProxyClient, DnsLookup, publicProxy } from "./publicProxy.ts";

const OWN_PUBLIC_IPV4 = "198.51.100.7";
const MAX_EARLY_BYTES = 64 * 1024;
const MAX_HANDSHAKE_BYTES = 2 + 255 + 7 + 255 + MAX_EARLY_BYTES;

const ipv4Target = (address: string, port: number) => {
  const target = Buffer.alloc(7);
  target[0] = 1;
  address.split(".").forEach((octet, index) => (target[1 + index] = Number(octet)));
  target.writeUInt16BE(port, 5);
  return target;
};

const domainTarget = (host: string, port: number) => {
  const name = Buffer.from(host, "latin1");
  const target = Buffer.alloc(4 + name.length);
  target[0] = 3;
  target[1] = name.length;
  name.copy(target, 2);
  target.writeUInt16BE(port, 2 + name.length);
  return target;
};

const toHexPair = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const connectedSocketPair = Effect.acquireRelease(
  Effect.callback<{
    readonly server: NodeNet.Server;
    readonly client: NodeNet.Socket;
    readonly peer: NodeNet.Socket;
  }>((resume) => {
    let clientSocket: NodeNet.Socket | undefined;
    let peerSocket: NodeNet.Socket | undefined;
    const maybeDone = () => {
      if (clientSocket && peerSocket) {
        resume(Effect.succeed({ server, client: clientSocket, peer: peerSocket }));
      }
    };
    const server = NodeNet.createServer((accepted) => {
      peerSocket = accepted;
      maybeDone();
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const connected = NodeNet.connect(port, "127.0.0.1", () => {
        clientSocket = connected;
        maybeDone();
      });
      connected.on("error", () => {});
    });
  }),
  ({ server, client, peer }) =>
    Effect.callback<void>((resume) => {
      client.destroy();
      peer.destroy();
      server.close(() => resume(Effect.void));
    }),
);

const sendRawAndWaitClose = (proxyPort: number, chunks: ReadonlyArray<Buffer>) =>
  Effect.callback<Buffer>((resume) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      for (const chunk of chunks) {
        if (socket.destroyed) break;
        socket.write(chunk);
      }
    });
    socket.on("error", () => {});
    const received: Array<Buffer> = [];
    socket.on("data", (chunk) => {
      received.push(chunk);
    });
    socket.on("close", () => resume(Effect.succeed(Buffer.concat(received))));
  });

const connectThrough = (proxyPort: number, target: Buffer) =>
  Effect.callback<{ readonly code: number; readonly socket: NodeNet.Socket }>((resume) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), target]));
    });
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 12) resume(Effect.succeed({ code: received[3]!, socket }));
    });
    socket.on("close", () => resume(Effect.succeed({ code: received[3] ?? -1, socket })));
  });

describe("publicProxy bounds and networkInterfaces reuse", () => {
  it.effect("rejects non-SOCKS5 greetings immediately without waiting for declared methods", () =>
    Effect.gen(function* () {
      const { port } = yield* publicProxy;
      const received = yield* sendRawAndWaitClose(port, [Buffer.from([4, 255])]);
      expect(received).toEqual(Buffer.from([5, 0xff]));
    }),
  );

  it.effect("disconnects oversized pre-greeting and pre-request payloads immediately", () =>
    Effect.gen(function* () {
      let lookupCalls = 0;
      const track = (socket: NodeNet.Socket) => {
        socket.on("error", () => socket.destroy());
        return socket;
      };

      const preGreetingPair = yield* connectedSocketPair;
      attachProxyClient(preGreetingPair.peer, {
        track,
        fakeIpHosts: new Map(),
        networkInterfaces: () => ({}),
        dnsLookup: async () => {
          lookupCalls += 1;
          return [];
        },
      });
      preGreetingPair.peer.emit(
        "data",
        Buffer.concat([Buffer.from([5, 255]), Buffer.alloc(MAX_HANDSHAKE_BYTES, 1)]),
      );
      expect(preGreetingPair.peer.destroyed).toBe(true);

      const preRequestPair = yield* connectedSocketPair;
      attachProxyClient(preRequestPair.peer, {
        track,
        fakeIpHosts: new Map(),
        networkInterfaces: () => ({}),
        dnsLookup: async () => {
          lookupCalls += 1;
          return [];
        },
      });
      preRequestPair.peer.emit("data", Buffer.from([5, 1, 0]));
      expect(preRequestPair.peer.destroyed).toBe(false);
      preRequestPair.peer.emit("data", Buffer.from([5, 1, 0, 3, 255, 97, 98]));
      expect(preRequestPair.peer.destroyed).toBe(false);
      preRequestPair.peer.emit("data", Buffer.alloc(MAX_EARLY_BYTES + 262, 97));
      expect(preRequestPair.peer.destroyed).toBe(true);
      expect(lookupCalls).toBe(0);
    }),
  );

  it.effect(
    "disconnects single-chunk pipelined greeting + request + >MAX_EARLY_BYTES early payload immediately",
    () =>
      Effect.gen(function* () {
        let lookupCalls = 0;
        let networkInterfacesCalls = 0;
        const track = (socket: NodeNet.Socket) => {
          socket.on("error", () => socket.destroy());
          return socket;
        };

        const pair = yield* connectedSocketPair;
        attachProxyClient(pair.peer, {
          track,
          fakeIpHosts: new Map(),
          networkInterfaces: () => {
            networkInterfacesCalls += 1;
            return {};
          },
          dnsLookup: async () => {
            lookupCalls += 1;
            return [];
          },
        });
        pair.peer.emit(
          "data",
          Buffer.concat([
            Buffer.from([5, 1, 0]),
            Buffer.from([5, 1, 0]),
            ipv4Target("127.0.0.1", 80),
            Buffer.alloc(MAX_EARLY_BYTES + 1),
          ]),
        );
        expect(pair.peer.destroyed).toBe(true);
        expect(lookupCalls).toBe(0);
        expect(networkInterfacesCalls).toBe(0);

        let resolveDns: (() => void) | undefined;
        const { port } = yield* publicProxy.pipe(
          Effect.provideService(DnsLookup, async () => {
            await new Promise<void>((resolve) => {
              resolveDns = resolve;
            });
            return [];
          }),
        );
        const received = yield* sendRawAndWaitClose(port, [
          Buffer.concat([
            Buffer.from([5, 1, 0]),
            Buffer.from([5, 1, 0]),
            domainTarget("slow-early.example", 80),
            Buffer.alloc(MAX_EARLY_BYTES + 1),
          ]),
        ]);
        resolveDns?.();
        expect(received.length).toBeLessThanOrEqual(2);
      }),
  );

  it.effect(
    "queries networkInterfaces at most once per multi-IP lookup including embedded IPv4",
    () =>
      Effect.gen(function* () {
        let networkInterfacesCalls = 0;
        const interfaces: ReturnType<typeof NodeOS.networkInterfaces> = {
          "t3-test": [
            {
              address: OWN_PUBLIC_IPV4,
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: `${OWN_PUBLIC_IPV4}/24`,
            },
          ],
        };
        const { port } = yield* publicProxy.pipe(
          Effect.provideService(HostProcess.NetworkInterfaces, () => {
            networkInterfacesCalls += 1;
            return interfaces;
          }),
          Effect.provideService(DnsLookup, async () => [
            { address: "64:ff9b::c633:6401", family: 6 },
            { address: "2002:c633:6402::1", family: 6 },
            { address: "198.51.100.3", family: 4 },
            { address: `64:ff9b::${toHexPair(OWN_PUBLIC_IPV4)}`, family: 6 },
          ]),
        );
        const { code, socket } = yield* connectThrough(
          port,
          domainTarget("multi-ip-nat64.example", 80),
        );
        socket.destroy();
        expect(code).toBe(2);
        expect(networkInterfacesCalls).toBe(1);
      }),
  );
});
