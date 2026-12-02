CREATE TABLE IF NOT EXISTS polska_objects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS wojewodztwo_objects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS podregion_objects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS powiat_objects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS gmina_objects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS miasto_na_prawach_powiatu_objects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS geographies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  legacy_id TEXT NOT NULL UNIQUE,
  object_id TEXT NOT NULL,
  geography_group_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  role TEXT NOT NULL,
  geography_object_id INTEGER NOT NULL,
  value TEXT NOT NULL,
  operator_object_id TEXT,
  FOREIGN KEY (object_id) REFERENCES workspace_objects(object_id) ON DELETE CASCADE,
  FOREIGN KEY (geography_group_id) REFERENCES geography_groups(id) ON DELETE CASCADE,
  FOREIGN KEY (operator_object_id) REFERENCES workspace_objects(object_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_geographies_group ON geographies(geography_group_id);
CREATE INDEX IF NOT EXISTS ix_geographies_object ON geographies(object_id);
