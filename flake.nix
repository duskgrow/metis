{
  description = "Metis development environment (Node.js pinned in .node-version, pnpm in package.json)";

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
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
        node = pkgs.callPackage ./nix/node.nix { inherit system; };
      in
      {
        devShells.default = pkgs.mkShell {
          packages = [
            node
            pkgs.pnpm
            pkgs.git
          ];

          shellHook = ''
            if [ -d .git/hooks ] && [ -z "''${CI:-}" ]; then
              printf '%s\n' '#!/bin/sh' 'set -e' 'exec node scripts/pr-guard.mjs --staged' > .git/hooks/pre-commit
              printf '%s\n' '#!/bin/sh' 'set -e' 'exec node scripts/check-commit.mjs "$1"' > .git/hooks/commit-msg
              chmod +x .git/hooks/pre-commit .git/hooks/commit-msg
            fi
            echo "metis devShell ready (node $(node -v), pnpm $(pnpm -v))" >&2
          '';
        };
      }
    );
}
