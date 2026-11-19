-- Versioned knowledge base with gated releases, hybrid retrieval and live answer evaluation.
-- In production this ran on PostgreSQL + pgvector behind n8n Postgres nodes.
-- Every function here is called with bound parameters; the agent never writes SQL.

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Knowledge storage -------------------------------------------------------------

-- Immutable text revision of one region's procedure document.
CREATE TABLE kb_revisions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region       text NOT NULL,
  title        text NOT NULL,
  source_url   text NOT NULL,
  body         text NOT NULL,
  fingerprint  text NOT NULL,              -- canonical hash of the extracted text
  warnings     jsonb NOT NULL DEFAULT '[]', -- extraction problems found while parsing
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (region, fingerprint)
);

-- Passages of a revision with an embedding and a full-text index.
CREATE TABLE kb_chunks (
  revision_id  uuid NOT NULL REFERENCES kb_revisions(id),
  ordinal      int  NOT NULL,
  heading      text NOT NULL,
  body         text NOT NULL,
  source_url   text NOT NULL,
  embedding    vector NOT NULL,
  -- Heading words weigh more than body words, so "fee" ranks the Fees section above a
  -- step that merely mentions paying a fee.
  search       tsvector GENERATED ALWAYS AS (
                 setweight(to_tsvector('english', heading), 'A') || setweight(to_tsvector('english', body), 'B')
               ) STORED,
  PRIMARY KEY (revision_id, ordinal)
);
CREATE INDEX kb_chunks_search ON kb_chunks USING gin (search);

-- A proposed complete map of region -> revision. Nothing is live until it is published.
CREATE TABLE kb_candidates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  manifest         jsonb NOT NULL,          -- {"NL": "<revision uuid>", ...}
  base_release_id  uuid,                    -- the release this candidate was prepared against
  report           jsonb NOT NULL DEFAULT '{}',
  status           text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','published','rejected')),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Release-gate evidence. Publication requires a passing row of every kind.
CREATE TABLE kb_evaluations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  uuid NOT NULL REFERENCES kb_candidates(id),
  kind          text NOT NULL CHECK (kind IN ('integrity','retrieval','answers')),
  passed        boolean NOT NULL,
  summary       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Append-only audit of every published or rolled-back manifest.
CREATE TABLE kb_releases (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id        uuid REFERENCES kb_candidates(id),
  manifest            jsonb NOT NULL,
  previous_release_id uuid,
  action              text NOT NULL CHECK (action IN ('publish','rollback')),
  reviewer            text NOT NULL,
  note                text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Exactly one active pointer. Swapping it is the only way knowledge changes for users.
CREATE TABLE kb_active (
  singleton   boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  release_id  uuid NOT NULL REFERENCES kb_releases(id),
  changed_at  timestamptz NOT NULL DEFAULT now()
);

-- Publish a candidate atomically. Refuses unless every gate passed for this exact candidate
-- and the active release is still the one the operator reviewed against (no lost updates).
CREATE FUNCTION kb_publish(p_candidate uuid, p_expected_active uuid, p_reviewer text, p_note text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_candidate kb_candidates;
  v_active    uuid;
  v_release   uuid;
  v_missing   text[];
BEGIN
  SELECT * INTO v_candidate FROM kb_candidates WHERE id = p_candidate FOR UPDATE;
  IF NOT FOUND OR v_candidate.status <> 'prepared' THEN
    RAISE EXCEPTION 'candidate % is not publishable', p_candidate;
  END IF;

  SELECT release_id INTO v_active FROM kb_active WHERE singleton FOR UPDATE;
  IF v_active IS DISTINCT FROM p_expected_active THEN
    RAISE EXCEPTION 'active release changed since review (expected %, found %)', p_expected_active, v_active;
  END IF;

  SELECT array_agg(k) INTO v_missing
  FROM unnest(ARRAY['integrity','retrieval','answers']) AS k
  WHERE NOT EXISTS (
    SELECT 1 FROM kb_evaluations e
    WHERE e.candidate_id = p_candidate AND e.kind = k AND e.passed
      AND e.created_at = (SELECT max(created_at) FROM kb_evaluations x WHERE x.candidate_id = p_candidate AND x.kind = k)
  );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'release gates not passed: %', array_to_string(v_missing, ', ');
  END IF;

  IF coalesce(trim(p_reviewer), '') = '' OR coalesce(trim(p_note), '') = '' THEN
    RAISE EXCEPTION 'reviewer and review note are required';
  END IF;

  INSERT INTO kb_releases (candidate_id, manifest, previous_release_id, action, reviewer, note)
  VALUES (p_candidate, v_candidate.manifest, v_active, 'publish', p_reviewer, p_note)
  RETURNING id INTO v_release;

  INSERT INTO kb_active (singleton, release_id) VALUES (true, v_release)
  ON CONFLICT (singleton) DO UPDATE SET release_id = excluded.release_id, changed_at = now();

  UPDATE kb_candidates SET status = 'published' WHERE id = p_candidate;
  RETURN v_release;
END $$;

-- Roll back by re-activating an older manifest as a new audited release.
-- Stored text and vectors are reused; nothing is re-embedded.
CREATE FUNCTION kb_rollback(p_target uuid, p_expected_active uuid, p_reviewer text, p_note text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_active  uuid;
  v_release uuid;
BEGIN
  SELECT release_id INTO v_active FROM kb_active WHERE singleton FOR UPDATE;
  IF v_active IS DISTINCT FROM p_expected_active THEN
    RAISE EXCEPTION 'active release changed since review';
  END IF;
  INSERT INTO kb_releases (candidate_id, manifest, previous_release_id, action, reviewer, note)
  SELECT candidate_id, manifest, v_active, 'rollback', p_reviewer, p_note FROM kb_releases WHERE id = p_target
  RETURNING id INTO v_release;
  IF v_release IS NULL THEN RAISE EXCEPTION 'unknown release %', p_target; END IF;
  UPDATE kb_active SET release_id = v_release, changed_at = now() WHERE singleton;
  RETURN v_release;
END $$;

-- 2. Hybrid retrieval ---------------------------------------------------------------
-- Retrieval is always pinned to one region inside one release (or a candidate during
-- release checks), so answers can never mix regions or leak unpublished text.
-- Keyword rank and vector rank are fused with reciprocal-rank fusion (k = 60).
CREATE FUNCTION kb_retrieve(
  p_region text, p_query text, p_query_vec vector, p_limit int DEFAULT 8,
  p_release uuid DEFAULT NULL, p_candidate uuid DEFAULT NULL
) RETURNS TABLE (ordinal int, heading text, body text, source_url text, revision_id uuid, score float8)
LANGUAGE sql STABLE AS $$
  WITH manifest AS (
    SELECT CASE
      WHEN p_candidate IS NOT NULL THEN (SELECT manifest FROM kb_candidates WHERE id = p_candidate)
      ELSE (SELECT r.manifest FROM kb_releases r WHERE r.id = coalesce(p_release, (SELECT release_id FROM kb_active)))
    END AS m
  ), eligible AS (
    SELECT c.* FROM kb_chunks c, manifest
    WHERE c.revision_id = (manifest.m ->> p_region)::uuid
  ), semantic AS (
    SELECT e.ordinal, row_number() OVER (ORDER BY e.embedding <=> p_query_vec, e.ordinal) AS rnk
    FROM eligible e ORDER BY e.embedding <=> p_query_vec, e.ordinal LIMIT 30
  ), lexical AS (
    SELECT e.ordinal,
           row_number() OVER (ORDER BY ts_rank_cd(e.search, websearch_to_tsquery('english', p_query)) DESC, e.ordinal) AS rnk
    FROM eligible e WHERE e.search @@ websearch_to_tsquery('english', p_query)
    ORDER BY 2 LIMIT 30
  )
  SELECT e.ordinal, e.heading, e.body, e.source_url, e.revision_id,
         coalesce(1.0 / (60 + s.rnk), 0) + coalesce(1.0 / (60 + l.rnk), 0) AS score
  FROM eligible e
  LEFT JOIN semantic s ON s.ordinal = e.ordinal
  LEFT JOIN lexical  l ON l.ordinal = e.ordinal
  WHERE s.ordinal IS NOT NULL OR l.ordinal IS NOT NULL
  ORDER BY score DESC, e.ordinal
  LIMIT p_limit
$$;

-- 3. Conversation provenance and live evaluation -------------------------------------

CREATE TABLE agent_turns (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  interface   text NOT NULL CHECK (interface IN ('slack','editor-chat','synthetic')),
  question    text NOT NULL,
  region      text,
  answer      text NOT NULL,
  citations   jsonb NOT NULL DEFAULT '[]',   -- source URLs the answer cited
  release_id  uuid NOT NULL,                 -- the release the answer was pinned to
  evidence    jsonb NOT NULL DEFAULT '[]',   -- passages actually retrieved (the trace)
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One evaluation run per completed answer, worked by a leased background evaluator.
CREATE TABLE eval_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id      uuid NOT NULL UNIQUE REFERENCES agent_turns(id), -- unique: no duplicate queue entries
  is_test      boolean NOT NULL DEFAULT false,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','error')),
  attempts     int  NOT NULL DEFAULT 0,
  lease_token  uuid,
  lease_until  timestamptz,
  outcome      text CHECK (outcome IN ('healthy','review','critical')),
  findings     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);

-- Human dispositions are appended, never overwritten.
CREATE TABLE eval_reviews (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       uuid NOT NULL REFERENCES eval_runs(id),
  reviewer     text NOT NULL,
  disposition  text NOT NULL CHECK (disposition IN ('confirmed_issue','false_positive','resolved','needs_source_review')),
  note         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Claim one due run. SKIP LOCKED lets several evaluators run without double work;
-- an expired lease is reclaimable; three attempts is the hard budget.
CREATE FUNCTION eval_claim(p_now timestamptz DEFAULT now(), p_lease interval DEFAULT '15 minutes')
RETURNS SETOF eval_runs LANGUAGE sql AS $$
  WITH picked AS (
    SELECT id FROM eval_runs
    WHERE (status = 'pending' OR (status = 'processing' AND lease_until < p_now)) AND attempts < 3
    ORDER BY created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  UPDATE eval_runs r
  SET status = 'processing', attempts = attempts + 1, lease_token = gen_random_uuid(), lease_until = p_now + p_lease
  FROM picked WHERE r.id = picked.id
  RETURNING r.*
$$;

-- Save a result only if the caller still owns the lease. A late, timed-out worker cannot
-- overwrite the result of the worker that replaced it.
CREATE FUNCTION eval_save(p_run uuid, p_token uuid, p_outcome text, p_findings jsonb, p_now timestamptz DEFAULT now())
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE eval_runs
  SET status = 'done', outcome = p_outcome, findings = p_findings, finished_at = p_now, lease_token = NULL
  WHERE id = p_run AND lease_token = p_token AND status = 'processing' AND lease_until >= p_now;
  RETURN FOUND;
END $$;

-- Hourly health: leases that expired on their last allowed attempt become visible errors.
CREATE FUNCTION eval_mark_exhausted(p_now timestamptz DEFAULT now())
RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  UPDATE eval_runs SET status = 'error', lease_token = NULL, finished_at = p_now
  WHERE status = 'processing' AND lease_until < p_now AND attempts >= 3;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
