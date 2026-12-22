# Security Policy

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Use [GitHub private vulnerability reporting](https://github.com/OpenBMB/CPM-o-Desktop/security/advisories/new) if available.
If the form is unavailable, request a private contact from the maintainers without posting
technical details, logs or reproduction steps publicly.

Please include:

- what the problem is, and what an attacker gains from it;
- the version — the app version from *Settings › About*, or the commit you built;
- your platform and how the app is running (packaged app or from source);
- steps to reproduce, ideally against the isolated dev stack (`bash scripts/dev-isolated.sh`)
  rather than your real data directory;
- any proof-of-concept you have.

Redact tokens, endpoint URLs and conversation transcripts from anything you attach.

We will acknowledge your report, keep you updated while we investigate, and tell you when a fix
ships. Please give us a reasonable window to release before disclosing publicly. If you would like
credit in the release notes, say so — and tell us how you want to be named.

## Scope

In scope: the desktop application and its local server, the message bus and plugins, the browser
companion bridge, the tool and MCP execution paths, the sub-agent runner, and the handling of
credentials and conversation data at rest.

Out of scope: vulnerabilities in third-party models, services or CLI agents you point the
application at — report those to their own maintainers; and findings that require an attacker to
already have local code execution as your user.

## What the threat model assumes

A few behaviours are deliberate, and are not by themselves vulnerabilities. They are listed here so
you can tell them apart from real findings:

- **Tools run with your privileges.** The background model and the local CLI agents execute as you,
  on your machine. Approval tiers and per-tool switches exist to put a human in the loop; they are
  not a sandbox. Treat a prompt that can reach a risky tool as capable of whatever you would be.
- **Model endpoints are trusted by you.** The application sends audio, video frames and text to the
  endpoints you configure, and it does not inspect what they send back beyond protocol validation.
- **Local interfaces are loopback-only.** The API, the desktop server and the browser-companion
  bridge bind to 127.0.0.1 and check origin. Anything that lets a remote or cross-origin page reach
  them *is* a finding — please report it.
- **Credentials are stored locally**, masked in the interface, and are meant never to appear in
  logs, diagnostics or exported configuration. A leak into any of those is a finding.

## Supported versions

Fixes go into the next release from the mainline. There are no long-term support branches; please
reproduce on the most recent release before reporting.
