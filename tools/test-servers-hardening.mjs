// SPDX-FileCopyrightText: 2026 The TotalDrop Contributors
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Regression tests for OCI homelab networking & digest pinning, ARM64 musl
// cross-compilation guards, Cloudflare Worker lockfile hygiene, deploy workflow
// local wrangler invocation, and CI gate hygiene.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function extractComposeService(composeActive, serviceName) {
  const lines = composeActive.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^  ${serviceName}:\\s*$`).test(line));
  assert.notEqual(start, -1, `missing service ${serviceName}`);
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i]) || /^  [a-zA-Z0-9_-]+:\s*$/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join("\n");
}

function parseStrictSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match, `Expected strict X.Y.Z SemVer version, got ${JSON.stringify(version)}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function semverGte(actual, minimum) {
  const a = parseStrictSemver(actual);
  const b = parseStrictSemver(minimum);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

for (const arch of ["target-linux-x86_64", "target-linux-arm64"]) {
  test(`${arch}/oci-homelab uses host networking, loopback upstreams, Caddy admin off & native X-Forwarded-For, and digest-pinned debian13/trixie images`, () => {
    const dir = join(root, arch, "oci-homelab");
    const compose = readFileSync(join(dir, "compose.yaml"), "utf8");
    const caddy = readFileSync(join(dir, "Caddyfile"), "utf8");
    const container = readFileSync(join(dir, "Containerfile"), "utf8");

    // Compose must use host networking (no bridge NAT breaking UDP STUN),
    // keep non-root relay on unprivileged UDP 4430 without dead NET_BIND_SERVICE,
    // enable --trusted-proxy 127.0.0.1 solely on rendezvous behind bundled Caddy,
    // and match upstream totaldrop-rendezvous CLI flags.
    const composeActive = compose.replace(/^\s*#.*$/gm, "");
    assert.doesNotMatch(composeActive, /driver:\s*bridge/);
    assert.equal((composeActive.match(/network_mode:\s*host/g) || []).length, 3);
    assert.match(composeActive, /command:\s*\["127\.0\.0\.1:4100",\s*"0\.0\.0\.0:4430"\]/);
    assert.doesNotMatch(composeActive, /"0\.0\.0\.0:443"/);
    // NET_BIND_SERVICE must be granted strictly to caddy, never to non-root rendezvous/relay.
    // --trusted-proxy 127.0.0.1 must be set strictly on rendezvous behind bundled Caddy.
    const rendezvousSvc = extractComposeService(composeActive, "rendezvous");
    const relaySvc = extractComposeService(composeActive, "relay");
    const caddySvc = extractComposeService(composeActive, "caddy");
    assert.match(rendezvousSvc, /^\s*command:\s*\["127\.0\.0\.1:4000",\s*"--trusted-proxy",\s*"127\.0\.0\.1"\]\s*$/m);
    assert.doesNotMatch(composeActive, /TOTALDROP_TRUSTED_PROXIES/);
    assert.doesNotMatch(relaySvc, /--trusted-proxy/);
    assert.doesNotMatch(caddySvc, /--trusted-proxy/);
    assert.doesNotMatch(rendezvousSvc, /NET_BIND_SERVICE/);
    assert.doesNotMatch(relaySvc, /NET_BIND_SERVICE/);
    assert.match(caddySvc, /NET_BIND_SERVICE/);
    assert.match(composeActive, /image:\s*docker\.io\/library\/caddy:2\.11-alpine@sha256:[0-9a-f]{64}/);
    assert.doesNotMatch(composeActive, /caddy:2\.9-alpine/);

    // Caddy must disable its unauthenticated Admin API under network_mode: host,
    // forward to loopback, avoid X-Real-IP (ignored by upstream #821), and avoid
    // global trusted_proxies so client-supplied X-Forwarded-For is always overwritten.
    const caddyActive = caddy.replace(/^\s*#.*$/gm, "");
    assert.match(caddyActive, /\badmin\s+off\b/);
    assert.match(caddyActive, /reverse_proxy 127\.0\.0\.1:4000/);
    assert.match(caddyActive, /reverse_proxy 127\.0\.0\.1:4100/);
    assert.doesNotMatch(caddyActive, /X-Real-IP/i);
    assert.doesNotMatch(caddyActive, /\btrusted_proxies\b/);

    // Standalone systemd unit must keep --trusted-proxy disabled by default.
    const unit = readFileSync(join(root, arch, "totaldrop-rendezvous.service"), "utf8");
    const unitActive = unit.replace(/^\s*#.*$/gm, "");
    assert.match(unitActive, /^ExecStart=\/usr\/local\/bin\/totaldrop-rendezvous 127\.0\.0\.1:4000$/m);
    assert.doesNotMatch(unitActive, /--trusted-proxy|TOTALDROP_TRUSTED_PROXIES/);

    // Containerfile must not use EOL bookworm/debian12, must keep unprivileged 4430/udp,
    // must keep standalone rendezvous CMD default-off in both stages (no --trusted-proxy baked in),
    // and must digest-pin every external base image.
    assert.doesNotMatch(container, /bookworm|debian12/);
    assert.equal((container.match(/^CMD \["127\.0\.0\.1:4000"\]$/gm) || []).length, 2);
    assert.doesNotMatch(container, /--trusted-proxy|TOTALDROP_TRUSTED_PROXIES/);
    assert.match(container, /EXPOSE 4100\/tcp 4430\/udp/);
    assert.match(container, /CMD \["127\.0\.0\.1:4100", "0\.0\.0\.0:4430"\]/);
    assert.match(container, /rust:1\.99\.1-slim-trixie@sha256:[0-9a-f]{64}/);
    assert.match(container, /static-debian13:nonroot@sha256:[0-9a-f]{64}/);
    for (const line of container.split(/\r?\n/)) {
      if (!/^FROM\s+/.test(line)) continue;
      if (/^FROM\s+scratch\b/.test(line)) continue;
      assert.match(line, /@sha256:[0-9a-f]{64}\b/, `unpinned FROM line in ${arch}/oci-homelab/Containerfile: ${line}`);
    }
  });
}

test("target-linux-arm64/build.sh does not fall back to glibc linker for --musl", () => {
  const script = readFileSync(join(root, "target-linux-arm64", "build.sh"), "utf8");
  assert.doesNotMatch(script, /CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=aarch64-linux-gnu-gcc/);
});

test("Cloudflare Workers lock wrangler >= 4.171.0 (manifest matches lockfile) with ws >= 8.23.1 + sha512 and deploy uses local binary", () => {
  for (const dir of ["cloudflare-rendezvous", "cloudflare-relay", "cloudflare-mail"]) {
    const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
    assert.ok(semverGte(pkg.devDependencies.wrangler, "4.171.0"), `${dir} wrangler must be >= 4.171.0`);
    const lock = JSON.parse(readFileSync(join(root, dir, "package-lock.json"), "utf8"));
    assert.equal(lock.packages["node_modules/wrangler"]?.version, pkg.devDependencies.wrangler);
    const wsEntries = Object.entries(lock.packages).filter(
      ([name]) => name === "node_modules/ws" || name.endsWith("/node_modules/ws"),
    );
    assert.ok(wsEntries.length > 0, `${dir} lockfile missing ws`);
    for (const [name, meta] of wsEntries) {
      assert.ok(
        typeof meta.version === "string" && semverGte(meta.version, "8.23.1"),
        `${dir} ${name} must resolve ws >= 8.23.1, got ${meta.version}`,
      );
      assert.ok(
        typeof meta.integrity === "string" && meta.integrity.startsWith("sha512-"),
        `${dir} ${name} missing sha512 integrity`,
      );
    }
  }

  const deployWf = readFileSync(join(root, ".github", "workflows", "deploy-workers.yml"), "utf8");
  assert.doesNotMatch(deployWf, /\bnpx\s+wrangler\b/);
  assert.match(deployWf, /\.\/node_modules\/\.bin\/wrangler deploy/);
});

test("ci.yml gate uses always() so cancelled runs cannot skip the required check", () => {
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /  gate:\r?\n    name: CI\r?\n    if: always\(\)\r?\n/);
});

function extractDeployIf(wf) {
  const start = wf.search(/^  deploy:\r?$/m);
  assert.notEqual(start, -1, "workflow missing deploy job");
  const rest = wf.slice(start + 1);
  const nextJob = rest.search(/^  [A-Za-z0-9_-]+:\r?$/m);
  const block = nextJob === -1 ? rest : rest.slice(0, nextJob);
  assert.match(block, /^    environment:\s*cloudflare\r?$/m, "deploy job must target cloudflare environment");
  const ifMatch = block.match(/^    if:[ \t]*(.*)$/m);
  assert.ok(ifMatch, "deploy job missing if condition");
  let expr = ifMatch[1].trim();
  if (/^[>|][+-]?$/.test(expr)) {
    const after = block.slice(ifMatch.index + ifMatch[0].length);
    const lines = [];
    for (const line of after.split(/\r?\n/)) {
      if (!line) continue;
      if (/^      /.test(line)) {
        lines.push(line.trim());
      } else {
        break;
      }
    }
    expr = lines.join(" ");
  }
  return expr;
}

test("deploy-workers.yml gates push deploys and wrangler.jsonc disables logs and dev endpoints", () => {
  const deployWf = readFileSync(join(root, ".github", "workflows", "deploy-workers.yml"), "utf8");
  const deployIf = extractDeployIf(deployWf);
  assert.match(deployIf, /\bvars\.CLOUDFLARE_DEPLOY_ENABLED == 'true'/);
  assert.doesNotMatch(deployIf, /\|\|/);
  assert.doesNotMatch(deployIf, /\bworkflow_dispatch\b/);
  assert.match(deployWf, /MAIL_FORWARD_TO/);
  assert.match(deployWf, /0o600/);

  for (const dir of ["cloudflare-rendezvous", "cloudflare-relay", "cloudflare-mail"]) {
    const raw = readFileSync(join(root, dir, "wrangler.jsonc"), "utf8");
    const stripped = raw.replace(/^\s*\/\/.*$/gm, "");
    const cfg = JSON.parse(stripped);
    assert.equal(cfg.workers_dev, false, `${dir} must set workers_dev: false`);
    assert.equal(cfg.preview_urls, false, `${dir} must set preview_urls: false`);
    if (dir === "cloudflare-mail") {
      assert.equal(cfg.observability?.logs?.invocation_logs, false, "cloudflare-mail must disable invocation_logs");
    } else {
      assert.equal(cfg.observability?.enabled, false, `${dir} must disable observability`);
    }
  }
});
