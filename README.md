# metis

[中文正本](./README.zh-CN.md) — English translation for reference only.

[![CI](https://github.com/duskgrow/metis/actions/workflows/ci.yml/badge.svg)](https://github.com/duskgrow/metis/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](./LICENSE-MIT)

A personal multi-host agent workbench for continuing sessions, jobs, and approvals across devices, with integrated editing and diff review.

## Install

Git must be installed on each host running Metis.

After the first release, use the installer from GitHub Releases:

    curl --proto '=https' --tlsv1.2 -LsSf https://github.com/duskgrow/metis/releases/latest/download/metis-installer.sh | sh

crates.io installation becomes available after opting into registry publishing
and publishing the crate; see the Releasing section in CONTRIBUTING.md.

## Usage

Run `metis` to open the current directory in the workbench. To switch between projects in the same window, enter another project folder’s absolute path in the sidebar and select **Open Project**.

For a given `METIS_HOME`, the desktop runs as a single instance with multiple windows, and all windows share the current Host. Startup attaches to an existing Host first and starts a desktop-owned private Host only when none is running. Closing a non-final window does not stop the shared Host; closing the last window or quitting the desktop stops only the private Host it started, while an attached persistent Host keeps running.

`METIS_HOME` is the only state root and defaults to `~/.metis`. Its root holds user configuration (`config.toml`), Host credentials (`credentials.yaml`), session history (`sessions/`), the work ledger (`work/<projectKey>/`), and the exclusive lock (`host.lock`). The Host home is `host/`, with current connection details in `host/connection.json`, durable Host state in `host/storages/`, and disposable cache in `host/cache/`. Different `METIS_HOME` values allow isolated development and production instances to run side by side.

To use the DeepSeek API, set `DEEPSEEK_API_KEY` in the launch environment. The Composer reads the available models from the Host and sends prompts with the selected model and effort.

Use `metis --help` for command help. In a headless package, run `bin/metis host` to start a persistent Host; persistent services can also be managed by systemd, launchd, or Windows logon tasks.

## Design

- [Product architecture and runtime model](./docs/architecture.md)
- [Product scope and milestones](./docs/product-scope.md)
- [DeepSeek Harness integration research](./docs/research/deepseek-harness.md)

## Development

    direnv allow   # or: nix develop (entering the shell also arms the git hooks)
    just ci        # core local quality gate; CI adds platform and hosting checks

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT OR Apache-2.0 — see [LICENSE-MIT](./LICENSE-MIT) and [LICENSE-APACHE](./LICENSE-APACHE).
