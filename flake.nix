{
  description = "Metis development environment (Node.js pinned in .node-version, pnpm in package.json) and host distribution channel";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
    }:
    let
      # -- Metis host release channel (GitHub Releases) ----------------------
      # The flake is a distribution channel, not a build recipe: packages fetch
      # the official release tarball produced by scripts/package-host.mjs via
      # fetchzip (see nix/metis-host.nix). The JS stack is never rebuilt here.
      #
      # After a release is published, refresh the hash per system with:
      #   nix store prefetch-file --unpack --json \
      #     https://github.com/<owner>/<repo>/releases/download/<tag>/metis-host-linux-x64.tar.gz
      # (--unpack: fetchzip hashes the unpacked tree, not the .tar.gz file;
      # nix-prefetch-url --unpack also works but prints base32 — convert with
      # `nix hash convert --hash-algo sha256 --to sri <base32>`.)
      # A hash-mismatch build error also prints the expected SRI hash.
      # Placeholder hashes keep not-yet-pinned channel/platform combinations evaluable.
      #
      # Release matrix (see .github/workflows/release.yml): linux-x64,
      # win32-x64, and darwin-arm64 are published today. Nix host packages are
      # exposed only for the published Linux/macOS artifacts.
      metisHostSystems = [
        "x86_64-linux"
        "aarch64-darwin"
      ];
      metisHostChannels = {
        stable = {
          version = "v0.1.0";
          hash = {
            x86_64-linux = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
            aarch64-darwin = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
          };
        };
        # Nightly tags look like v0.1.0-nightly.YYYYMMDD.<short-sha>.<run>.<attempt>;
        # refresh version+hash together whenever you want to pin a newer nightly.
        nightly = {
          version = "v0.1.0-nightly.20261223.9ac85e0.24.1";
          hash = {
            x86_64-linux = "sha256-lLOP4t91YeJZ60RNxQO9fobtZ8CBvsWuT44r/ARNUvk=";
            aarch64-darwin = "sha256-fX72NMJ61RLD9bnNoFHLITTtcydKLjdg8kl5KpxlFEY=";
          };
        };
      };
    in
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
        node = pkgs.callPackage ./nix/node.nix { inherit system; };
        isLinux = pkgs.stdenv.hostPlatform.isLinux;
        # Shared libraries required at runtime by the npm-unpacked SSOT Electron
        # binary (version pinned in pnpm-workspace.yaml catalog:) and native
        # addons such as node-addon-require-builtin (libstdc++.so.6).
        electronRuntimeLibs = pkgs.lib.optionals isLinux (
          with pkgs;
          [
            glib
            nspr
            nss
            at-spi2-core
            cups
            dbus
            cairo
            gtk3
            pango
            libx11
            libxcomposite
            libxdamage
            libxext
            libxfixes
            libxrandr
            libxcb
            libgbm
            expat
            libxkbcommon
            systemdLibs
            alsa-lib
            stdenv.cc.cc.lib
          ]
        );
        electronRuntimeLibPath = pkgs.lib.makeLibraryPath electronRuntimeLibs;
        gitHooksHook = ''
          if [ -d .git/hooks ] && [ -z "''${CI:-}" ]; then
            printf '%s\n' '#!/bin/sh' 'set -e' 'exec node scripts/pr-guard.mjs --staged' > .git/hooks/pre-commit
            printf '%s\n' '#!/bin/sh' 'set -e' 'exec node scripts/check-commit.mjs "$1"' > .git/hooks/commit-msg
            chmod +x .git/hooks/pre-commit .git/hooks/commit-msg
          fi
        '';
        mkMetisHost =
          channelName: channel:
          pkgs.callPackage ./nix/metis-host.nix {
            inherit system;
            inherit (channel) version;
            owner = "duskgrow";
            repo = "metis";
            hash = channel.hash.${system};
            pname = if channelName == "nightly" then "metis-host-nightly" else "metis-host";
          };
      in
      {
        packages = pkgs.lib.optionalAttrs (builtins.elem system metisHostSystems) {
          metis-host = mkMetisHost "stable" metisHostChannels.stable;
          metis-host-nightly = mkMetisHost "nightly" metisHostChannels.nightly;
        };

        devShells =
          {
            default = pkgs.mkShell {
              packages = [
                node
                pkgs.pnpm
                pkgs.git
              ]
              ++ pkgs.lib.optionals isLinux [
                pkgs.chromium
              ];

              shellHook = ''
                ${pkgs.lib.optionalString isLinux ''
                  export NIX_LD_LIBRARY_PATH="''${NIX_LD_LIBRARY_PATH:+$NIX_LD_LIBRARY_PATH:}${electronRuntimeLibPath}"
                  export METIS_PLAYWRIGHT_BROWSER="''${METIS_PLAYWRIGHT_BROWSER:-${pkgs.chromium}/bin/chromium}"
                ''}
                ${gitHooksHook}
              '';
            };
          }
          // pkgs.lib.optionalAttrs isLinux {
            # FHS fallback for NixOS hosts without programs.nix-ld.enable = true:
            # exposes standard /lib64/ld-linux-x86-64.so.2 + electronRuntimeLibs
            # so the npm-installed SSOT Electron binary runs unmodified.
            fhs =
              (pkgs.buildFHSEnv {
                name = "metis-fhs";
                targetPkgs = _: [
                  node
                  pkgs.pnpm
                  pkgs.git
                  pkgs.chromium
                ] ++ electronRuntimeLibs;
                profile = ''
                  export METIS_PLAYWRIGHT_BROWSER="''${METIS_PLAYWRIGHT_BROWSER:-${pkgs.chromium}/bin/chromium}"
                  ${gitHooksHook}
                '';
              }).env;
          };
      }
    )
    // {
      # Build a metis-host package for an arbitrary version/hash using the
      # caller's nixpkgs, e.g.:
      #   metis.lib.mkMetisHost { inherit pkgs system version hash; }
      lib.mkMetisHost = { pkgs, ... }@args: pkgs.callPackage ./nix/metis-host.nix args;

      nixosModules.metis = import ./nix/modules/metis.nix;
      nixosModules.default = self.nixosModules.metis;
    };
}
