-- Qualify each name so replay cannot fall through to a table on the public search path.
-- capybara:allow-destructive The kernel owns stop evidence after the in-process provider drains.
DROP TABLE IF EXISTS plugin_device_e2b.stop_receipts;
-- capybara:allow-destructive The kernel owns command tags after the in-process provider drains.
DROP TABLE IF EXISTS plugin_device_e2b.commands;
-- capybara:allow-destructive Legacy instances are retired by marker through the operator CLI.
DROP TABLE IF EXISTS plugin_device_e2b.instances;
