import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  generateDeviceKeyPair,
  type NodeRegisterPayload,
} from "@metis/protocol";
import {
  startNodeTunnelClient,
  type NodeTunnelClient,
} from "@metis/agent-server";
import { createHubServer } from "../dist/server.js";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function registration(nodeId: string, name = nodeId): NodeRegisterPayload {
  return {
    nodeId,
    name,
    platform: "linux",
    arch: "x64",
    dshVersion: "0.2.2-rc.5",
    metisVersion: "0.1.0",
    tags: [],
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function waitForOnline(registry: {
  list(): readonly unknown[];
}): Promise<void> {
  for (let i = 0; i < 100 && registry.list().length === 0; i++) await sleep(20);
  assert.equal(registry.list().length, 1, "node did not establish its tunnel");
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function rawRequest(port: number, request: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.on("error", reject);
  });
}

test("chunked request bodies reach the node with their exact decoded bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-chunked-tunnel-"));
  let received: Buffer | undefined;
  const node = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received = Buffer.concat(chunks);
    res.writeHead(200, {
      "content-length": received.length,
      connection: "close",
    });
    res.end(received);
  });
  const nodePort = await listen(node);
  const {
    server: hub,
    registry,
    tunnels,
  } = createHubServer({
    nodeSecret: "cluster-secret",
    disableAuth: true,
    nodePinsFile: join(dir, "hub-nodes.json"),
  });
  const hubPort = await listen(hub);
  let client: NodeTunnelClient | undefined;

  try {
    client = startNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${hubPort}`,
      hubToken: "cluster-secret",
      register: registration("chunked-node"),
      identity: generateDeviceKeyPair(),
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    });
    await waitForOnline(registry);

    const response = await rawRequest(
      hubPort,
      "POST /nodes/chunked-node/echo HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${hubPort}\r\n` +
        "Transfer-Encoding: chunked\r\n" +
        "Connection: close\r\n\r\n" +
        "5\r\nhello\r\n" +
        "6\r\n world\r\n" +
        "0\r\n\r\n",
    );

    assert.match(response, /^HTTP\/1\.1 200/u);
    assert.deepEqual(received, Buffer.from("hello world"));
  } finally {
    client?.close();
    tunnels.close();
    await closeServer(hub);
    await closeServer(node);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proxied HTTP requests release their tunnel streams", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-tunnel-stream-quota-"));
  const node = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", connection: "close" });
    res.end("ok");
  });
  const nodePort = await listen(node);
  const {
    server: hub,
    registry,
    tunnels,
  } = createHubServer({
    nodeSecret: "cluster-secret",
    disableAuth: true,
    nodePinsFile: join(dir, "hub-nodes.json"),
  });
  const hubPort = await listen(hub);
  let client: NodeTunnelClient | undefined;

  try {
    client = startNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${hubPort}`,
      hubToken: "cluster-secret",
      register: registration("stream-quota-node"),
      identity: generateDeviceKeyPair(),
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    });
    await waitForOnline(registry);

    // yamux allows 1000 outbound streams per tunnel by default; each proxied
    // HTTP request must retire its stream or later requests fail with
    // "max outbound streams exceeded".
    for (let i = 0; i < 1_005; i++) {
      const response = await fetch(
        `http://127.0.0.1:${hubPort}/nodes/stream-quota-node/echo?i=${i}`,
      );
      assert.equal(response.status, 200, `request ${i} failed`);
      assert.equal(await response.text(), "ok");
    }
  } finally {
    client?.close();
    tunnels.close();
    await closeServer(hub);
    await closeServer(node);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a different key cannot impersonate a pinned node or supersede its live tunnel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-tofu-impersonation-"));
  const legitimate = generateDeviceKeyPair();
  const foreign = generateDeviceKeyPair();
  const node = createServer((_req, res) => {
    res.writeHead(200, { "content-length": 10, connection: "close" });
    res.end("legitimate");
  });
  const nodePort = await listen(node);
  const {
    server: hub,
    registry,
    tunnels,
  } = createHubServer({
    nodeSecret: "cluster-secret",
    disableAuth: true,
    nodePinsFile: join(dir, "hub-nodes.json"),
  });
  const hubPort = await listen(hub);
  const hubUrl = `http://127.0.0.1:${hubPort}`;
  let legitimateClient: NodeTunnelClient | undefined;
  let foreignClient: NodeTunnelClient | undefined;
  let foreignOnline = false;

  try {
    legitimateClient = startNodeTunnelClient({
      hubUrl,
      hubToken: "cluster-secret",
      register: registration("pinned-node", "Legitimate"),
      identity: legitimate,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    });
    await waitForOnline(registry);

    foreignClient = startNodeTunnelClient({
      hubUrl,
      hubToken: "cluster-secret",
      register: registration("pinned-node", "Foreign"),
      identity: foreign,
      localOrigin: () => "http://127.0.0.1:1",
      onStatusChange: (online) => {
        if (online) foreignOnline = true;
      },
    });
    for (let i = 0; i < 50 && !foreignOnline; i++) await sleep(20);

    assert.equal(
      foreignOnline,
      false,
      "foreign identity was accepted for a pinned nodeId",
    );
    const response = await fetch(`${hubUrl}/nodes/pinned-node/identity`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "legitimate");
  } finally {
    foreignClient?.close();
    legitimateClient?.close();
    tunnels.close();
    await closeServer(hub);
    await closeServer(node);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same node key can replace its live tunnel on reconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-tofu-reconnect-"));
  const identity = generateDeviceKeyPair();
  const firstNode = createServer((_req, res) => res.end("first"));
  const secondNode = createServer((_req, res) => res.end("second"));
  const firstPort = await listen(firstNode);
  const secondPort = await listen(secondNode);
  const {
    server: hub,
    registry,
    tunnels,
  } = createHubServer({
    nodeSecret: "cluster-secret",
    disableAuth: true,
    nodePinsFile: join(dir, "hub-nodes.json"),
  });
  const hubPort = await listen(hub);
  const hubUrl = `http://127.0.0.1:${hubPort}`;
  let firstClient: NodeTunnelClient | undefined;
  let secondClient: NodeTunnelClient | undefined;
  let secondOnline = false;

  try {
    firstClient = startNodeTunnelClient({
      hubUrl,
      hubToken: "cluster-secret",
      register: registration("reconnect-node"),
      identity,
      localOrigin: () => `http://127.0.0.1:${firstPort}`,
    });
    await waitForOnline(registry);

    secondClient = startNodeTunnelClient({
      hubUrl,
      hubToken: "cluster-secret",
      register: registration("reconnect-node"),
      identity,
      localOrigin: () => `http://127.0.0.1:${secondPort}`,
      onStatusChange: (online) => {
        if (online) secondOnline = true;
      },
    });
    for (let i = 0; i < 100 && !secondOnline; i++) await sleep(20);
    assert.equal(secondOnline, true, "same-key reconnect was rejected");
    firstClient.close();
    firstClient = undefined;

    const response = await fetch(`${hubUrl}/nodes/reconnect-node/identity`);
    assert.equal(await response.text(), "second");
  } finally {
    firstClient?.close();
    secondClient?.close();
    tunnels.close();
    await closeServer(hub);
    await closeServer(firstNode);
    await closeServer(secondNode);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node key pinning survives a hub restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-tofu-restart-"));
  const pinsFile = join(dir, "hub-nodes.json");
  const identity = generateDeviceKeyPair();
  const node = createServer((_req, res) => res.end("ok"));
  const nodePort = await listen(node);
  let hub: Server | undefined;
  let tunnels: { close(): void } | undefined;
  let client: NodeTunnelClient | undefined;
  let foreignClient: NodeTunnelClient | undefined;
  let foreignOnline = false;

  try {
    const first = createHubServer({
      nodeSecret: "cluster-secret",
      disableAuth: true,
      nodePinsFile: pinsFile,
    });
    hub = first.server;
    tunnels = first.tunnels;
    const firstPort = await listen(first.server);
    client = startNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${firstPort}`,
      hubToken: "cluster-secret",
      register: registration("persistent-node"),
      identity,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    });
    await waitForOnline(first.registry);
    client.close();
    client = undefined;
    first.tunnels.close();
    await closeServer(first.server);
    hub = undefined;
    tunnels = undefined;

    const pins = JSON.parse(readFileSync(pinsFile, "utf8")) as {
      nodes?: Record<string, { fingerprint?: string }>;
    };
    assert.equal(typeof pins.nodes?.["persistent-node"]?.fingerprint, "string");

    const second = createHubServer({
      nodeSecret: "cluster-secret",
      disableAuth: true,
      nodePinsFile: pinsFile,
    });
    hub = second.server;
    tunnels = second.tunnels;
    const secondPort = await listen(second.server);
    client = startNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${secondPort}`,
      hubToken: "cluster-secret",
      register: registration("persistent-node"),
      identity,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    });
    await waitForOnline(second.registry);

    foreignClient = startNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${secondPort}`,
      hubToken: "cluster-secret",
      register: registration("persistent-node", "Foreign"),
      identity: generateDeviceKeyPair(),
      localOrigin: () => "http://127.0.0.1:1",
      onStatusChange: (online) => {
        if (online) foreignOnline = true;
      },
    });
    for (let i = 0; i < 50 && !foreignOnline; i++) await sleep(20);
    assert.equal(
      foreignOnline,
      false,
      "pinning was not enforced after hub restart",
    );
  } finally {
    foreignClient?.close();
    client?.close();
    tunnels?.close();
    if (hub) await closeServer(hub);
    await closeServer(node);
    rmSync(dir, { recursive: true, force: true });
  }
});
