-- DROP TABLE takes ACCESS EXCLUSIVE locks until the migration transaction commits.
-- Qualify every relation so replay cannot fall through to public.
-- capybara:allow-destructive the kernel owns stops since rc.46 and no worker consumes legacy receipts
DROP TABLE IF EXISTS plugin_device_e2b.stop_receipts;
-- capybara:allow-destructive discard unfinished commands and pending stops after legacy VM cleanup because no worker can resume them
DROP TABLE IF EXISTS plugin_device_e2b.commands;
-- capybara:allow-destructive discard stale bindings and stranded retirement and policy work after legacy VM cleanup
DROP TABLE IF EXISTS plugin_device_e2b.instances;
