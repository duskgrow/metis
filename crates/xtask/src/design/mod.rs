//! `xtask design`: state, capture and (later) gates for the evidence loop.

use std::process::ExitCode;

mod capture;
mod hash;
mod json;
mod new;
mod state;
mod status;

pub fn run(args: &[String]) -> ExitCode {
    let Some(command) = args.first() else {
        return usage();
    };
    let rest = &args[1..];
    match command.as_str() {
        "status" => status::run(rest),
        "new" => new::run(rest),
        "capture" => capture::run(rest),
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
    eprintln!("usage: design <status | new | capture> [options]");
    eprintln!("  status  [--run <slug>]");
    eprintln!(
        "  new     <slug> [--surface <surface>] [--kind pattern|baseline|local] [--states a,b]"
    );
    eprintln!(
        "  capture [--run <slug>] [--all-states | --state <state>...] [--baseline] [--size WxH] [--theme dark|light] [--scale N] [--no-build]"
    );
}
