-- Altbuchungen bleiben unverändert; nur neue Ausführungen erhalten einen Schlüssel.
BEGIN;
ALTER TABLE order_intents ADD COLUMN IF NOT EXISTS execution_key text;
CREATE UNIQUE INDEX IF NOT EXISTS order_intents_execution_unique
  ON order_intents (account, execution_key) WHERE execution_key IS NOT NULL;
COMMIT;
