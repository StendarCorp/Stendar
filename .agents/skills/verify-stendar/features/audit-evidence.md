# Local audit integrity

Stendar verifies the local audit chain through the curated CLI, exports signed evidence, and accepts that export through the independent offline verifier.

## Sub-features

- Initial chain verification after earlier mutations
- Paged `stendar audit read` that accounts for every chain record
- Signed audit export that names its folder and record counts
- Offline `stendar evidence verify`
- Final chain verification

## How to get to it (user POV)

Run:

```bash
stendar audit verify
stendar audit read --limit 50
stendar audit export
stendar evidence verify <manifest> --public-key <key> --export <export>
```

## Driving it with the verification helper

After credential revocation and unavailable-capability checks, the helper runs `stendar audit verify`, then reads every `stendar audit read` page as the person, then runs `stendar audit export`. It feeds the exported manifest, public key, and export file from the folder that the export result names to `stendar evidence verify`. It verifies the chain again at the end.

The feature passes when all of these hold:

- Initial verification reports `kind: "verified"` and `ok: true`.
- The records shown across the read pages plus each page's `withheldRecords` equal the initial `checkedRecords`.
- The export result's `exportDirectory` is the scratch state's `audit-exports` folder.
- The export result's `recordCount` equals the export file's line count.
- `recordCount` plus `withheldRecords`, the records stored up to the last exported one, equals the manifest's `auditHead` ordinal. This holds because the initial verification found nothing lost or damaged.
- The offline verifier exits 0.
- Final verification reports `ok: true` with at least one checked record.

Evidence:

- `30-audit-verify-initial.json`
- `30a-audit-read-pages.json`
- `31-audit-export.json`
- `32-audit-offline-verify.json`
- `33-audit-verify-final.json`

## Gotchas

This feature uses top-level `stendar audit verify` and `stendar audit export`. `stendar local audit` is a retired command that names `stendar audit` and fails.

Do not inspect SQLite directly as the proof. Use the product audit and evidence interfaces.

MCP has no dedicated audit verify or export tool. Through `stendar_query`, where the runtime allows it, an agent can read audit records with the kind `audit.read`, which needs the `audit:read` scope, and verify the chain with the kind `audit.verify`, which needs the `audit:verify` scope and returns no records.
