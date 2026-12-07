# BEACON COMPUTING INITIATIVE

Lead Developer: Chance Joaquin Boone | Initials: CJB
Date: 2026-12-06 | Project: P0002 | Document: D000003 | Revision: R0001
Developer Seal: CJB-DEV-2026-12-06-P0002-D000003-R0001
Integrity: AGENTS.md.sha256

## Project identity and document control

This repository is BeaconComputingInitiative/BCIWhisper, project P0002.
Use the same project number in every local clone, branch and release of this project.

Before creating or revising a BCI deliverable, obtain its stable document number and
next revision from the user's central BCI-Project-Registry.json. Use the actual issue
date in America/Los_Angeles. The developer seal format is:
CJB-DEV-YYYY-MM-DD-P####-D######-R####.

Include Beacon Computing Initiative, Lead Developer: Chance Joaquin Boone, CJB,
year-month-day, project number, document number, revision and full developer seal.
Use valid source comments, document headers/footers or format-native metadata.
For binaries, add a controlled companion receipt/manifest instead of corrupting bytes.
Compute SHA-256 over final bytes and include a checksum sidecar or release manifest.
A checksum manifest excludes itself; record its fingerprint in a companion record.

December 2026 is the pilot; standard rollout starts January 1, 2027. New seals use
the current year automatically. Preserve historical seals and original dates. Keep
project/document IDs stable across revisions; increment revisions without resetting
IDs in January. Do not invent numbers or allocate from stale registry copies.

Proceed if and only if project identity, document allocation, source integrity and
the task's relevant execution/validation gates pass. State missing evidence explicitly.
Never change application behavior solely to apply document numbering.

## Historical source preservation

Hash existing source documents byte-for-byte into BCI-SOURCE-DOCUMENTS.json.
Keep their original headers, bytes, embedded dates and available filesystem times.
Record source timestamps separately from the audit/seal issue date. Preserve exact
Git author and committer timestamps; Git path history is not proof of original
creation time. Cross-check references against developer logs and flag missing or
conflicting evidence. Never silently change source dates to make a log match.
