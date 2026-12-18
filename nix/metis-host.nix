# Distribution-channel package for the Metis headless host.
#
# This does NOT build the JS stack from source: it fetches the official release
# tarball (produced by scripts/package-host.mjs and published on GitHub
# Releases) with fetchzip. The tarball already contains runtime/node,
# app/node_modules, the executable bin/metis launcher, and manifest.json.
#
# Refresh the hash after a release is published (per system / per channel):
#   nix store prefetch-file --unpack --json \
#     https://github.com/<owner>/<repo>/releases/download/<tag>/metis-host-linux-x64.tar.gz
# prints the SRI hash to paste into flake.nix. fetchzip hashes the *unpacked*
# archive (single top-level directory stripped), so --unpack is required; a
# plain file hash will not match. `nix-prefetch-url --unpack <url>` works too
# but prints base32 — convert with `nix hash convert --hash-algo sha256 --to
# sri <base32>`. A mismatching build also prints the expected SRI hash in the
# error, which can be pasted back into flake.nix. (All verified locally with a
# stub tarball of the same layout.)

{
  lib,
  pkgs,
  system,
  version,
  hash,
  # Generic constructor defaults are placeholders; callers must provide real
  # release coordinates (the official flake packages do so).
  owner ? "OWNER",
  repo ? "REPO",
  pname ? "metis-host",
  # Escape hatch for mirrors or local testing (e.g. file:///path/to/tarball);
  # defaults to the GitHub Releases download URL.
  url ? null,
}:

let
  dist =
    {
      x86_64-linux = {
        os = "linux";
        arch = "x64";
      };
      aarch64-darwin = {
        os = "darwin";
        arch = "arm64";
      };
    }
    .${system} or (throw "metis-host: no release artifact mapping for ${system}");

  resolvedUrl =
    if url != null then
      url
    else
      "https://github.com/${owner}/${repo}/releases/download/${version}/metis-host-${dist.os}-${dist.arch}.tar.gz";

  # Keep placeholder packages evaluable by `nix flake check`, but fail their
  # builds before fetchzip turns the scaffolding into an opaque HTTP 404.
  configurationError =
    if
      url == null
      && (
        owner == "OWNER" || repo == "REPO" || hash == "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
      )
    then
      "GitHub coordinates or release hash are still placeholders; set owner and repo (or pass url) and provide the release hash (see flake.nix)"
    else
      null;
in
pkgs.stdenv.mkDerivation {
  inherit pname version;

  src =
    if configurationError == null then
      pkgs.fetchzip {
        url = resolvedUrl;
        inherit hash;
        name = "${pname}-${version}";
      }
    else
      pkgs.emptyDirectory;

  nativeBuildInputs = lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.autoPatchelfHook ];
  buildInputs = lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.stdenv.cc.cc.lib ];
  # The release ships both glibc and musl koffi variants; NixOS uses the glibc one.
  autoPatchelfIgnoreMissingDeps = lib.optionals pkgs.stdenv.hostPlatform.isLinux [
    "libc.musl-x86_64.so.1"
  ];

  dontConfigure = true;
  dontBuild = true;

  installPhase =
    if configurationError != null then
      ''
        echo "metis-host: ${configurationError}" >&2
        exit 1
      ''
    else
      ''
        mkdir -p "$out"
        cp -R . "$out/"
        # fetchzip unpacks with tar and preserves the executable bit; chmod anyway
        # so ExecStart never depends on archive mode bits surviving the trip.
        chmod 0755 "$out/bin/metis"
      '';

  # patchelf 0.15.2 (via autoPatchelfHook) relocates .init/.plt of sharp's
  # prebuilt libvips-cpp.so to make room for a new RUNPATH segment, but leaves
  # DT_INIT pointing at the old address; the first dlopen of sharp (image
  # processing) then segfaults. The library's own $ORIGIN/ RUNPATH is enough
  # (runtime/node already loads libstdc++/libgcc_s), so restore the untouched
  # file after autoPatchelf has run.
  preFixup = lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
    restoreSharpLibvips() {
      local rel found=0
      while IFS= read -r -d "" rel; do
        install -Dm0444 "$src/$rel" "$out/$rel"
        found=1
      done < <(cd "$src" && find . -path '*/sharp-libvips-linux-x64*/lib/libvips-cpp.so.*' -print0)
      if [ "$found" -ne 1 ]; then
        echo "metis-host: libvips-cpp.so not found in artifact" >&2
        exit 1
      fi
    }
    postFixupHooks+=(restoreSharpLibvips)
  '';

  doInstallCheck = configurationError == null;
  installCheckPhase = ''
    "$out/runtime/node" --version

    # Smoke-test sharp/libvips so a corrupted prebuilt library fails the build.
    sharp_dir="$(find "$out/app/node_modules/.pnpm" -maxdepth 3 -type d -name sharp -path '*/sharp@*/*/sharp' | head -n 1)"
    if [ -z "$sharp_dir" ]; then
      echo "metis-host: sharp package not found" >&2
      exit 1
    fi
    "$out/runtime/node" -e '
      const sharp = require(process.argv[1]);
      sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 } } })
        .png()
        .toBuffer()
        .then((buf) => console.log("sharp smoke ok:", sharp.versions.vips, buf.length))
        .catch((err) => { console.error(err); process.exit(1); });
    ' "$sharp_dir"
  '';

  meta = {
    description = "Metis headless host (official release tarball, ${system})";
    homepage = "https://github.com/${owner}/${repo}";
    license = lib.licenses.mit;
    mainProgram = "metis";
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
