# NixOS module: run the Metis headless host (hub + server) as systemd *user*
# services. Plain module for configuration.nix — no home-manager dependency;
# units are installed under /etc/systemd/user via systemd.user.services and are
# enabled for every user session (single-user hosts are the intended target).
#
# Usage (flake consumer):
#   nixosConfigurations.host = nixpkgs.lib.nixosSystem {
#     modules = [
#       metis.nixosModules.metis
#       {
#         services.metis = {
#           enable = true;
#           package = metis.packages.x86_64-linux.metis-host;
#           # Token env file: `METIS_HUB_TOKEN=...`, chmod 600, owned by the user.
#           hub.tokenFile = "/home/alice/.config/metis/hub.env";
#         };
#       }
#     ];
#   };
#
# User services stop with the login session unless lingering is enabled:
#   loginctl enable-linger alice

{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.metis;
  inherit (lib)
    mkEnableOption
    mkIf
    mkOption
    optional
    optionalAttrs
    types
    ;

  isLoopback =
    host:
    builtins.elem host [
      "127.0.0.1"
      "::1"
      "localhost"
    ];

  hubEnv = {
    METIS_HOME = cfg.metisHome;
    METIS_HUB_HOST = cfg.hub.host;
    METIS_HUB_PORT = toString cfg.hub.port;
  }
  // optionalAttrs (cfg.hub.publicUrl != null) { METIS_PUBLIC_URL = cfg.hub.publicUrl; }
  // cfg.hub.extraEnv;

  serverEnv = {
    METIS_HOME = cfg.metisHome;
    # Persistent node classification for the headless host (ADR 0010).
    METIS_NODE_KIND = "persistent";
    METIS_BIND_HOST = cfg.server.host;
    METIS_BIND_PORT = toString cfg.server.port;
  }
  // optionalAttrs (cfg.server.hubUrl != null) { METIS_HUB_URL = cfg.server.hubUrl; }
  // optionalAttrs (cfg.server.nodeName != null) { METIS_NODE_NAME = cfg.server.nodeName; }
  // optionalAttrs (cfg.server.nodeId != null) { METIS_NODE_ID = cfg.server.nodeId; }
  // optionalAttrs (cfg.server.publicUrl != null) { METIS_PUBLIC_URL = cfg.server.publicUrl; }
  // cfg.server.extraEnv;

  # The server authenticates to the hub with the same node secret by default.
  serverTokenFile = if cfg.server.tokenFile != null then cfg.server.tokenFile else cfg.hub.tokenFile;

  # Token wiring: the app reads METIS_HUB_TOKEN from its environment, so
  # EnvironmentFile is the simplest robust approach (LoadCredential would need
  # a wrapper to export $CREDENTIALS_DIRECTORY/... into the environment).
  mkService = exec: env: tokenFile: extraServiceConfig: {
    wantedBy = [ "default.target" ];
    serviceConfig = {
      ExecStart = exec;
      Environment = lib.mapAttrsToList (name: value: "${name}=${value}") env;
      Restart = "on-failure";
      RestartSec = 5;
    }
    // optionalAttrs (tokenFile != null) { EnvironmentFile = tokenFile; }
    // extraServiceConfig;
  };
in
{
  options.services.metis = {
    enable = mkEnableOption "Metis headless host (systemd user services metis-hub and metis-server)";

    package = mkOption {
      type = types.nullOr types.package;
      default = null;
      description = ''
        The Metis host package (official release tarball). With flakes:
        `package = metis.packages.x86_64-linux.metis-host;` or use
        `metis.lib.mkMetisHost` for a custom version/hash.
      '';
    };

    metisHome = mkOption {
      type = types.str;
      default = "%h/.metis";
      description = ''
        METIS_HOME for both services (single state root, ADR 0006). systemd
        specifiers such as %h (the service user's home) are expanded; use an
        absolute path or %h — a literal ~ is not expanded by the Metis app.
      '';
    };

    hub = {
      enable = mkEnableOption "the Metis hub service" // {
        default = true;
      };
      host = mkOption {
        type = types.str;
        default = "127.0.0.1";
        description = "Bind host of the hub (METIS_HUB_HOST).";
      };
      port = mkOption {
        type = types.port;
        default = 4780;
        description = "Bind port of the hub (METIS_HUB_PORT).";
      };
      publicUrl = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Public URL advertised by the hub (METIS_PUBLIC_URL).";
      };
      tokenFile = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = ''
          Absolute path to an existing env file containing `METIS_HUB_TOKEN=...`
          (the node secret required for pairing). Keep it chmod 600 and owned by
          the service user; the service fails to start if the file is missing.
          Null = no secret, only valid for a loopback-bound local hub.
        '';
      };
      extraEnv = mkOption {
        type = types.attrsOf types.str;
        default = { };
        description = "Extra environment variables for the hub service.";
      };
    };

    server = {
      enable = mkEnableOption "the Metis server service" // {
        default = true;
      };
      host = mkOption {
        type = types.str;
        default = "127.0.0.1";
        description = "Bind host of the server (METIS_BIND_HOST).";
      };
      port = mkOption {
        type = types.port;
        default = 4790;
        description = "Bind port of the server (METIS_BIND_PORT).";
      };
      hubUrl = mkOption {
        type = types.nullOr types.str;
        default = "http://127.0.0.1:4780";
        description = ''
          METIS_HUB_URL used for hub registration (points at the loopback hub by
          default). Keep it in sync with services.metis.hub.port if you change
          that; set to null to run the server without a hub.
        '';
      };
      tokenFile = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = ''
          Env file with `METIS_HUB_TOKEN=...` that the server presents to the
          hub — normally the same secret as the hub's. Defaults to
          services.metis.hub.tokenFile when unset.
        '';
      };
      nodeName = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Node name shown in the hub (METIS_NODE_NAME).";
      };
      nodeId = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Stable node identifier (METIS_NODE_ID).";
      };
      publicUrl = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Public URL advertised by the server (METIS_PUBLIC_URL).";
      };
      extraEnv = mkOption {
        type = types.attrsOf types.str;
        default = { };
        description = "Extra environment variables for the server service.";
      };
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.package != null;
        message = "services.metis.package must be set, e.g. to `metis.packages.x86_64-linux.metis-host` (flake) or any package providing bin/metis.";
      }
      {
        assertion = !(cfg.hub.enable && cfg.hub.tokenFile == null && !isLoopback cfg.hub.host);
        message = "services.metis.hub.tokenFile must point at an env file with METIS_HUB_TOKEN when the hub binds to a non-loopback host.";
      }
    ];

    warnings =
      optional (cfg.hub.enable && cfg.hub.tokenFile == null)
        "services.metis.hub has no tokenFile set: a loopback hub permits node registration without a shared node secret (local development only). Set tokenFile before exposing the hub."
      ++
        optional (cfg.server.enable && cfg.server.hubUrl != null && serverTokenFile == null)
          "services.metis.server points at a hub (${cfg.server.hubUrl}) but has no METIS_HUB_TOKEN: registration succeeds only if that hub permits unauthenticated loopback nodes; a hub with a node secret will reject it. Set services.metis.hub.tokenFile (or services.metis.server.tokenFile).";

    systemd.user.services.metis-hub = mkIf cfg.hub.enable (
      mkService "${cfg.package}/bin/metis hub" hubEnv cfg.hub.tokenFile { }
    );
    systemd.user.services.metis-server = mkIf cfg.server.enable (
      mkService "${cfg.package}/bin/metis server" serverEnv serverTokenFile {
        # MetisTerminalService isolates terminal command trees into transient
        # metis-terminal.slice / metis-term-*.scope units (with MemorySwapMax=0)
        # when systemd --user cgroup v2 delegation is available. Keep
        # OOMPolicy = "continue" here as the second-line defense for external
        # engine child processes or non-delegated hosts; main-process OOM still
        # exits with SIGKILL and triggers Restart=on-failure.
        OOMPolicy = "continue";
        # Send SIGTERM only to metis-server (MainPID) so active ACP child engines
        # can finish short turns during the 25s drain window before systemd sweeps
        # the whole cgroup at TimeoutStopSec.
        KillMode = "mixed";
        TimeoutStopSec = "45s";
      }
      // {
        path = [
          pkgs.git
          pkgs.systemd
        ];
      }
    );
  };
}
