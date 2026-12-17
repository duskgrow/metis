import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  AuthorizedDeviceStore,
  signAuthExchangeRequest,
} from "@metis/protocol";
import type { ServerPresenceFile } from "@metis/server/dist/presence.js";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  DesktopConfigStore,
  PrivateLocalServerManager,
  createNodeRpcAdapter,
  type DesktopNodeItem,
} from "../dist/main.js";

const LIVE_ENABLED = process.env.METIS_LIVE_RPC_TEST === "1";

function resolveServerBinPath(): string {
  const req = createRequire(import.meta.url);
  const serverPkg = req.resolve("@metis/server/package.json");
  return join(dirname(serverPkg), "dist", "bin.js");
}

test(
  "live local @metis/server API-only mode + Ed25519 exchange + real DSH 0.2.2-rc.5 RPCs",
  { skip: !LIVE_ENABLED, timeout: 75_000 },
  async () => {
    const metisHome = mkdtempSync(join(tmpdir(), "metis-live-rpc-"));
    const workDir = join(metisHome, "workspace");
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, "hello.txt"), "hello from metis\n", "utf8");

    const configStore = new DesktopConfigStore(
      join(metisHome, "desktop-config.json"),
    );
    const config = configStore.loadOrInit();
    const authorizedDevicesFile = join(metisHome, "authorized_devices.json");
    const deviceStore = new AuthorizedDeviceStore(authorizedDevicesFile);
    deviceStore.addOrUpdate({
      deviceId: config.deviceId,
      label: config.deviceLabel,
      publicKeyPem: config.publicKeyPem,
      addedAt: Date.now(),
    });

    const localServer = new PrivateLocalServerManager({
      serverBinPath: resolveServerBinPath(),
      metisHome,
      ownerDeviceId: config.deviceId,
      runtimeExecutable: process.execPath,
      profileDir: join(metisHome, "host", "profile"),
      authorizedDevicesFile,
      host: "127.0.0.1",
      port: 0,
      startupTimeoutMs: 45_000,
    });

    let adapter: ReturnType<typeof createNodeRpcAdapter> | undefined;
    try {
      const state = await localServer.start();
      assert.equal(
        state.phase,
        "ready",
        `server failed to start: ${state.error ?? ""}`,
      );
      assert.ok(
        state.originUrl,
        "originUrl must be reported via [metis-server] listening:",
      );
      assert.equal(
        state.authenticatedUrl,
        undefined,
        "API-only mode must never emit launchToken URL",
      );

      const origin = state.originUrl!;
      const host = new URL(origin).host;

      // (a) GET / returns 404 (API-only mode: zero DSH Web UI leaked)
      const rootRes = await fetch(`${origin}/`);
      assert.equal(
        rootRes.status,
        404,
        `expected GET / to return 404, got ${String(rootRes.status)}`,
      );

      // (b) POST /metis/auth/exchange mode=browser returns 403 browser-mode-disabled; mode=api succeeds
      const browserReq = signAuthExchangeRequest({
        host,
        deviceId: config.deviceId,
        privateKeyPem: config.privateKeyPem,
        mode: "browser",
      });
      const browserRes = await fetch(`${origin}/metis/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(browserReq),
      });
      assert.equal(browserRes.status, 403);
      const browserBody = await browserRes.text();
      assert.match(browserBody, /browser-mode-disabled/);

      const apiReq = signAuthExchangeRequest({
        host,
        deviceId: config.deviceId,
        privateKeyPem: config.privateKeyPem,
        mode: "api",
      });
      const apiRes = await fetch(`${origin}/metis/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(apiReq),
        redirect: "manual",
      });
      assert.ok(
        apiRes.status >= 200 && apiRes.status < 400,
        `expected 2xx/3xx from mode=api exchange, got ${String(apiRes.status)}`,
      );
      assert.ok(
        apiRes.headers.get("set-cookie"),
        "mode=api exchange must issue session cookie",
      );

      // (c) Real MetisNodeConnectionPool + createNodeRpcAdapter over real DSH RPCs
      const nodes: readonly DesktopNodeItem[] = [
        {
          id: "local-private",
          name: "Local Test",
          kind: "local-private",
          platform: process.platform,
          status: "online",
          tags: ["local"],
          baseUrl: origin,
        },
      ];
      adapter = createNodeRpcAdapter({
        getNodes: () => nodes,
        getConfig: () => config,
      });

      const wsList = await adapter.call<{
        items: unknown[];
        archivedSessionIds: string[];
        pinnedSessionIds: string[];
      }>("local-private", "workspaces:list", { nodeId: "local-private" });
      assert.equal(
        wsList.ok,
        true,
        `workspaces:list failed: ${wsList.ok ? "" : wsList.error}`,
      );
      if (wsList.ok) {
        assert.ok(Array.isArray(wsList.data.items));
        assert.ok(Array.isArray(wsList.data.archivedSessionIds));
        assert.ok(Array.isArray(wsList.data.pinnedSessionIds));
      }

      const configurable = await adapter.call(
        "local-private",
        "models:listConfigurable",
        { nodeId: "local-private" },
      );
      assert.equal(
        configurable.ok,
        true,
        `models:listConfigurable failed: ${configurable.ok ? "" : configurable.error}`,
      );
      if (configurable.ok) assert.ok(Array.isArray(configurable.data));

      const models = await adapter.call("local-private", "models:list", {
        nodeId: "local-private",
      });
      assert.equal(
        models.ok,
        true,
        `models:list failed: ${models.ok ? "" : models.error}`,
      );

      const settings = await adapter.call(
        "local-private",
        "settings:describe",
        { nodeId: "local-private" },
      );
      assert.equal(
        settings.ok,
        true,
        `settings:describe failed: ${settings.ok ? "" : settings.error}`,
      );

      const perms = await adapter.call("local-private", "permissions:catalog", {
        nodeId: "local-private",
      });
      assert.equal(
        perms.ok,
        true,
        `permissions:catalog failed: ${perms.ok ? "" : perms.error}`,
      );
      if (perms.ok) {
        const catalog = perms.data as {
          defaultPreset?: string;
          options?: Array<{ value?: string }>;
        };
        assert.equal(catalog.defaultPreset, "default");
        assert.deepEqual(
          catalog.options?.map((o) => o.value).sort(),
          ["auto-edit", "default", "full-access", "plan"],
        );
      }

      const mcp = await adapter.call("local-private", "mcp:status", {
        nodeId: "local-private",
      });
      assert.equal(
        mcp.ok,
        true,
        `mcp:status failed: ${mcp.ok ? "" : mcp.error}`,
      );
      if (mcp.ok) assert.ok(Array.isArray(mcp.data));

      // Credentials round-trip: set -> describe -> unset
      const credRef = "METIS_LIVE_TEST_KEY";
      const credSet = await adapter.call("local-private", "credentials:set", {
        nodeId: "local-private",
        ref: credRef,
        value: "metis-live-secret-value",
      });
      assert.equal(
        credSet.ok,
        true,
        `credentials:set failed: ${credSet.ok ? "" : credSet.error}`,
      );

      const credDesc = await adapter.call<
        Record<string, { configured?: boolean }>
      >("local-private", "credentials:describe", {
        nodeId: "local-private",
        refs: [credRef],
      });
      assert.equal(
        credDesc.ok,
        true,
        `credentials:describe failed: ${credDesc.ok ? "" : credDesc.error}`,
      );
      if (credDesc.ok) {
        const entry = credDesc.data[credRef];
        assert.equal(entry?.configured, true);
      }

      const credUnset = await adapter.call(
        "local-private",
        "credentials:unset",
        {
          nodeId: "local-private",
          ref: credRef,
        },
      );
      assert.equal(
        credUnset.ok,
        true,
        `credentials:unset failed: ${credUnset.ok ? "" : credUnset.error}`,
      );

      // First-run provider config: credentials:set + 3-arg settings:mutate (omitted expectedRevision) -> routable in models:list
      const setOpenAiKey = await adapter.call(
        "local-private",
        "credentials:set",
        {
          nodeId: "local-private",
          ref: "OPENAI_API_KEY",
          value: "sk-metis-live-e2e-test",
        },
      );
      assert.equal(
        setOpenAiKey.ok,
        true,
        `OPENAI_API_KEY set failed: ${setOpenAiKey.ok ? "" : setOpenAiKey.error}`,
      );

      const mutOpenAi = await adapter.call("local-private", "settings:mutate", {
        nodeId: "local-private",
        namespace: "llm-pi-ai",
        ops: [
          {
            op: "set",
            path: ["providers", "openai", "apiKeyEnv"],
            value: "OPENAI_API_KEY",
          },
        ],
      });
      assert.equal(
        mutOpenAi.ok,
        true,
        `settings:mutate failed: ${mutOpenAi.ok ? "" : mutOpenAi.error}`,
      );

      const modelsAfterConfig = await adapter.call<{
        routableProviders?: string[];
      }>("local-private", "models:list", { nodeId: "local-private" });
      assert.equal(modelsAfterConfig.ok, true);
      if (modelsAfterConfig.ok) {
        assert.ok(
          modelsAfterConfig.data.routableProviders?.includes("openai"),
          "openai must appear in routableProviders immediately after credentials:set + settings:mutate",
        );
      }

      // First-run zero-workspace session creation (omitted workspaceId/cwd)
      const zeroWsCreated = await adapter.call<{ sessionId?: string }>(
        "local-private",
        "sessions:create",
        {
          nodeId: "local-private",
        },
      );
      assert.equal(
        zeroWsCreated.ok,
        true,
        `zero-workspace sessions:create failed: ${zeroWsCreated.ok ? "" : zeroWsCreated.error}`,
      );
      assert.ok(
        zeroWsCreated.ok &&
          typeof zeroWsCreated.data.sessionId === "string" &&
          zeroWsCreated.data.sessionId.length > 0,
      );

      // Session lifecycle: create -> list -> rename -> archive
      const created = await adapter.call<{ sessionId?: string }>(
        "local-private",
        "sessions:create",
        {
          nodeId: "local-private",
          cwd: workDir,
        },
      );
      assert.equal(
        created.ok,
        true,
        `sessions:create failed: ${created.ok ? "" : created.error}`,
      );
      const sessionId = created.ok ? created.data.sessionId : undefined;
      assert.ok(
        typeof sessionId === "string" && sessionId.length > 0,
        "sessions:create must return sessionId",
      );

      const listed = await adapter.call<{
        items: Array<{ sessionId?: string }>;
      }>("local-private", "sessions:list", {
        nodeId: "local-private",
      });
      assert.equal(
        listed.ok,
        true,
        `sessions:list failed: ${listed.ok ? "" : listed.error}`,
      );
      if (listed.ok) {
        assert.ok(
          listed.data.items.some((s) => s.sessionId === sessionId),
          "created session must appear in list",
        );
      }

      const setPermission = await adapter.call(
        "local-private",
        "sessions:setPermission",
        {
          nodeId: "local-private",
          sessionId,
          mode: "plan",
        },
      );
      assert.equal(
        setPermission.ok,
        true,
        `sessions:setPermission failed: ${setPermission.ok ? "" : setPermission.error}`,
      );

      const history = await adapter.call("local-private", "chat:history", {
        nodeId: "local-private",
        sessionId,
      });
      assert.equal(
        history.ok,
        true,
        `chat:history failed: ${history.ok ? "" : history.error}`,
      );

      const files = await adapter.call("local-private", "workspace:files", {
        nodeId: "local-private",
        sessionId,
        dir: ".",
      });
      assert.equal(
        files.ok,
        true,
        `workspace:files failed: ${files.ok ? "" : files.error}`,
      );

      const readRes = await adapter.call<{ text?: string }>(
        "local-private",
        "workspace:readFile",
        {
          nodeId: "local-private",
          sessionId,
          path: "hello.txt",
        },
      );
      assert.equal(
        readRes.ok,
        true,
        `workspace:readFile failed: ${readRes.ok ? "" : readRes.error}`,
      );
      if (readRes.ok) assert.match(readRes.data.text ?? "", /hello from metis/);

      const renamed = await adapter.call("local-private", "sessions:rename", {
        nodeId: "local-private",
        sessionId,
        title: "Live E2E Session",
      });
      assert.equal(
        renamed.ok,
        true,
        `sessions:rename failed: ${renamed.ok ? "" : renamed.error}`,
      );

      const archived = await adapter.call("local-private", "sessions:archive", {
        nodeId: "local-private",
        sessionId,
        force: true,
      });
      assert.equal(
        archived.ok,
        true,
        `sessions:archive failed: ${archived.ok ? "" : archived.error}`,
      );

      const presence = JSON.parse(
        readFileSync(join(metisHome, "host", "server.json"), "utf8"),
      ) as ServerPresenceFile;
      assert.equal(presence.kind, "private");
      assert.equal(presence.ownerDeviceId, config.deviceId);
    } finally {
      await adapter?.dispose();
      localServer.stop();
      await new Promise((r) => setTimeout(r, 400));
      safeRemoveTree(metisHome);
    }
  },
);
