[Back to overview](../README.md)

# Preparing documents: extract, chunk, embed

```mermaid
flowchart LR
  SRC[Submitted document] --> EX[Extract text by section]
  EX --> FP{Text changed?}
  FP -- no --> SKIP[Skip: no cost]
  FP -- yes --> CH[Split into chunks]
  CH --> EM["Embed in batches<br/>(1536-dimension vectors)"]
  EM --> ST[("Store text, vectors<br/>and a keyword index")]
```

## Extracting text

- The first version read a shared document through a read-only API and walked every tab,
  heading, list, table, link and footnote, keeping each passage's source link.
- Anything it could not read (for example an empty equation) became an explicit warning,
  and warnings block publication instead of silently dropping text.
- Images are not interpreted; later, each image's written description was passed on
  instead, so instructions shown in screenshots were not lost.

## Chunking

Two strategies, one per source:

- **Section-aware chunks** for the original document: text is grouped by heading into
  chunks of up to about 4,200 characters, and each chunk is prefixed with its document and
  section title. A chunk that says "pay the fee" still carries which procedure it is from.
- **Fixed-size chunks** of about 2,400 characters for the editor version, counted by
  characters as people see them, so emoji and other special characters never shift the
  offsets used to cite text.

## Change detection and embedding

- A fingerprint of each section's text (ignoring whitespace) decides whether it changed.
  Unchanged text is never re-embedded; an unchanged update is recorded as "nothing to do".
- Changed chunks are embedded with OpenAI text-embedding-3-small (1536 dimensions), at
  most 64 chunks per request, and every vector is checked to belong to the chunk it was
  made for.
- Text and vectors are stored as an immutable version. Old versions are kept for rollback,
  but normal search never looks at them.

In this repository the same steps are in [src/ingest.js](../src/ingest.js), with an
offline embedding stand-in in [src/embed.js](../src/embed.js).
