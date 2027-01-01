<div align="center">

<!-- The suffix names the mode: logo-dark.svg is the white glyph for dark backgrounds. -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/homebridge-plugins/homebridge-eufy/master/homebridge-ui/public/assets/logo-dark.svg">
  <img src="https://raw.githubusercontent.com/homebridge-plugins/homebridge-eufy/master/homebridge-ui/public/assets/logo.svg" alt="Homebridge Eufy" height="96">
</picture>

**Bring verified eufy device capabilities into Apple Home through Homebridge.**

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/@homebridge-plugins/homebridge-eufy.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![npm](https://img.shields.io/npm/v/@homebridge-plugins/homebridge-eufy?logo=npm&color=cb3837)](https://www.npmjs.com/package/@homebridge-plugins/homebridge-eufy)

[Documentation](https://homebridge-plugins.github.io/homebridge-eufy/) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Releases](https://github.com/homebridge-plugins/homebridge-eufy/releases)

</div>

---

## What it is

Homebridge Eufy is a Homebridge 2 platform plugin for the eufy ecosystem. It maintains one persisted
eufy session, discovers the account's devices through
[`@mega-yfue/eufy-sdk`](https://github.com/mega-yfue/eufy-sdk), and maps verified SDK capabilities to
official HomeKit services through explicit capability adapters.

The SDK owns device and transport truth. This plugin owns Homebridge lifecycle, stable accessory
identity, HomeKit representation and policy, configuration, diagnostics, and media adaptation. It
does not infer HomeKit meaning from raw value shapes or manufacture controls that the SDK cannot
verify.

## Requirements

- [Homebridge](https://homebridge.io/) 2.5 or newer
- Node.js 22.20+, 24.5+ or 26
- A eufy account with the relevant home and devices; a dedicated guest account is recommended

Homebridge and the eufy app can share one account. A guest account is still the safer choice: it limits
Homebridge to the home and devices you share, keeps your main password off the Homebridge host, and is
revoked by removing the share. See eufy's
[sharing guide](https://support.eufylife.com/s/article/Share-Your-eufySecurity-Devices-With-Your-Family).

Each Homebridge install signs in as its own device, so several can share one account. An install set up
before 5.2.0 keeps its earlier device id while it holds a session. If two of those keep signing each other
out, stop one, delete `accounts` inside its `homebridge-eufy` storage folder, start it and sign in again.

## Install

Install stable releases through the Homebridge UI by searching for **Homebridge Eufy**, or
from npm:

```bash
npm install -g @homebridge-plugins/homebridge-eufy
```

## First-time setup

1. A dedicated guest eufy account is recommended: share the required home and devices with it.
2. Install the plugin and open its custom UI from Homebridge.
3. Enter the account details and complete captcha or two-factor verification if requested.
4. Wait for authentication and complete discovery to finish.
5. Restart Homebridge so the long-lived runtime can acquire the persisted session.

V5 uses the new `HomebridgeEufy` platform alias. A V4 block using `EufySecurity` is not loaded and must
be replaced with a fresh V5 configuration block.

Credentials are persisted in Homebridge/plugin configuration. Challenge answers stay inside the
temporary authentication flow, and the runtime never falls back to interactive login.

## Current V5 scope

| Area | Status |
|---|---|
| Interactive login, captcha, and two-factor continuation | Implemented |
| Persisted session restore and single runtime ownership | Implemented |
| Complete device discovery, runtime snapshot, and dashboard | Implemented |
| Contact sensors, motion, and doorbell presses | Implemented |
| Camera live video and audio, snapshots, and talkback | Implemented |
| HomeKit Secure Video recording | Implemented |
| Security system arming, locks, sirens, and lights | Implemented |
| Battery, charging, and low-battery enrichment | Implemented |
| Guided diagnostics and redacted support archives | Implemented |
| Continuous validation against a real device fleet | Ongoing |

Support is capability-led rather than model-led, so capability evidence decides coverage instead of product
naming, and a newly recognized model that exposes an already-adapted capability works without an allowlist.
Most rows in the coverage matrix are diagnostic-only rather than adapted, so a recognized device appears in
the dashboard before, or without, an explicit HomeKit adapter for its primary purpose.

Device behaviour is grounded in measurement rather than inference: [`docs/architecture.md`](./docs/architecture.md)
records the observed timings and outcomes behind the live, recording, and control decisions, and
[`scripts/`](./scripts/README.md) holds the checks that produce them against real cameras.

## Documentation

The [documentation site](https://homebridge-plugins.github.io/homebridge-eufy/) contains the
current V5 contract and a clearly separated migration of useful legacy V4 wiki material. Current V5
work is tracked in the [beta issues](https://github.com/homebridge-plugins/homebridge-eufy/issues)
and release notes.

- [Installation](https://homebridge-plugins.github.io/homebridge-eufy/guide/installation)
- [Configuration](https://homebridge-plugins.github.io/homebridge-eufy/reference/configuration)
- [Troubleshooting](https://homebridge-plugins.github.io/homebridge-eufy/troubleshooting/)
- [Current releases](https://github.com/homebridge-plugins/homebridge-eufy/releases)
- [SDK documentation](https://mega-yfue.github.io/)

## Design

V5 uses one dependency direction:

```text
Homebridge lifecycle
  -> runtime and temporary authentication owners
  -> @mega-yfue/eufy-sdk
  -> canonical device registry and complete snapshot
  -> explicit capability and bundle adapters
  -> official HomeKit services and characteristics
```

Capability adapters are closed-world and semantic. Unsupported SDK capabilities remain visible as
diagnostics but do not receive a generic HomeKit fallback. The domain vocabulary lives in
[`CONTEXT.md`](./CONTEXT.md).

## Develop

```bash
nvm use
npm install
npm run verify
```

For local SDK development, replace the SDK dependency with `file:../eufy-sdk` and run `npm install`
again. `npm run verify` is the complete repository gate: formatting, dependency guard, TypeScript
build, packed-artifact import, and contract tests.

## Contributing

Pull requests are welcome. [`CONTRIBUTING.md`](./CONTRIBUTING.md) covers setup and workflow;
[`AGENTS.md`](./AGENTS.md) defines the code and architecture rules. Report security issues through
[`SECURITY.md`](./SECURITY.md), never through a public issue.

## Funding and credits

Development is supported by [Lenoxys](https://github.com/sponsors/lenoxys). The project was founded by
[samemory](https://ko-fi.com/S6S24XCVJ). Earlier releases were built on bropat's
[`eufy-security-client`](https://github.com/bropat/eufy-security-client); V5 uses
[`@mega-yfue/eufy-sdk`](https://github.com/mega-yfue/eufy-sdk).

## License

[Apache-2.0](./LICENSE). Contributions are accepted under the same license.

## Disclaimer

Independent and unofficial, built for interoperability with eufy devices you own. **Not affiliated
with, endorsed by, or sponsored by Anker Innovations or eufy.** "eufy" and "Anker" are trademarks of
their respective owners and appear here only to identify compatible hardware. Use responsibly: rapid
or failed login attempts can trigger captcha challenges or temporary account cooldowns.
