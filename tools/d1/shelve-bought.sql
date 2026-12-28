-- Puts the books members bought before the Worker did it itself (December
-- 2026) on their shelves: every order the buyer marked 已收到, unless they have
-- the book there already or have sold it on since.
--
-- worker.yml runs it after every deploy, but only the first run adds anything:
-- a book the buyer later takes off their shelf must not come back. The row in
-- `revisions` at the end is what says it has run.
INSERT OR IGNORE INTO shelves (uid, book_id, price, added_at)
SELECT r.buyer_uid, r.book_id, NULL, MIN(v.at)
FROM requests r
JOIN revisions v ON v.target = 'request:' || r.id AND v.action = 'request.received'
JOIN users u ON u.uid = r.buyer_uid AND u.status <> 'deleted'
WHERE r.status = 'received'
  AND NOT EXISTS (SELECT 1 FROM revisions WHERE target = 'shelves' AND action = 'shelf.bought')
  AND NOT EXISTS (
    SELECT 1 FROM shelves s
    JOIN books held ON held.id = s.book_id
    JOIN books bought ON bought.id = r.book_id
    WHERE s.uid = r.buyer_uid AND held.isbn = bought.isbn AND held.isbn <> ''
  )
  AND NOT EXISTS (
    SELECT 1 FROM copies c
    WHERE c.uid = r.buyer_uid AND c.book_id = r.book_id AND c.status = 'gone' AND c.created_at > v.at
  )
GROUP BY r.buyer_uid, r.book_id;

INSERT INTO revisions (uid, action, target, at)
SELECT 'system', 'shelf.bought', 'shelves', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM revisions WHERE target = 'shelves' AND action = 'shelf.bought');
