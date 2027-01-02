<!-- SPDX-FileCopyrightText: 2026 The TotalDrop Contributors -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/totaldrop-app/totaldrop/main/docs/assets/lockup-dark.svg">
  <img src="https://raw.githubusercontent.com/totaldrop-app/totaldrop/main/docs/assets/lockup-light.svg" alt="TotalDrop" width="220">
</picture>

# TotalDrop Servers (`totaldrop-servers`)

[![CI](https://img.shields.io/github/actions/workflow/status/totaldrop-app/totaldrop-servers/ci.yml?branch=main&style=flat-square&label=CI&labelColor=09090B&color=27272E)](https://github.com/totaldrop-app/totaldrop-servers/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-27272E?style=flat-square&labelColor=09090B)](REUSE.toml)
[![Kanban](https://img.shields.io/badge/Kanban-Project%20%231-27272E?style=flat-square&labelColor=09090B)](https://github.com/orgs/totaldrop-app/projects/1)

</div>

Standalone server and edge-worker repository for [TotalDrop](https://totaldrop.app), reconciled with `totaldrop-app/totaldrop` commit `03708f322456c1845a06f8c04c907f2a2f2ea788` (PR `#21`: `server/*` and `crates/totaldrop-proto`, including `#768` / ADR 0027 CBOR/DoS hardening, `mail-worker`, and `fuzz/resolve_client_ip`). Automatic deploys stay gated behind `CLOUDFLARE_DEPLOY_ENABLED=true`; `totaldrop-app/totaldrop` remains the active production deploy source until cutover. This repository packages both production Cloudflare Workers and self-hostable Rust daemons, together with isolated per-architecture Linux systemd and NAS/Homelab OCI deployment units.

All rendezvous and relay implementations are zero-log, keep state strictly in memory or ephemeral per-transfer objects, reject browser WebSockets carrying an `Origin` header with HTTP `403` (`#450`), and never inspect end-to-end encrypted payloads.

## Architecture and Layout

```text
totaldrop-servers/
  Cargo.toml                           Rust workspace (edition 2024, resolver 3, rust-version 1.99)
  REUSE.toml                           REUSE 3.3 copyright and license annotations
  crates/
    totaldrop-proto/                   Wire framing, CBOR rules, transfer codes, relay framing, STUN/PCP/PMP
  cloudflare-rendezvous/               Cloudflare Worker + Directory & Mailbox Durable Objects
  cloudflare-relay/                    Cloudflare Worker + Hibernatable Pair Durable Object
  cloudflare-mail/                     Cloudflare Email Routing forwarder (invocation_logs: false)
  fuzz/                                Standalone cargo-fuzz target for resolve_client_ip
  rust-shared/
    totaldrop-rendezvous/              Self-hosted Rust rendezvous server (WebSocket mailbox service)
    totaldrop-relay/                   Self-hosted Rust relay server (WebSocket datagram relay + UDP discovery)
    tools/probe.mjs                    Post-deploy health probe for rendezvous, relay, and site
    tools/check-relay-ratelimit.mjs    Edge rate-limit README and Cloudflare rule parity check
  tools/
    check-spdx.sh                      Verifies SPDX headers on all tracked source files
    test-deploy-triggers.mjs           Verifies Cloudflare Worker deploy trigger alignment
    test-servers-hardening.mjs         Verifies OCI homelab, lockfile, and CI hardening invariants
  target-linux-x86_64/
    build.sh                           Builds x86_64-unknown-linux-gnu / x86_64-unknown-linux-musl binaries
    totaldrop-rendezvous.service       Hardened x86_64 systemd unit (DynamicUser, ProtectSystem=strict)
    totaldrop-relay.service            Hardened x86_64 systemd unit (CAP_NET_BIND_SERVICE for UDP 443)
    oci-homelab/
      Containerfile                    Multi-stage musl build -> scratch & distroless non-root images
      Caddyfile                        TLS 1.3 reverse proxy config (HTTP/1.1 + HTTP/2; UDP 443 free for relay)
      compose.yaml                     Compose stack for Synology DSM, Unraid, TrueNAS SCALE, x86_64 Homelab
  target-linux-arm64/
    build.sh                           Builds aarch64-unknown-linux-gnu / aarch64-unknown-linux-musl binaries
    totaldrop-rendezvous.service       Hardened ARM64 systemd unit (SystemCallArchitectures=aarch64)
    totaldrop-relay.service            Hardened ARM64 systemd unit (SystemCallArchitectures=aarch64)
    oci-homelab/
      Containerfile                    Multi-stage ARM64 musl build -> scratch & distroless non-root images
      Caddyfile                        TLS 1.3 reverse proxy config for ARM64 Homelab
      compose.yaml                     Compose stack for Raspberry Pi 5, ARM64 NAS, and Ampere Homelab
```

## Protocol Endpoints and Security Invariants

### Rendezvous (`totaldrop-rendezvous` and `cloudflare-rendezvous`)

| Endpoint | Purpose |
| --- | --- |
| `GET /v0/allocate` | Upgrades to WebSocket, accepts one `allocate` CBOR frame, returns `allocated` with nameplate and 16-byte allocation token |
| `GET /v0/mailbox/<n>` | Upgrades to WebSocket for `claim`, `add`, and `close` on mailbox `<n>` |

- **Origin header rejection (`#450`):** Any WebSocket upgrade request carrying an `Origin` header (sent by every browser, never by TotalDrop native apps or CLI) receives HTTP `403` before any rate-limit token is spent.
- **Pre-parse frame and CBOR bounds (`totaldrop#677`):** Both `totaldrop-rendezvous` and `cloudflare-rendezvous` refuse client frames larger than `MAX_MAILBOX_BODY + 1024` bytes before CBOR decoding and bound CBOR nesting (16) and top-level map keys (64); `cloudflare-rendezvous` additionally bounds nested map keys and CBOR array items at 64.
- **Per-client rate limiting:** Keyed by IPv4 `/32` or IPv6 `/64` under an in-memory random key; allows a burst of 60 allocations/mailbox openings and replenishes 1 per second, enforced at WebSocket upgrade on both `/v0/allocate` and `/v0/mailbox/<n>` (`totaldrop#677`). Refused requests are not counted. Proxy header trust is disabled by default in `totaldrop-rendezvous`; operators can opt in via repeatable `--trusted-proxy <IP>` flags or `TOTALDROP_TRUSTED_PROXIES` (comma-separated proxy IPs). When a trusted proxy connects, only `X-Forwarded-For` is inspected (rightmost untrusted hop, max 32 hops, IPv4-mapped IPv6 normalized to IPv4, failing closed to the TCP peer on missing/malformed chains); `X-Real-IP` and RFC 7239 `Forwarded` are always ignored. By contrast, `cloudflare-rendezvous` reads the platform-injected `CF-Connecting-IP` header, which external clients cannot forge.
- **Ephemeral lifecycle:** Unclaimed mailboxes expire after 15 minutes; claimed mailboxes live at most 1 hour and are erased as soon as both sides close. Failed nameplates rest 24 hours before reuse; cleanly closed nameplates rest 10 minutes.

### Relay (`totaldrop-relay` and `cloudflare-relay`)

| Endpoint | Purpose |
| --- | --- |
| `GET /v0/relay/<key A>-<key B>` | Upgrades to WebSocket; both peers prove possession of their single-use Ed25519 endpoint keys over a fresh 32-byte challenge and exchange encrypted QUIC datagrams |
| `UDP :443` (Rust relay) | Authenticated STUN-style address discovery so peers learn their reflexive UDP address |

- **Origin header rejection (`#450`):** Browser WebSocket upgrades with an `Origin` header are refused with HTTP `403`.
- **Flow control and quotas (ADR 0027):** Each pair is bounded by a cumulative lifetime (`SESSION_TIME_MS`, default 6 hours) and cumulative byte budget (`SESSION_BYTES`, default 32 GiB) enforced across reconnections; backpressure probes every 4 MiB bound unacknowledged buffered data per socket (32 MiB) and per key (64 MiB).

## Development and Verification

### Rust Workspace

Requires Rust `1.99` or newer (`edition = "2024"`, `unsafe_code = "forbid"`):

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
(cd fuzz && cargo check --bins --locked)
./tools/check-spdx.sh
```

### Cloudflare Workers

Requires Node.js `22.18+` (`24 LTS` in CI with native TypeScript test execution):

```bash
(cd cloudflare-rendezvous && npm ci --ignore-scripts && npm run check && npm test)
(cd cloudflare-relay && npm ci --ignore-scripts && npm run check && npm test)
(cd cloudflare-mail && npm ci --ignore-scripts && npm run check && npm test)
node --check rust-shared/tools/probe.mjs
node --test rust-shared/tools/test-relay-ratelimit.mjs
node rust-shared/tools/check-relay-ratelimit.mjs
node --test tools/test-deploy-triggers.mjs tools/test-servers-hardening.mjs
```

Automatic Cloudflare Worker deploys (`.github/workflows/deploy-workers.yml`) trigger only on runtime-relevant files (`src/**`, `wrangler.jsonc`, `tsconfig.json`, and `rust-shared/tools/probe.mjs`). Changes limited to `devDependencies` (such as `wrangler`), unit tests, or docs do not queue automatic deploys; because a `wrangler` bump can update its bundler (`esbuild`), it takes effect on the next runtime change or immediately via manual `workflow_dispatch`.

## Building Native Linux Binaries

Each architecture unit provides an isolated `build.sh` that compiles locked release binaries (`lto = true`, `codegen-units = 1`, `strip = true`) and writes `SHA256SUMS` under `dist/`:

```bash
# x86_64 Linux (glibc or static musl)
./target-linux-x86_64/build.sh --gnu
./target-linux-x86_64/build.sh --musl

# ARM64 / aarch64 Linux (glibc or static musl)
./target-linux-arm64/build.sh --gnu
./target-linux-arm64/build.sh --musl
```

## Self-Hosting Deployment Options

### 1. Hardened `systemd` Services (Debian / Ubuntu / Fedora / Arch)

Install the compiled binaries to `/usr/local/bin/` and copy the matching architecture's `.service` files into `/etc/systemd/system/`:

- [`target-linux-x86_64/totaldrop-rendezvous.service`](target-linux-x86_64/totaldrop-rendezvous.service) / [`target-linux-arm64/totaldrop-rendezvous.service`](target-linux-arm64/totaldrop-rendezvous.service)
- [`target-linux-x86_64/totaldrop-relay.service`](target-linux-x86_64/totaldrop-relay.service) / [`target-linux-arm64/totaldrop-relay.service`](target-linux-arm64/totaldrop-relay.service)

Every service runs under `DynamicUser=yes`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `MemoryDenyWriteExecute=yes`, `SystemCallFilter=@system-service`, and architecture-locked syscall filters (`x86-64` or `aarch64`). Place a TLS 1.3 reverse proxy (see [`target-linux-x86_64/oci-homelab/Caddyfile`](target-linux-x86_64/oci-homelab/Caddyfile) / [`target-linux-arm64/oci-homelab/Caddyfile`](target-linux-arm64/oci-homelab/Caddyfile) for both rendezvous and relay, or [`rust-shared/totaldrop-relay/deploy/Caddyfile`](rust-shared/totaldrop-relay/deploy/Caddyfile) for relay-only) in front of loopback ports `127.0.0.1:4000` (rendezvous) and `127.0.0.1:4100` (relay). Proxy header trust stays disabled by default in the `.service` files; on a dedicated single-tenant host whose reverse proxy overwrites client-supplied `X-Forwarded-For`, opt in with `--trusted-proxy 127.0.0.1` or `Environment=TOTALDROP_TRUSTED_PROXIES=127.0.0.1`.

### 2. Homelab & NAS OCI Containers (`x86_64` and `arm64`)

Multi-stage `Containerfile`s compile static `musl` binaries and package them into zero-shell `FROM scratch` per-service targets (`rendezvous` and `relay`) as well as a combined `distroless/static-debian13:nonroot` runtime image (`UID/GID 65532:65532`, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`):

```bash
# Synology DSM / Unraid / TrueNAS SCALE / x86_64 Homelab
RENDEZVOUS_HOST=rendezvous.example.org RELAY_HOST=relay.example.org \
  docker compose -f target-linux-x86_64/oci-homelab/compose.yaml up -d --build

# Raspberry Pi 5 / ARM64 NAS / Ampere Homelab
RENDEZVOUS_HOST=rendezvous.example.org RELAY_HOST=relay.example.org \
  docker compose -f target-linux-arm64/oci-homelab/compose.yaml up -d --build
```

- **UDP 443 STUN discovery with non-root `relay`:** `relay` uses `network_mode: host` (so Docker bridge NAT does not rewrite client UDP source ports) and binds unprivileged `0.0.0.0:4430/udp` as `65532:65532` with zero Linux capabilities. Redirect host UDP `443 -> 4430` via `nft` (`inet` nat prerouting) or `iptables` (for example `iptables -t nat -A PREROUTING -p udp --dport 443 -j REDIRECT --to-port 4430`, plus a dual-stack bind/redirect if serving IPv6 UDP discovery), or lower `sysctl net.ipv4.ip_unprivileged_port_start=443` if you prefer binding `0.0.0.0:443` directly.
- **Host-networking loopback caveat & `X-Forwarded-For` contract:** Caddy disables its Admin API (`admin off`), leaves access logs off, terminates TLS (`protocols h1 h2`, leaving UDP 443 free for `relay`), and — with global `trusted_proxies` unset — overwrites untrusted client `X-Forwarded-For` headers with the direct TCP peer IP when proxying to `127.0.0.1:4000` (`X-Real-IP` and RFC 7239 `Forwarded` are ignored, matching upstream `totaldrop#814`/`totaldrop#821`). Custom proxies placed in front of `totaldrop-rendezvous` must likewise overwrite or sanitize incoming client `X-Forwarded-For` rather than relying on append-only forwarding when a client source IP can overlap a listed `--trusted-proxy` address (otherwise the matching hop is skipped and an unvouched earlier address is charged). Both `oci-homelab/compose.yaml` stacks pass `--trusted-proxy 127.0.0.1` to `rendezvous` so per-client rate limiting works behind the bundled Caddy (the standalone `Containerfile` `CMD` stays disabled by default). Under `network_mode: host`, trusting loopback (`127.0.0.1`/`::1`) lets any local process on the same host pick its rate-limit bucket via `X-Forwarded-For` — acceptable for a dedicated single-tenant homelab, not for untrusted multi-tenant hosts (remove `--trusted-proxy 127.0.0.1` there).

## Licensing

- `rust-shared/totaldrop-rendezvous`, `rust-shared/totaldrop-relay`, `cloudflare-rendezvous`, `cloudflare-relay`, `cloudflare-mail`, `fuzz/`, and deployment units: **AGPL-3.0-or-later** ([`LICENSES/AGPL-3.0-or-later.txt`](LICENSES/AGPL-3.0-or-later.txt)).
- `crates/totaldrop-proto`: **MIT OR Apache-2.0** ([`LICENSES/MIT.txt`](LICENSES/MIT.txt), [`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt)).
