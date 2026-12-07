# Passhold CLI: changes

## 0.7.2

- **Passhold's key taken on your account's word:** the terminal now takes
  Passhold's key only when your Keyrook account's own key has vouched for it,
  or when this terminal already held it. A key the server hands over that the
  account never vouched for is refused, and nothing is opened.
- **Read only until the key is confirmed:** a key with no word of the
  account's yet is used to read and never to write. `create`, `edit`,
  `delete` and the agents' commands say so and send you to a Passhold
  browser, where the key is confirmed or secured; reading works as before.
- **A key the account asked to replace writes nothing** until a Passhold
  browser has made the new one.
- `passhold unlock` through Passhold for desktop checks the account keys this
  terminal has moved off as well, and refuses an older one.

## 0.7.1

- **A browser's key only from the browser whose code you checked:**
  `passhold unlock --with-browser` and `passhold approve --with-browser` now
  ask whether the browser shows the same code (`[y/N]`) and take nothing until
  you say yes. A key that comes from any other browser than the one whose code
  was shown is refused and the request ended, as is a "no".
- **No going back to an older account key:** after the Keyrook account's keys
  are replaced (a recovery key that may have been seen, say), this terminal
  remembers the ones it moved off and refuses them at every unlock, so a
  server cannot hand an old one back. It still seals Passhold's key to none:
  a key left on another account key sends you to a Passhold browser.

## 0.7.0

- **`passhold alias <simplelogin|addy|relay>`:** a new address at your own
  email alias service, made with the API key your vault keeps for it, printed
  for a script to use (`username="$(passhold alias addy --site shop.example.com)"`).
  `--new-key` asks for a key unseen and keeps it in your vault once the
  service has taken it. The key goes to its own service's address and nowhere
  else, and the service is told the site's domain name and nothing more.

## 0.6.1

- **Writes wait while Passhold's key is being replaced:** when the Keyrook
  account asks for a new key (after an emergency contact's access is
  withdrawn, or a recovery key that may have been seen), `create`, `edit`,
  `delete` and every other change stop with a message saying why, so nothing
  new is sealed under the key being retired. Reading keeps working. Open
  Passhold in the browser to let it replace the key, then sign in here again.
- **`passhold send` asks first:** it reads whether Keyrook offers Send, and
  files in one (`/providers`), and says so before a copy's password is typed
  or anything is sealed, rather than after the server refuses.

## 0.6.0

- **`get_totp` MCP tool (tool #9):** Computes short-lived RFC 6238 2FA codes
  for granted login items without ever exposing the underlying base32 seed or
  `otpauth://` URI. Enforces `fill` permission, allowed host checks when hosts
  are pinned, and `standing` / `session` / `each` human approval gates; redacts
  both raw TOTP URIs and parsed base32 secrets everywhere.
- **Streamable HTTP MCP transport (`passhold mcp --http`):** Hardened
  `2025-03-26` Streamable HTTP server bound strictly to `127.0.0.1` for
  bridging remote cloud VM and autonomous agents over HTTPS while keeping
  decryption keys strictly on the owner's device. Enforces `PASSHOLD_SESSION`
  blocking, constant-time Bearer token auth, DNS-rebinding `Host` allowlist
  (`--allowed-host`), CSRF `Origin` checks (`--allowed-origin`), body and batch
  caps, `Mcp-Session-Id` lifecycle, and `--expires` auto-shutdown.
- **Multi-agent presets & `SKILL.md`:** Expanded `passhold machine config
  --client` with `openclaw`, `hermes`, `http`, and `cloud` alongside
  `standard`, `cursor`, `vscode`, and `raw`, and shipped
  `skills/passhold-agents/SKILL.md` in the public repository.

## 0.5.1

- Lazy enrollment for `passhold mcp`: the stdio MCP server now starts and
  answers `initialize`, `ping`, `tools/list`, and `status` (`enrolled: false`)
  before a machine is enrolled, and automatically activates on the next tool
  call once `passhold machine enroll` completes. The `PASSHOLD_SESSION`
  environment guard remains enforced at startup.
- Added `mcpName` (`io.github.keyrook/passhold`) to the published npm manifest
  for Official MCP Registry verification, plus a multi-stage `Dockerfile` and
  `server.json` in the public repository.

## 0.5.0

- Local secret leak scanner and Git pre-commit hook (`passhold scan [<path>…]`,
  `passhold scan --staged`, `passhold scan --install-hook`): detects exposed API
  keys across 40+ services, private key PEM blocks, database connection URLs,
  JWTs, and high-entropy assignments 100% locally and offline on every plan,
  always masking secret previews and skipping `passhold://` references and
  `passhold:ignore` lines.
- Zero-Secret Local HTTP Proxy (`passhold proxy --item <item> --target <origin>`
  and multi-item machine route mode): binds strictly to `127.0.0.1`, strips
  client auth headers and `Accept-Encoding`, injects the real credential only on
  verified allowed hosts, never follows redirects, redacts secrets from response
  headers and bodies, and enforces `--read-only`, `--methods`, `--paths`,
  `--expires`, and `--require-token`.
- Scoped and time-boxed agent grants: `passhold machine grant` now accepts
  human-friendly durations (`--expires 1h|24h|7d`, `--session 15m|1h`),
  `--read-only`, and `--cwd <dir>` alongside `--hosts`, `--methods`, `--paths`,
  and `--commands`.

## 0.4.0

- Sealed agent inbox (`save_api_key` MCP tool and `passhold machine inbox
  list|accept|dismiss`): enrolled machines can seal newly created API keys
  directly into your Passhold inbox for review before saving to an agent vault.
  Passing `from_command` executes the command directly (`shell: false`) and
  seals stdout straight into Passhold without returning the secret to the agent.
- Bulk `.env` import (`passhold import --env <file> [--vault <vault> |
  --agent-vault <vault>]`): imports API keys into a personal, shared or agent
  vault, skipping duplicates and existing `passhold://` references.
- One-command MCP client config (`passhold machine config --client
  standard|cursor|vscode|raw`) outputting ready-to-paste configuration for
  `passhold mcp`.
- Browser login filling (`fill_login` MCP tool, `passhold mcp --install-browser`,
  `passhold mcp --native-host`): fills granted website logins in your browser
  over an owner-only local native messaging bridge without ever returning
  passwords to the agent.

## 0.3.0

- Machines and agents: a separate, sealed vault for automation and coding tools
  that stays apart from your personal vault. Enrol a machine with an invite
  code (`passhold machine invite`, `passhold machine enroll`, `passhold machine
  confirm`), grant individual API keys with per-use, session or standing
  approval (`passhold machine grant`, `passhold machine withdraw`), and manage
  machine keys, emergency stop, removal and audit logs (`passhold machine
  stop-all`, `remove`, `rekey`, `forget`, `audit`).
- Interactive approval at the terminal (`passhold approve`), requiring a fresh
  unlock separate from `PASSHOLD_SESSION`.
- Local MCP server over stdio (`passhold mcp`) exposing only the enrolled
  machine's permitted tools, with per-use requests waiting for owner approval
  in Passhold (browser extension, Android app or `passhold approve`).

## 0.2.0

- A program for each system, with nothing else to install: macOS (Apple
  silicon and Intel), Linux (x64 and arm64) and Windows (x64), each with its
  SHA-256 in `SHA256SUMS`. Built from the release's tag, the same bytes every
  time. Homebrew and winget install the same programs. They are built on
  Node.js 22.23.5, which has October 2026's security fixes.
- API keys, an item of their own: `passhold create apikey`, read by
  reference (`passhold://personal/Payments/key`), `passhold list --kind
  apikey`, and `passhold export --kind apikey`. A key's earlier values are not
  shown with it.
- `passhold ssh-agent --socket <path>` with a relative path now prints the
  socket's full path, so `ssh` run from another folder finds it, unless that
  path is longer than a socket takes.
- `passhold inject --out` over a file that was already there makes it
  readable by its owner alone before writing, as it does a new file.
- `passhold run` keeps `PASSHOLD_SESSION` from the command however its name
  is spelled, since Windows reads `passhold_session` as the same variable.

## 0.1.0

- The first release, on npm (`@keyrook/passhold-cli`, Node.js 22 or later):
  sign in and unlock, `get`, `run`, `inject`, items made, changed and deleted
  in every vault, a family's shared ones among them, and an SSH agent.
