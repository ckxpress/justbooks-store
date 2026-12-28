-- Deletes the wish list for good: the books members had marked 想要這本, and
-- the changes to them in `revisions`. The feature was removed in December 2026
-- and k decided its data should go too, which is why this one table may be
-- dropped when marketplace.sql says none of them may.
--
-- worker.yml runs it once the Worker that no longer reads the table is live.
-- Safe to run again.
DROP TABLE IF EXISTS wants;
DELETE FROM revisions WHERE action IN ('want.add', 'want.remove');
