# Changelog

## 1.3.1

- Stop the model from claiming it runs in a cloud sandbox: the local-execution manual now carries an explicit fact-correction block ("you run on the user's machine, file_list/file_read/shell_exec act on the real filesystem, no /workspace-only limit"), so capability questions are answered from a real action result instead of a guess.
- Broaden `isLocalTask` triggers: capability questions (能读/能否读/能不能看/看得到/读不读/沙箱/本机/工作目录/cwd), Unix-style paths (`[A-Za-z]:/`, `/workspace`, `/home/`, `/tmp/`) and `.jsonl` now route into local-execution mode.
- Live evidence: asking "你可以读取本机文件嘛" now runs `file_list` on the user's home directory and answers from the listing; asking for the D drive lists real entries and reads a real `.txt`.

## 1.3.0

- Support image input: OpenAI `image_url` and Anthropic `image` content parts are bridged to the upstream instead of rejected with HTTP 415.
- data URLs are uploaded via `POST /v1/image/upload?usage=5` (multipart `file`) to get a CDN URL; public http(s) URLs are inlined directly. The URL is inlined as `<docs-ai-image filename mime-type>URL</docs-ai-image>` and recognized by the upstream server-side tool (Fetch/ViewImage). Uploads are cached by byte hash so multi-turn resends keep the rendered text stable for incremental threads.
- Declare `capabilities.input.image: true` (output stays text-only); non-image attachments still return 415.
- Fix `isLocalTask` matching the `s:/` inside `https://` URLs, so image/CDN links no longer flip ordinary Q&A into local-execution mode.
- Add `scripts/check.mjs` self-check and `scripts/verify-release.mjs` seven-gate; include tests and check in the package files whitelist.

## 1.2.1

- Fix first-turn failures caused by oversized host history: compact old context while preserving the current task.
- Keep ordinary conversation separate from local execution; greetings no longer load the local action manual.
- Isolate implicit sessions by conversation history to avoid carrying another model's thread into Document.

## 1.2.0

- Remove host tool hooks and bridge modules; execute local actions inside the provider.
- Preserve conversation roles and upstream threads with account/model isolation.
- Fix SSE errors, usage token counts, cancellation, and quota parsing.
- Add regression coverage for real file writes, readback, shell commands and multi-turn requests.

## 1.0.1

- Fix Magpie provider registration by exporting `auth` and `provider` sections.

## 1.0.0

- Independent Magpie provider and 14-tool bridge.
- Full local filesystem read/write/patch/copy/delete support.
- Browser text extraction and authenticated JSON requests.
- GitHub read, single-file write, and multi-file atomic push.
- Audit logging, atomic writes, deterministic schema, and smoke tests.
