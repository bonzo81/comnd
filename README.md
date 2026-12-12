# Comnd

Comnd ("command") is a multi-platform desktop SSH client for network engineers.

- **Knowledge base**: commands for Linux bash, Cisco IOS-XE, Cisco NX-OS, Juniper Junos OS and F5 TMOS, with syntax, parameters and examples. Shipped with the app and yours to extend.
- **Command suggestions**: toggleable inline ghost text and a dropdown of every match, based on the device platform, CLI mode and software version.
- **Command Replay**: save the commands you run often, with named variables, and send them again from the side panel.
- **Terminal and sessions**: a normal SSH terminal with tabs, coloured output, session logs and a side panel.
- **Hosts and credentials**: hosts synced from NetBox, and secrets that stay in your keychain, SSH agent or Proton Pass.

![Four Comnd screens in different themes: the terminal in dark with the navigation panel expanded and a suggestion dropdown, the knowledge base suggestions panel in light, the event explorer in Nord, and NetBox device details in Solarized Light](docs/images/readme-montage.png)

[**Download Comnd**](https://github.com/bonzo81/comnd/releases/latest) · [Installation](docs/user-guide/01-installation.md) · [Documentation](#documentation) · [Contribute](CONTRIBUTING.md)

> **Development status:** Comnd is pre-1.0 and still in development.
>
> - Features may change, and it is not ready for production use.
> - Builds are unsigned, so Windows or macOS may show first-launch security warnings.
> - Review suggestions before you use them on important systems.

## Features

### Knowledge base

The command data ships with the app, and it is yours to extend.

- Browse and search built-in commands for Linux bash, Cisco IOS-XE, Cisco NX-OS, Juniper Junos OS and F5 TMOS.
- Add your own commands in YAML, or import them from vendor documentation with an LLM that you configure.
- Edit or disable entries without touching the built-in data.
- No AI service is used for suggestions. Your commands stay local.

### Command suggestions

Comnd shows suggestions based on the host OS while you type.

- Matches on platform, CLI mode (`enable`/`config` on Cisco, `tmsh`/bash on F5, `operational`/`configuration`/`shell` on Junos) and software version.
- Inline ghost text completes as you type. Press **Tab** to accept it.
- **Ctrl+Space** toggles a dropdown of every match.
- Ghost text and the dropdown are independent switches in the controls menu. Both are off on a new install; an upgraded profile keeps ghost text on.
- The side panel shows the full syntax, parameters and examples for the highlighted command.

### Command Replay

Save the commands you use often, or the long ones with too many flags to retype.

- Save a command from the terminal or type it in, then mark the parts that change as named variables.
- Play it back from the side panel. Playing inserts the command without running it, so you can check it before pressing Enter.

### Terminal and sessions

Enhance the terminal as you want it.

- Timestamp the terminal 
- Ghost text and command suggestions on/off.
- Multiple sessions.
- Output highlighting recolours IP addresses, interface names and status keywords. 
- Session logging, with timestamps.
- Fully keyboard-driven
-  **Reading Comfort** preset for dyslexic readers.

### File transfers

Open **Files** in the terminal side panel to browse the connected host and upload or download files and folders over SFTP. Transfers continue if you close the panel or switch tabs, and stop when the connection ends. Comnd asks before merging each existing folder or replacing an existing file; each choice can be remembered for the current connection. Folder transfers skip and report symbolic links and unsupported entries. Files already transferred remain if the transfer is cancelled.

The host must provide an SFTP server and grant the account access. On F5 devices, the account also needs Advanced Shell permission. Remote replacement requires the server's `posix-rename@openssh.com` extension.

New local downloads are private on Unix. Replacement does not widen group or other-user access. Downloads to filesystems without hard links use an exclusive-create copy; the destination can appear before that final copy completes, but an existing file is never replaced without approval.

### NetBox hosts

Don't duplicate your hosts. Sync from your source of truth.

- Use NetBox as the source of your host list and connect without re-entering anything.
- The integration is read-only.

### Integrations

Don't duplicate your secrets. Sync from your password managers

- Assign a secret from you password manager to a host. No password is copied into the app.
- Currently supports ProtonPass (protonpass cli)
- Or keep credentials in your operating system keychain, an SSH agent 
## Screenshots

| Connection manager | Command Replay |
|---|---|
| ![Host list with folders and recent sessions](docs/images/readme-connections.png) | ![Saved commands across three platforms, one containing a variable](docs/images/readme-replay.png) |

## Runs on

### Run Comnd on

| Operating system | Package |
|---|---|
| **Windows** | NSIS installer (`-setup.exe`) |
| **macOS** | `.dmg` / `.app` bundle |
| **Linux** | `.AppImage`, `.deb`, `.rpm` |

See the [installation guide](docs/user-guide/01-installation.md) for requirements and steps.


## Get started

1. [Download the latest release](https://github.com/bonzo81/comnd/releases/latest) and follow the [installation guide](docs/user-guide/01-installation.md).
2. [Add your first host](docs/user-guide/02-getting-started.md). Enter the hostname and a username, then choose the platform — this field decides which commands you are offered.
3. Start typing. Press **Tab** to accept a suggestion, or keep typing to send your own command. [Terminal and Suggestions](docs/user-guide/04-terminal-and-suggestions.md) explains the matching rules.

## Documentation

| I want to… | Read |
|---|---|
| Install the app and connect to a device | [Install Comnd](docs/user-guide/01-installation.md) · [Getting Started](docs/user-guide/02-getting-started.md) · [Connecting to Devices](docs/user-guide/03-connecting-to-devices.md) |
| Use the terminal and the suggestion system | [Terminal and Suggestions](docs/user-guide/04-terminal-and-suggestions.md) · [Side Panel](docs/user-guide/05-side-panel.md) |
| Learn the keyboard shortcuts | [Keyboard Shortcuts](docs/user-guide/07-keyboard-shortcuts.md) · rebinding is in [Settings](docs/user-guide/08-settings.md) |
| Reuse saved commands | [Command Replay](docs/specs/09-command-replay.md) |
| Understand the knowledge base | [Knowledge Base Overview](docs/user-guide/06-knowledge-base-overview.md) · [Customizing the Knowledge Base](docs/user-guide/11-customizing-knowledge-base.md) · [schema and import](docs/specs/06-knowledge-base.md) · [custom KB design](docs/specs/10-custom-knowledge-base.md) |
| Check how credentials are stored | [Security](docs/user-guide/09-security.md) |
| Fix a problem | [Troubleshooting](docs/user-guide/10-troubleshooting.md) |
| See what is planned next | [Future and open questions](docs/specs/08-future-open-questions.md) |
| Build from source or run the test suites | [Development Setup](docs/DEVELOPMENT.md) · [manual test matrix](docs/testing/manual-matrix.md) |
| Contribute commands or code | [Contributing](CONTRIBUTING.md) |
| Understand the design | [Overview and goals](docs/specs/01-overview-goals.md) · [architecture](docs/specs/02-technical-architecture.md) · [decision records](docs/adr/) |
| Work on the code with an AI agent | [AGENTS.md](AGENTS.md) · [CONTEXT.md](CONTEXT.md) |

## Development

Comnd is written in Rust and TypeScript, built with Tauri v2, and renders the terminal with xterm.js. [Development Setup](docs/DEVELOPMENT.md) covers the prerequisites for each platform, the `cargo tauri dev` workflow, and the project layout.

## License

[MIT](LICENSE) — Copyright (c) 2026 Andy Norwood.
