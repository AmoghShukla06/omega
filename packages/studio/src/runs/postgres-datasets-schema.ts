// The shared dataset catalog for a Postgres run store: current rows and immutable versions live beside runs so every serve replica sees the same datasets.
// Rows are JSON rather than a second relational model because the Studio dataset protocol already defines the stable shape and limits.
export const DATASETS_MIGRATION = `
  CREATE TABLE studio_datasets (
    scope_key text NOT NULL,
    name text NOT NULL,
    rows_json text,
    versions_json text NOT NULL,
    updated_at text NOT NULL,
    PRIMARY KEY (scope_key, name)
  );
  CREATE INDEX studio_datasets_by_scope ON studio_datasets (scope_key, name);
`;
