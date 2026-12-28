# mcdraw MCP

Ask Claude Code or Codex to draw how a project works, then follow the diagram back to the code on your computer.

> Use mcdraw to show me how login works in this project. Where do we check the password?

[Try the interactive example](https://mcdraw-prod-149476.web.app/#demo) · [My diagrams](https://mcdraw-prod-149476.web.app/app) · [Privacy](https://mcdraw-prod-149476.web.app/privacy.html)

This repository contains the local Model Context Protocol (MCP) server and drawing skill, released under the MIT license. The hosted mcdraw viewer is a separate service. You can open a public diagram in a browser without installing anything.

## Install

Use macOS or Linux with Git, Node.js 22.18 or later, npm, an unlocked system keychain, and Claude Code or Codex on your PATH. Linux needs a desktop keyring and `xdg-open`. To work with GitHub pull requests, also sign in to the GitHub CLI.

```sh
git clone --branch v0.3.0 --depth 1 https://github.com/JeremiasJunior/mcdraw-mcp.git ~/tools/mcdraw-mcp
cd ~/tools/mcdraw-mcp
npm run bootstrap
```

The installer uses the locked dependencies, builds the server, and registers it at user level with each supported agent it finds. It replaces any existing registration and skill named `mcdraw`. Keep this directory in place. If you customized the skill, save a copy before installing.

Restart your agent in your project. Check the registration with `claude mcp list` or `codex mcp list`. Ask for a diagram, sign in to mcdraw with GitHub and choose **Connect this computer**. Allow local network access when prompted so the browser can communicate with the MCP on this computer.

## What goes online?

- Connecting an installation enables automatic saving for new and updated diagrams across its projects, even with the browser closed. Existing local plans stay local until updated.
- The service stores diagram text, layout, decisions, history and sharing settings. Code or paths written inside a label or description are included. Keep file references in the structured evidence fields.
- The MCP keeps your project folder, file references, source files, Git diffs and comparison results local. The signed-in owner can open cited files through the local connection while the agent is running.
- New diagrams are private. **Share → Public** gives anyone with the link read access to all saved versions, including older versions and future updates. Drafts and custom version names stay private.
- While running, the MCP can use Git and your GitHub CLI to check pull requests. Opening a diff and estimating token usage run locally. Explicit PR mapping or analysis sends diagram content, file paths and diff excerpts to the selected provider through your CLI account and uses your quota. Your coding agent also has its own data settings.

See the [privacy policy](https://mcdraw-prod-149476.web.app/privacy.html) for details.

## Update

Starting with v0.3.0, connect your computer and choose **Enable automatic updates** or **Just notify me**. Closing the prompt leaves automatic installation off. Open **Settings** from My diagrams or the diagram menu to change the choice, see versions or check now. Claude Code and Codex share the choice when using the same installation and mcdraw home.

The running MCP checks GitHub for stable releases on startup, when you open the app and hourly, with repeated checks grouped together. GitHub sees your IP address. Checks send no project files, diagrams or credentials. Update preferences stay local. With notifications, **Update now** approves the displayed release and **Later** postpones that notice for 24 hours.

Automatic updates download each new compatible runtime, verify its signed release metadata and SHA-256 digest, and switch when idle. Existing work can continue offline. If the replacement fails startup checks the MCP keeps the previous working runtime. Only the runtime changes. The original checkout, launcher, dependencies and skill stay in place.

### Manual upgrade

Use this once for older installations and when Settings reports an incompatible launcher. Development branches stay manual. Use a clean installation folder. Pick a published tag from [the releases](https://github.com/JeremiasJunior/mcdraw-mcp/releases) and replace `v0.3.0` below with that tag.

```sh
cd ~/tools/mcdraw-mcp
git fetch origin tag v0.3.0
git switch --detach v0.3.0
npm run bootstrap
```

Restart your agent after the manual upgrade. Keep the checkout on the detached release tag for automatic updates.

## Remove

1. Open **My diagrams → Devices** and disconnect the installation to stop automatic saving and local file access. Signing out alone leaves the installation connected. Existing diagrams keep their visibility. Delete unwanted online diagrams separately.
2. Remove the registration from each agent you use with `claude mcp remove --scope user mcdraw` or `codex mcp remove mcdraw`.
3. Close running sessions. Remove the mcdraw skill from `~/.claude/skills/mcdraw` and `$CODEX_HOME/skills/mcdraw` (normally `~/.codex/skills/mcdraw`), then remove the installation folder if you no longer need it.

Local plans and connection records remain in `~/.mcdraw` or the directory set by `MCDRAW_HOME`. Back them up before deleting them. The installation credential is stored in the system keychain under mcdraw.

## Develop

Use Node 24, Git and npm. These commands build and test without registering the MCP with your agents.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
```

The CLI runs over stdio with `node dist/cli.js mcp`. Tests use temporary projects and synthetic data. Please use a small fictional example when reporting a problem. Keep private diagrams, credentials, real diffs and local paths out of issues.

## License

[MIT](LICENSE) for the MCP and skill in this repository.

### Stacked pull requests

Review identifies chains of linked open PRs when both the base branch and its commit match the previous PR's head. The primary PR still determines Local. Choose a stack, one PR or a custom selection in Review. The combined count covers distinct paths touched, including later reversions. Open Files for individual diffs.

For the MCP tools, pass the same ordered list of linked PR numbers as `prs` to `estimate_mapping` and `map_pull_request`. Omitting it targets the primary. Estimates are local. Confirm the selection, provider and token estimate before starting. A successful group replaces the selected local mappings together. After upgrading, restart clients running the MCP.
