# Security

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through GitHub: the repository's **Security** tab → **Report a vulnerability**, or go straight to https://github.com/UseKuriko/kuriko/security/advisories/new.

Include what you found, how to reproduce it, the version (`kuriko --version`), and what someone could do with it. Test only on an install you run yourself, or one you have permission to test, and don't access other people's data.

What to expect:

We move very fast on security.

| Step | Target |
|---|---|
| We confirm we've received it | The same day |
| We say whether we can reproduce it, and how serious we think it is | The same day |
| Fix or mitigation for a critical issue | The same day |
| Other issues | Within days, as soon as the fix is ready |

These are the targets we hold ourselves to, not a guarantee. If something will take longer, we'll tell you that day, and why. A fix reaches your own install when you upgrade it.

We'll keep you updated, agree a disclosure date with you (usually once a fix is released, and by 90 days), and credit you if you'd like. There's no paid bounty.

## Supported versions

Fixes go into the latest release. Upgrade with `kuriko upgrade`.

## What's in scope

The code in this repository, released images and the `kuriko` npm package, and Kuriko's registry. What Kuriko defends against, what it trusts and what it doesn't yet cover are in the [threat model](docs/security/threat-model.md). Gaps listed there are known, but tell us if you find that one is worse than it says.
