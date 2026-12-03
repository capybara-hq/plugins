ALTER TABLE decisions
  ADD COLUMN IF NOT EXISTS inbox_posts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS inbox_escalated boolean NOT NULL DEFAULT false;

-- Preserve live decision recipients that already have a legacy inbox item.
-- Unmapped item IDs stay in the decision's stored ID arrays for direct resolution.
UPDATE decisions AS decision
SET inbox_posts = (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object('accountId', recipient.account_id, 'step', posted.step, 'itemId', posted.item_id)
        ORDER BY recipient.account_id, posted.step
      ), '[]'::jsonb)
      FROM jsonb_each(decision.inbox_by_account) AS recipient(account_id, posts)
      CROSS JOIN LATERAL jsonb_each_text(recipient.posts) AS posted(step, item_id)
      WHERE posted.step IN ('notify', 'remind') AND posted.item_id <> ''
    ),
    inbox_escalated = escalated_at IS NOT NULL
WHERE state = 'open' AND (inbox_by_account <> '{}'::jsonb OR escalated_at IS NOT NULL);
