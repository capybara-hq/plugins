-- Lock before checking for work, including on upgrades that skipped rc.46.
-- Qualify every relation so replay cannot fall through to public.
-- capybara:allow-destructive conditional drain checks must also run safely after the tables are gone
DO $$
BEGIN
    IF current_setting('capybara.rls', true) = 'enforce'
       AND current_setting('capybara.scope', true) IS DISTINCT FROM 'platform' THEN
        RAISE EXCEPTION 'Cannot verify the E2B drain outside platform scope';
    END IF;
    IF to_regclass('plugin_device_e2b.instances') IS NOT NULL THEN
        LOCK TABLE plugin_device_e2b.instances IN ACCESS EXCLUSIVE MODE;
        IF EXISTS (SELECT FROM plugin_device_e2b.instances
                   WHERE policy_writer IS NOT NULL OR policy_cleanup
                      OR lifecycle NOT IN ('active', 'retired')) THEN
            RAISE EXCEPTION 'Drain legacy E2B policy and retirement work before upgrading';
        END IF;
    END IF;
    IF to_regclass('plugin_device_e2b.commands') IS NOT NULL THEN
        LOCK TABLE plugin_device_e2b.commands IN ACCESS EXCLUSIVE MODE;
        IF EXISTS (SELECT FROM plugin_device_e2b.commands
                   WHERE disposition = 'pending' OR (disposition = 'admitted' AND NOT finished)) THEN
            RAISE EXCEPTION 'Drain legacy E2B commands before upgrading';
        END IF;
    END IF;
END
$$;

-- capybara:allow-destructive rc.46 moved stop handling to the kernel, so legacy receipts are obsolete
DROP TABLE IF EXISTS plugin_device_e2b.stop_receipts;
-- capybara:allow-destructive rc.46 stopped using command history and the guard excludes unfinished work
DROP TABLE IF EXISTS plugin_device_e2b.commands;
-- capybara:allow-destructive rc.46 uses kernel bindings and the guard excludes pending policy and retirement work
DROP TABLE IF EXISTS plugin_device_e2b.instances;
