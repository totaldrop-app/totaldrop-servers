// SPDX-FileCopyrightText: 2026 The TotalDrop Contributors
// SPDX-License-Identifier: AGPL-3.0-or-later
//
//! `totaldrop-relay`: run the relay.
//!
//! Usage: `totaldrop-relay [--require-connect-auth] [WEBSOCKET_ADDRESS] [DISCOVERY_ADDRESS]`,
//! default `127.0.0.1:4100` for both. In production a TLS terminator serves
//! `wss://<host>/v0/relay/<key A>-<key B>` on TCP 443 and passes it to the
//! WebSocket address, and discovery listens on UDP 443 of the public address,
//! because clients probe the same host and port as the relay URL.

use std::ffi::OsString;
use std::net::SocketAddr;

const DEFAULT_ADDR: &str = "127.0.0.1:4100";
const USAGE: &str = "usage: totaldrop-relay [--require-connect-auth] [WEBSOCKET_ADDRESS:PORT] [DISCOVERY_ADDRESS:PORT]";

#[derive(Debug, PartialEq, Eq)]
struct CliOptions {
    ws: SocketAddr,
    udp: SocketAddr,
    require_connect_auth: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum ParsedCli {
    Help,
    Run(CliOptions),
}

#[derive(Debug, PartialEq, Eq)]
enum CliError {
    NonUtf8Arg,
    UnknownFlag(String),
    TooManyArgs,
    InvalidAddr(String),
}

fn parse_addr(raw: &str) -> Result<SocketAddr, CliError> {
    raw.parse()
        .map_err(|_| CliError::InvalidAddr(raw.to_owned()))
}

fn parse_args<I: IntoIterator<Item = OsString>>(args: I) -> Result<ParsedCli, CliError> {
    let mut require_connect_auth = false;
    let mut ws: Option<SocketAddr> = None;
    let mut udp: Option<SocketAddr> = None;

    for raw in args {
        let arg = raw.into_string().map_err(|_| CliError::NonUtf8Arg)?;
        match arg.as_str() {
            "--help" | "-h" => return Ok(ParsedCli::Help),
            "--require-connect-auth" => require_connect_auth = true,
            s if s.starts_with('-') => return Err(CliError::UnknownFlag(arg)),
            s => {
                let addr = parse_addr(s)?;
                if ws.is_none() {
                    ws = Some(addr);
                } else if udp.is_none() {
                    udp = Some(addr);
                } else {
                    return Err(CliError::TooManyArgs);
                }
            }
        }
    }

    let default = parse_addr(DEFAULT_ADDR)?;
    Ok(ParsedCli::Run(CliOptions {
        ws: ws.unwrap_or(default),
        udp: udp.unwrap_or(default),
        require_connect_auth,
    }))
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let opts = match parse_args(std::env::args_os().skip(1)) {
        Ok(ParsedCli::Help) => {
            println!("{USAGE}");
            return std::process::ExitCode::SUCCESS;
        }
        Ok(ParsedCli::Run(opts)) => opts,
        Err(_) => {
            eprintln!("{USAGE}");
            return std::process::ExitCode::from(2);
        }
    };
    let mut config = totaldrop_relay::Config::from_env();
    if opts.require_connect_auth {
        config.require_connect_auth = true;
    }
    match totaldrop_relay::spawn(opts.ws, opts.udp, config).await {
        Ok((ws, udp, _relay, task)) => {
            // The only things ever printed: where we listen. Nothing about
            // clients is logged.
            eprintln!("totaldrop-relay: WebSocket on {ws}, discovery on udp {udp}");
            tokio::select! {
                _ = task => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            std::process::ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("cannot listen: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;

    fn args(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn parse_args_defaults_and_positions() {
        let default: SocketAddr = DEFAULT_ADDR.parse().unwrap();
        let a: SocketAddr = "127.0.0.1:4101".parse().unwrap();
        let b: SocketAddr = "0.0.0.0:4430".parse().unwrap();

        assert_eq!(
            parse_args(args(&[])),
            Ok(ParsedCli::Run(CliOptions {
                ws: default,
                udp: default,
                require_connect_auth: false,
            }))
        );
        assert_eq!(
            parse_args(args(&["127.0.0.1:4101"])),
            Ok(ParsedCli::Run(CliOptions {
                ws: a,
                udp: default,
                require_connect_auth: false,
            }))
        );
        assert_eq!(
            parse_args(args(&["127.0.0.1:4101", "0.0.0.0:4430"])),
            Ok(ParsedCli::Run(CliOptions {
                ws: a,
                udp: b,
                require_connect_auth: false,
            }))
        );
    }

    #[test]
    fn parse_args_require_connect_auth_in_any_position() {
        let a: SocketAddr = "127.0.0.1:4101".parse().unwrap();
        let b: SocketAddr = "0.0.0.0:4430".parse().unwrap();
        let expected = Ok(ParsedCli::Run(CliOptions {
            ws: a,
            udp: b,
            require_connect_auth: true,
        }));

        assert_eq!(
            parse_args(args(&[
                "--require-connect-auth",
                "127.0.0.1:4101",
                "0.0.0.0:4430"
            ])),
            expected
        );
        assert_eq!(
            parse_args(args(&[
                "127.0.0.1:4101",
                "--require-connect-auth",
                "0.0.0.0:4430"
            ])),
            expected
        );
        assert_eq!(
            parse_args(args(&[
                "127.0.0.1:4101",
                "0.0.0.0:4430",
                "--require-connect-auth"
            ])),
            expected
        );
    }

    #[test]
    fn parse_args_help_and_errors() {
        assert_eq!(parse_args(args(&["--help"])), Ok(ParsedCli::Help));
        assert_eq!(parse_args(args(&["-h"])), Ok(ParsedCli::Help));
        assert_eq!(
            parse_args(args(&["--bogus"])),
            Err(CliError::UnknownFlag("--bogus".into()))
        );
        assert_eq!(
            parse_args(args(&[
                "127.0.0.1:4101",
                "127.0.0.1:4102",
                "127.0.0.1:4103"
            ])),
            Err(CliError::TooManyArgs)
        );
        assert_eq!(
            parse_args(args(&["not-an-addr"])),
            Err(CliError::InvalidAddr("not-an-addr".into()))
        );
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt as _;
            assert_eq!(
                parse_args(vec![OsString::from_vec(vec![0xff])]),
                Err(CliError::NonUtf8Arg)
            );
        }
    }
}
