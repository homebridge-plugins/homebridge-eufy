# Node.js compatibility

V5 requires Node.js 22.20+, 24.5+ or 26. This is a package engine requirement, not a recommendation.

```bash
node --version
node -p "process.versions.openssl"
```

Historical V4 releases encountered livestream failures after upstream OpenSSL changes disabled legacy
RSA PKCS#1 v1.5 implicit rejection behavior in several Node release lines. Node 22.20.0, 24.5.0 and
26.0.0 bundle an OpenSSL that restores it; earlier releases of those lines do not. Node 24 and 26 ship no
32-bit ARM or x86 build, so a 32-bit host stays on Node 22. V5 does not support downgrading to Node 18 or 20 as a workaround.

See [Node.js CVE-2023-46809](https://nodejs.org/en/blog/vulnerability/february-2024-security-releases-2)
and the [Node.js tracking discussion](https://github.com/nodejs/node/issues/55628) for upstream context.
