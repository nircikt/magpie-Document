# magpie-Document

Repository: https://github.com/nircikt/magpie-Document

Icon source: https://docs.qq.com/favicon.ico

A clean, independent Magpie provider and tool bridge. It does not fork or copy any existing plugin.

## Install

```bash
magpie plugin add github:nircikt/magpie-Document
```

## Sign in

```bash
magpie plugin login tdocs-pro
```

## Capabilities

- Provider: chat-compatible `/chat/completions`, `/models`, usage, browser/API sign-in.
- Local files: list, read, write, exact patch, delete, copy across all local directories with full path access.
- Browser: open http(s) pages and extract visible text; no scripts are executed.
- GitHub: check login, read files, write one file, or push multiple local files in one commit via `gh`.
- Diagnostics: `capabilities` reports permissions and limits.

## Security

- Credentials stay with Magpie; no token is written into files or logs.
- File writes are atomic; `old_text` patching refuses ambiguous matches.
- Browser access allows only `http(s)` and strips scripts/styles.
- GitHub actions use the local `gh` login and do not embed tokens.
- All mutating operations are written to stderr as JSON audit events.

## Tools

`capabilities`, `file_list`, `file_read`, `file_write`, `file_patch`, `file_delete`, `file_copy`, `browser_open`, `browser_read`, `http_json`, `github_status`, `github_read`, `github_write`, `github_push`.

