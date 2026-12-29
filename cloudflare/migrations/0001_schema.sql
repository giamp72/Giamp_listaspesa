-- Schema D1 (SQLite) di Lista della Spesa.
-- Le regole di accesso (RLS su Supabase) sono in src/worker.js.
-- Le chiavi esterne composte (id, list_id) impediscono di mescolare righe di liste diverse.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,              -- sempre minuscola
  name TEXT,
  password_hash TEXT,                      -- NULL: l'utente non può accedere
  must_change INTEGER NOT NULL DEFAULT 1,  -- 1: password temporanea da cambiare
  temp_expires_at TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE shopping_lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_lists_owner ON shopping_lists(owner_id);

CREATE TABLE shopping_list_members (
  list_id TEXT NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (list_id, user_id)
);
CREATE INDEX idx_members_user ON shopping_list_members(user_id);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (list_id, name),
  UNIQUE (id, list_id)
);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL,
  description TEXT NOT NULL,
  image_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (id, list_id),
  -- NO ACTION: un reparto con prodotti non si elimina, ma la cascata dalla lista funziona
  FOREIGN KEY (category_id, list_id) REFERENCES categories(id, list_id)
);
CREATE INDEX idx_products_list ON products(list_id);
CREATE INDEX idx_products_category ON products(category_id, list_id);

CREATE TABLE list_items (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'to_buy' CHECK (status IN ('to_buy','purchased')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (list_id, product_id),
  FOREIGN KEY (product_id, list_id) REFERENCES products(id, list_id) ON DELETE CASCADE
);
CREATE INDEX idx_items_product ON list_items(product_id, list_id);

CREATE TABLE list_category_order (
  list_id TEXT NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (list_id, category_id),
  FOREIGN KEY (category_id, list_id) REFERENCES categories(id, list_id) ON DELETE CASCADE
);
CREATE INDEX idx_order_category ON list_category_order(category_id, list_id);

CREATE TABLE purchase_history (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  list_id TEXT NOT NULL REFERENCES shopping_lists(id) ON DELETE CASCADE,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  product_description TEXT NOT NULL,
  category_name TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  purchased_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_history_user_date ON purchase_history(user_id, purchased_at DESC);
CREATE INDEX idx_history_list ON purchase_history(list_id);
CREATE INDEX idx_history_product ON purchase_history(product_id);

CREATE TABLE loyalty_cards (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  image_data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Modelli di lista: conservati, ma non ancora usati dall'interfaccia.
CREATE TABLE list_templates (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source_list_id TEXT REFERENCES shopping_lists(id) ON DELETE SET NULL,
  recurrence TEXT NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','weekly','biweekly','monthly')),
  next_run_date TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE list_template_items (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES list_templates(id) ON DELETE CASCADE,
  category_name TEXT NOT NULL,
  description TEXT NOT NULL,
  image_url TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_template_items ON list_template_items(template_id);

-- Foto dei prodotti, già ridimensionate dal browser (JPEG in base64).
CREATE TABLE images (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
