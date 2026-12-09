{
  description = "Metis development environment (Rust and Node toolchain versions live in their own pin files)";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs"; # avoid a second nixpkgs copy in flake.lock
    };
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
      flake-utils,
    }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs {
          inherit system;
          overlays = [ rust-overlay.overlays.default ];
        };
        rustToolchain = pkgs.rust-bin.fromRustupToolchainFile ./rust-toolchain.toml;
        node = pkgs.callPackage ./nix/node.nix { inherit system; };
        isLinux = pkgs.stdenv.hostPlatform.isLinux;

        # Toolchain and CI entry-point tools shared by devShells.ci and devShells.default.
        commonCiPackages = [
          rustToolchain # cargo/rustc/rustfmt/clippy/rust-analyzer — version: rust-toolchain.toml
        ]
        ++ (with pkgs; [
          just # task-layer entry point
          node # dsh runtime — official binary, version: .node-version
          pnpm # launcher only; the actual version comes from package.json packageManager
          dprint # Markdown/TOML/TypeScript formatter (config: dprint.json)
          prek # git hook runner (reads .pre-commit-config.yaml)
          cargo-nextest # test runner (process isolation / sharding)
          cargo-deny # dependency policy: advisories/licenses/bans/sources
          cargo-dist # cross-platform release; keep in sync with dist-workspace.toml
          actionlint # static analysis for GitHub Actions workflows
        ]);

        # Compile/link-time Linux native libraries and fast linker (mold).
        # Excludes desktop/smoke runtime stacks (sway, fcitx5, mesa, fonts, etc.).
        linuxBuildLibs = with pkgs; [
          clang
          fontconfig
          freetype
          libX11
          libxcb
          libxkbcommon
          mold
          pkg-config
          vulkan-loader
          wayland
        ];

        # Target-scoped mold flags so musl cross-builds (headless-package) stay untouched.
        linuxLinkerEnv = pkgs.lib.optionalAttrs isLinux {
          CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
          CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
        };
      in
      {
        devShells.ci = pkgs.mkShell (
          linuxLinkerEnv
          // {
            packages = commonCiPackages ++ pkgs.lib.optionals isLinux linuxBuildLibs;
            shellHook = "";
          }
        );

        devShells.default = pkgs.mkShell (
          linuxLinkerEnv
          // {
            # Responsibility boundary: flake provides toolchains and ecosystem
            # tools; language dependencies belong to Cargo.lock / pnpm-lock.yaml.
            # No 2nix tooling (crane/naersk/...) in the dev shell.
            packages =
              commonCiPackages
              ++ (with pkgs; [
                cargo-insta # snapshot review
                cargo-semver-checks # public-API breakage gate (pre-release)
                nixd # Nix language server
                nil # Nix language server (both are provided; an editor picks one)
              ])
              ++ pkgs.lib.optionals isLinux (
                linuxBuildLibs
                ++ (with pkgs; [
                  cmake
                  dbus
                  grim
                  (qt6Packages.fcitx5-with-addons.override {
                    addons = [ qt6Packages.fcitx5-chinese-addons ];
                  })
                  mesa
                  noto-fonts-cjk-sans
                  openssl
                  sway
                  wl-clipboard
                  wtype
                  zstd
                ])
              );

            # GPUI dlopens the Wayland client libraries at runtime; nothing links
            # them, so Nix's automatic RUNPATH does not cover them. Vulkan and EGL
            # are loaded the same way by the GPU backend.
            LD_LIBRARY_PATH = pkgs.lib.optionalString isLinux (
              pkgs.lib.makeLibraryPath [
                pkgs.vulkan-loader
                pkgs.libglvnd
                pkgs.wayland
              ]
            );

            # Native Editor smoke runs in an isolated Wayland session with fixed CJK
            # fonts and Mesa's software Vulkan driver, not the developer's desktop.
            METIS_NATIVE_FONTCONFIG_FILE = pkgs.lib.optionalString isLinux (
              pkgs.makeFontsConf { fontDirectories = [ pkgs.noto-fonts-cjk-sans ]; }
            );
            METIS_NATIVE_VULKAN_ICD_DIR = pkgs.lib.optionalString isLinux "${pkgs.mesa}/share/vulkan/icd.d";
            METIS_NATIVE_EGL_VENDOR_FILE = pkgs.lib.optionalString isLinux "${pkgs.mesa}/share/glvnd/egl_vendor.d/50_mesa.json";

            shellHook = ''
              # Git hooks cannot travel with a clone (git's security model), so the
              # devShell arms them on entry — idempotent and skipped in CI and
              # before `just init` creates .git. `--force` because prek owns every
              # hook here: it drops stale `<hook>.legacy` copies that would keep the
              # shim in migration mode. Non-Nix shells: `just setup`.
              if [ -e .git ] && [ -z "''${CI:-}" ]; then
                if ! prek install --force --hook-type pre-commit --hook-type commit-msg >/dev/null 2>&1; then
                  echo "warning: could not install git hooks; run 'just setup' to diagnose" >&2
                fi
              fi
              # Banner goes to stderr: stdout of `nix develop -c <cmd>` must stay
              # clean for output-capturing callers (rust-cache's cmd-format parses it).

              echo "devShell ready. Entry point: just --list" >&2
            '';
          }
        );

      }
    );
}
