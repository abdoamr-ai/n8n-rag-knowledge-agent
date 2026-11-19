[Back to overview](../README.md)

# Release gates and rollback

Three words used below:

- **Category**: one area of knowledge, for example one location or one topic.
- **Version**: one saved copy of a category's text and its vectors. Versions never change.
- **Release**: the list of which version of each category is live.

```mermaid
flowchart LR
  C["Candidate release<br/>(new versions + unchanged ones)"] --> G1[Integrity check]
  G1 --> G2[Retrieval check]
  G2 --> G3[Answer check]
  G3 --> P["Publish: database re-checks,<br/>then switches the live pointer"]
  P --> LIVE[(Live release)]
  LIVE -.->|rollback: re-activate an old release| LIVE
```

## The three checks

| Check | In plain words |
| --- | --- |
| Integrity | Each category in the release points to a version of that same category, the version has text and chunks, and every vector is valid. No extraction warnings. |
| Retrieval | A set of test questions, each with a known right section. The right section must appear in the top 3 results for most of them (hit@3), and no result may come from a different category. Mean reciprocal rank also scores how high it appears: 1st = 1, 2nd = 0.5, 3rd = 0.33. |
| Answers | End-to-end answers must contain the required facts, cite the right source, cite only text they actually retrieved, and refuse categories that are not covered. |

These checks are stored against the exact candidate. The database's publish function
refuses unless all three passed for that candidate, so no workflow can skip them.
[src/release-checks.js](../src/release-checks.js)

## Publishing and rollback

- Publishing switches one pointer inside one transaction, so people never see a
  half-updated set. [db/schema.sql](../db/schema.sql)
- Publishing requires the release the reviewer worked against; if someone else published
  in between, the database refuses instead of overwriting their work.
- Rollback re-activates an old release as a new, audited release. Stored text and vectors
  are reused, so it is instant and costs nothing.
