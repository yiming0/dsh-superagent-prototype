# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

### Local-first S1 (no GitHub)

- [ADR-04: localgit provider (ordinary local Git repository + worktree)](docs/adr/ADR-04-localgit-provider.md)
- [Local Session Bus S1 scope and verification record](docs/local-session-bus-s1-scope.md)
- [Local Session Bus S2 acceptance: protocol v1, streaming events and runtime closure](docs/local-session-bus-s2-acceptance.md)
- [Local Session Bus S3 acceptance: approvals, worker activity bridge, CLI and web console](docs/local-session-bus-s3-acceptance.md)
- [Local Session Bus operations manual: start/stop, logs, migrations, backup/restore, metrics, troubleshooting](docs/local-session-bus-operations.md)
- [Local Session Bus benchmark report: localhost write/p95 wake latency and concurrency](docs/local-session-bus-performance-report.md)
- [Local Session Bus security report: controls, test evidence and residual risks](docs/local-session-bus-security-report.md)
- [Local Session Bus final acceptance record: original plan §11/§14 checklist and remaining gaps](docs/local-session-bus-final-acceptance.md)
- [Local Session Bus real-environment acceptance record (DSH 0.3.0-rc.4 + real model + real Bus + real git)](docs/local-session-bus-real-environment-acceptance.md)

CI: [.github/workflows/ci.yml](.github/workflows/ci.yml) runs the Windows check (`pnpm check` plus the `local-session-bus` subpackage) on Node 26.12.1 with pnpm 11.7.0.
- [Local Session Bus README and HTTP/WS contract](local-session-bus/README.md)
- [Example localgit profile](examples/profile.localgit.cordis.patch.yml)

The S1 vertical slice runs without GitHub: a standalone loopback Local Session Bus carries messages, the `localsession` Source bridges them into the orchestrator, and Workers commit on local `agent/<name>` worktree branches; `ready` requires a host-verified local delivery and a human merges locally.

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
