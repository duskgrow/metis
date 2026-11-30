//! `xtask design`: state, capture, and the design rule gates.

use std::process::ExitCode;

mod audit;
mod capture;
mod catalog;
mod checks;
mod coverage;
mod date;
mod evidence;
mod hash;
mod json;
mod lint;
mod metrics;
mod new;
mod packet;
mod pick;
mod ppm;
mod promote;
mod runcheck;
mod selftest;
mod state;
mod status;
mod toml;

pub fn run(args: &[String]) -> ExitCode {
    let Some(command) = args.first() else {
        return usage();
    };
    let rest = &args[1..];
    match command.as_str() {
        "audit" => audit::run(rest),
        "status" => status::run(rest),
        "new" => new::run(rest),
        "capture" => capture::run(rest),
        "packet" => packet::run(rest),
        "pick" => pick::run(rest),
        "lint" => lint::run(rest),
        "coverage" => coverage::run(rest),
        "metrics" => metrics::run(rest),
        "selftest" => selftest::run(rest),
        "check" => evidence::run(rest),
        "promote" => promote::run(rest),
        "help" | "-h" | "--help" => {
            print_usage();
            ExitCode::SUCCESS
        }
        _ => usage(),
    }
}

fn usage() -> ExitCode {
    eprintln!("error: unknown design subcommand");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!(
        "usage: design <audit | status | new | capture | pick | packet | promote | lint | coverage | metrics | selftest | check> [options]"
    );
    eprintln!("  audit    [--today YYYY-MM-DD] [--refresh]");
    eprintln!("  status   [--run <slug>]");
    eprintln!(
        "  new      <slug> [--surface <surface>] [--kind pattern|baseline|local] [--states a,b]"
    );
    eprintln!(
        "  capture  [--run <slug>] [--all-states | --state <state>] [--baseline] [--variant a|b|c] [--min-window] [--text-scale N] [--size WxH] [--theme dark|light] [--scale N] [--no-build]"
    );
    eprintln!(
        "  pick     [--run <slug>] --variant a|b|c --quote \"<maintainer words>\" [--quote ...] [--min-distance N]"
    );
    eprintln!("  packet   [--run <slug>]");
    eprintln!("  lint     [--report] [--rule <check-id>] [--deny-warnings] [--root <path>]");
    eprintln!("  coverage [--root <path>] [--today YYYY-MM-DD]");
    eprintln!("  metrics");
    eprintln!("  selftest [--root <path>] [--filter <id|check>] [--keep]");
    eprintln!("  check    [--run <slug>] [--root <path>]");
    eprintln!(
        "  promote  [--run <slug>] [--adr <path>] --composition <text> --density <text> --emphasis <text>"
    );
}
