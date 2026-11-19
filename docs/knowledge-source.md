[Back to overview](../README.md)

# Where the knowledge comes from

The knowledge first lived in one shared document that n8n read through a read-only API,
walking every tab, heading, list, table and link. Many people editing one document
meant half-finished edits, unclear ownership and no review step. I moved the source into
a **knowledge editor inside the operations app** I built for the team
([operations-hub-demo](https://github.com/abdoamr-ai/operations-hub-demo)), and
connected it to n8n directly.

```mermaid
sequenceDiagram
  participant U as Editor user
  participant App as Operations app
  participant N as n8n
  participant DB as Knowledge DB
  U->>App: edit a document, assign tabs to categories, submit
  App->>N: signed webhook: submission (job id)
  N-->>App: durable receipt (fast)
  N->>N: worker claims the job (15-minute lease)
  N->>App: fetch the exact submitted export
  N->>N: validate ids, hashes, tab tree, categories
  N->>DB: stage changed text, embed missing passages
  N->>N: integrity, retrieval and answer checks
  N->>App: re-read export, confirm submitter still allowed
  N->>DB: publish release + receipt in one transaction
  N->>App: callback: completed, release id, report
```

## Who owns what

- **The app** owns documents, immutable versions, tabs and their IDs, category settings,
  permissions and submission approval.
- **n8n** owns reading the submitted version, the processing job, embeddings, storage,
  validation, publication and reports.
- The browser never receives an n8n, database or model credential. Each direction uses
  its own scoped bearer credential, and webhooks are signed.

## Documents, tabs and categories

- A document is made of **tabs** (sections). Each tab has a stable ID, so renaming or
  moving it never changes its identity.
- Each submitted tab is explicitly assigned to a **category** (for example one location, or
  general guidance). One tab is authoritative per category; a title only suggests an
  assignment, it never decides it.
- **Withdrawal is explicit.** A deleted tab stays live until its withdrawal is confirmed and
  published. Withdrawn passages leave retrieval, but their history and vectors are kept.

## Processing a submission

1. The submission webhook stores the job and returns a receipt immediately.
2. A worker claims one job at a time with a lease, so a crash is picked up again.
3. It downloads the exact submitted export and validates identities, content hashes and
   the tab tree before anything is stored.
4. Changed text is staged and only passages without vectors are embedded, in bounded
   batches.
5. Integrity, retrieval and answer checks run against this candidate
   ([Release gates](release-gates.md)). Answer checks run one category per step and resume
   where they stopped.
6. The export is read again to confirm the submitter is still allowed to publish.
7. The release pointer, the receipt and the outbox message commit together. A stale
   baseline, missing vector, failed check, category conflict or revoked submitter stops
   publication.
8. A callback tells the app the result. A duplicate delivery gets the saved receipt, never
   a second release.

## Rollback across both systems

Rollback first places a barrier in the app that blocks new submissions. n8n restores a
retained release atomically, then an outbox applies the matching state back to the app,
retrying lost callbacks. A stale rollback lifts the barrier and records the failure.
