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

  doInstallCheck = configurationError == null;
  installCheckPhase = ''
    "$out/runtime/node" --version
  '';

  meta = {
    description = "Metis headless host (official release tarball, ${system})";
    homepage = "https://github.com/${owner}/${repo}";
    license = lib.licenses.mit;
    mainProgram = "metis";
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
