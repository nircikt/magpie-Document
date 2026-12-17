# Changelog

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
