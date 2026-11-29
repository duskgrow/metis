#!/usr/bin/env node
// Capture deterministic Workbench states through headless Sway + grim.
//
// This is the Linux capture backend for `xtask design capture`. It runs the
// hidden `__design-probe` subcommand in an isolated Wayland session, captures
// each state twice, and fails if the PNG bytes differ.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const readyTimeout = 30_000;
const settleDelay = 500;

function parseArguments(argv) {
  const options = {
    binary: undefined,
    out: undefined,
    states: undefined,
    size: "1440x900",
    theme: "dark",
    scale: "1.0",
    textScale: "1.0",
    commit: "unknown",
    variant: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      index += 1;
      assert.ok(index < argv.length, `${argument} needs a value`);
      return argv[index];
    };
    switch (argument) {
      case "--binary":
        options.binary = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--states":
        options.states = value().split(",").filter(Boolean);
        break;
      case "--size":
        options.size = value();
        break;
      case "--theme":
        options.theme = value();
        break;
      case "--scale":
        options.scale = value();
        break;
      case "--text-scale":
        options.textScale = value();
        break;
      case "--commit":
        options.commit = value();
        break;
      case "--variant":
        options.variant = value();
        break;
      case "-h":
      case "--help":
        console.log(
          "usage: design-capture.mjs --binary <metis> --out <dir> --states a,b [--size WxH] [--theme dark|light] [--scale N] [--text-scale N] [--variant a|b|c] [--commit <sha>",
        );
        process.exit(0);
        break;
      default:
        assert.fail(`unknown argument ${argument}`);
    }
  }
  assert.ok(options.binary, "--binary is required");
  assert.ok(options.out, "--out is required");
  assert.ok(options.states?.length, "--states is required");
  const match = /^(\d+)x(\d+)$/u.exec(options.size);
  assert.ok(match, `invalid --size ${options.size}`);
  options.width = Number(match[1]);
  options.height = Number(match[2]);
  assert.ok(options.width > 0 && options.height > 0, "size must be positive");
  assert.ok(["dark", "light"].includes(options.theme), "theme must be dark or light");
  const textScale = Number(options.textScale);
  assert.ok(textScale >= 0.5 && textScale <= 3, "text scale must be between 0.5 and 3");
  if (options.variant !== undefined) {
    assert.ok(["a", "b", "c"].includes(options.variant), "variant must be a, b, or c");
  }
  return options;
}

function capture(command, args, env) {
  return execFileSync(command, args, {
    cwd: workspace,
    encoding: "utf8",
    env,
    timeout: 10_000,
  }).trim();
}

async function waitUntil(check, description, timeout = readyTimeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`timed out waiting for ${description}`);
}

function startProcess(children, name, command, args, env) {
  const child = spawn(command, args, {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const record = {
    name,
    child,
    stdout: "",
    stderr: "",
    spawnError: undefined,
    exited: undefined,
  };
  const append = (field, chunk) => {
    record[field] = (record[field] + chunk).slice(-1024 * 1024);
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => append("stdout", chunk));
  child.stderr.on("data", (chunk) => append("stderr", chunk));
  record.exited = new Promise((resolveExit) => {
    child.once("error", (error) => {
      record.spawnError = error;
      resolveExit({ error });
    });
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  children.push(record);
  return record;
}

async function stopProcess(record) {
  if (record.spawnError) {
    await record.exited;
    return;
  }
  if (record.child.exitCode !== null || record.child.signalCode !== null) {
    await record.exited;
    return;
  }
  record.child.kill("SIGTERM");
  if (
    await Promise.race([
      record.exited.then(() => true),
      delay(2_000).then(() => false),
    ])
  ) {
    return;
  }
  record.child.kill("SIGKILL");
  if (
    !(await Promise.race([
      record.exited.then(() => true),
      delay(2_000).then(() => false),
    ]))
  ) {
    throw new Error(`failed to reap ${record.name} after SIGKILL`);
  }
}

function isolatedEnvironment(scratch, width, height) {
  const home = join(scratch, "home");
  const config = join(scratch, "config");
  const data = join(scratch, "data");
  const cache = join(scratch, "cache");
  const runtime = join(scratch, "runtime");
  for (const directory of [home, config, data, cache, runtime, join(config, "sway")]) {
    mkdirSync(directory, { recursive: true });
  }
  chmodSync(runtime, 0o700);
  writeFileSync(
    join(config, "sway", "config"),
    `output HEADLESS-1 resolution ${width}x${height} position 0,0 scale 1\n`
      + "default_border none\ndefault_floating_border none\n",
  );

  const environment = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    XDG_RUNTIME_DIR: runtime,
    XDG_SESSION_TYPE: "wayland",
    XDG_CURRENT_DESKTOP: "sway",
    WLR_BACKENDS: "headless",
    WLR_HEADLESS_OUTPUTS: "1",
    WLR_RENDERER: "pixman",
    WLR_LIBINPUT_NO_DEVICES: "1",
    LIBGL_ALWAYS_SOFTWARE: "1",
    GALLIUM_DRIVER: "llvmpipe",
    VK_LOADER_LAYERS_DISABLE: "*",
    __GLX_VENDOR_LIBRARY_NAME: "mesa",
    NO_AT_BRIDGE: "1",
    RUST_BACKTRACE: "1",
    RUST_LOG: "warn",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  for (
    const name of [
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XAUTHORITY",
      "XMODIFIERS",
      "GTK_IM_MODULE",
      "QT_IM_MODULE",
      "FONTCONFIG_PATH",
    ]
  ) {
    delete environment[name];
  }
  if (process.env.METIS_NATIVE_FONTCONFIG_FILE) {
    assert.ok(
      existsSync(process.env.METIS_NATIVE_FONTCONFIG_FILE),
      "fixed fontconfig must exist",
    );
    environment.FONTCONFIG_FILE = process.env.METIS_NATIVE_FONTCONFIG_FILE;
  }

  const icdDirectories = [
    process.env.METIS_NATIVE_VULKAN_ICD_DIR,
    "/usr/share/vulkan/icd.d",
    "/run/opengl-driver/share/vulkan/icd.d",
  ].filter(Boolean);
  const lavapipe = icdDirectories
    .flatMap((directory) => {
      if (!existsSync(directory)) return [];
      return readdirSync(directory)
        .filter((name) => name.startsWith("lvp_icd.") && name.endsWith(".json"))
        .map((name) => join(directory, name));
    })[0];
  assert.ok(lavapipe, "Mesa lavapipe Vulkan ICD is required");
  environment.VK_DRIVER_FILES = lavapipe;

  const eglVendor = [
    process.env.METIS_NATIVE_EGL_VENDOR_FILE,
    "/usr/share/glvnd/egl_vendor.d/50_mesa.json",
    "/run/opengl-driver/share/glvnd/egl_vendor.d/50_mesa.json",
  ]
    .filter(Boolean)
    .find((path) => existsSync(path));
  assert.ok(eglVendor, "Mesa EGL vendor configuration is required");
  environment.__EGL_VENDOR_LIBRARY_FILENAMES = eglVendor;
  return { environment, runtime };
}

function waitReady(record) {
  return waitUntil(() => {
    if (record.spawnError) throw record.spawnError;
    if (record.child.exitCode !== null || record.child.signalCode !== null) {
      throw new Error(
        `${record.name} exited before ready (code ${record.child.exitCode}, signal ${record.child.signalCode}): ${record.stderr}`,
      );
    }
    const lines = record.stdout.split("\n");
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      const event = JSON.parse(line);
      if (event.type === "ready") return event;
    }
    return undefined;
  }, `${record.name} ready`);
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function captureState(children, options, environment, state) {
  const stateDirectory = join(options.out, state);
  rmSync(stateDirectory, { recursive: true, force: true });
  mkdirSync(stateDirectory, { recursive: true });
  const probe = startProcess(
    children,
    `probe-${state}`,
    options.binary,
    [
      "__design-probe",
      "--state",
      state,
      "--size",
      `${options.width}x${options.height}`,
      "--theme",
      options.theme,
      "--scale",
      options.scale,
      "--text-scale",
      options.textScale,
      "--out",
      stateDirectory,
      "--emit-json",
      "--commit",
      options.commit,
      ...(options.variant === undefined ? [] : ["--variant", options.variant]),
    ],
    environment,
  );
  const ready = await waitReady(probe);
  assert.equal(ready.pid, probe.child.pid, `${state}: ready pid`);
  assert.deepEqual(ready.size, [options.width, options.height], `${state}: ready size`);
  await delay(settleDelay);
  const first = join(stateDirectory, "shot-1.png");
  const second = join(stateDirectory, "shot-2.png");
  let firstHash;
  let lastPath;
  let previousPath;
  let lastHash;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const path = join(stateDirectory, `probe-${attempt}.png`);
    capture("grim", ["-t", "png", "-o", "HEADLESS-1", path], environment);
    const hash = sha256File(path);
    if (hash === lastHash) {
      copyFileSync(lastPath, first);
      copyFileSync(path, second);
      firstHash = hash;
      break;
    }
    previousPath = lastPath;
    lastPath = path;
    lastHash = hash;
    await delay(120);
  }
  if (!firstHash) {
    if (previousPath && lastPath) {
      copyFileSync(previousPath, first);
      copyFileSync(lastPath, second);
    }
    await stopProcess(probe);
    throw new Error(
      `${state}: UI did not settle into two identical frames; last sha256 ${lastHash}`,
    );
  }
  for (const name of readdirSync(stateDirectory)) {
    if (name.startsWith("probe-") && name.endsWith(".png")) {
      rmSync(join(stateDirectory, name), { force: true });
    }
  }
  const secondHash = firstHash;
  copyFileSync(first, join(stateDirectory, "shot.png"));
  if (options.variant !== undefined) {
    capture(
      "grim",
      ["-t", "ppm", "-o", "HEADLESS-1", join(stateDirectory, "shot.ppm")],
      environment,
    );
  }
  await stopProcess(probe);

  for (const name of ["elements.json", "bounds.txt", "meta.json"]) {
    assert.ok(
      existsSync(join(stateDirectory, name)),
      `${state}: ${name} is missing`,
    );
  }
  const elements = JSON.parse(readFileSync(join(stateDirectory, "elements.json"), "utf8"));
  assert.ok(Array.isArray(elements) && elements.length > 0, `${state}: empty elements.json`);
  const metaPath = join(stateDirectory, "meta.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  meta.renderer = "headless-sway+grim";
  if (options.variant !== undefined) {
    meta.variant = options.variant;
    meta.shot_ppm_sha256 = sha256File(join(stateDirectory, "shot.ppm"));
  }
  meta.fontconfig = process.env.METIS_NATIVE_FONTCONFIG_FILE
    ?? process.env.FONTCONFIG_FILE
    ?? "system";
  meta.shot_sha256 = firstHash;
  meta.shot_2_sha256 = secondHash;
  meta.deterministic = true;
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`${state}: ${elements.length} elements, sha256 ${firstHash.slice(0, 12)}`);
}

async function main() {
  assert.equal(process.platform, "linux", "design capture requires Linux Wayland");
  const argv = process.argv.slice(2);
  if (process.env.METIS_DESIGN_DBUS !== "1") {
    const result = spawnSync(
      "dbus-run-session",
      ["--", process.execPath, fileURLToPath(import.meta.url), ...argv],
      {
        cwd: workspace,
        env: { ...process.env, METIS_DESIGN_DBUS: "1", XDG_DATA_DIRS: "" },
        stdio: "inherit",
      },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }

  const options = parseArguments(argv);
  options.binary = resolve(workspace, options.binary);
  options.out = resolve(workspace, options.out);
  assert.ok(existsSync(options.binary), `binary does not exist: ${options.binary}`);
  mkdirSync(options.out, { recursive: true });

  const scratch = mkdtempSync(join(tmpdir(), "metis-design-capture-"));
  const children = [];
  let sway;
  try {
    const { environment, runtime } = isolatedEnvironment(
      scratch,
      options.width,
      options.height,
    );
    sway = startProcess(
      children,
      "sway",
      "sway",
      [
        "--unsupported-gpu",
        "-c",
        join(scratch, "config", "sway", "config"),
      ],
      environment,
    );
    const waylandDisplay = await waitUntil(() => {
      if (sway.spawnError) throw sway.spawnError;
      if (sway.child.exitCode !== null) {
        throw new Error(`Sway exited before creating a socket: ${sway.stderr}`);
      }
      return readdirSync(runtime).find((name) => /^wayland-\d+$/u.test(name));
    }, "the isolated Wayland socket");
    environment.WAYLAND_DISPLAY = waylandDisplay;
    const swayIpc = await waitUntil(
      () => readdirSync(runtime).find((name) => /^sway-ipc\..*\.sock$/u.test(name)),
      "the Sway IPC socket",
    );
    environment.SWAYSOCK = join(runtime, swayIpc);
    await waitUntil(() => {
      try {
        capture(
          "grim",
          ["-t", "png", "-o", "HEADLESS-1", join(scratch, "ready.png")],
          environment,
        );
        return true;
      } catch {
        return false;
      }
    }, "the headless Wayland output");

    for (const state of options.states) {
      await captureState(children, options, environment, state);
    }
  } finally {
    for (const record of children.slice().reverse()) {
      await stopProcess(record);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`design capture failed: ${error.stack ?? error}`);
  process.exitCode = 1;
});
