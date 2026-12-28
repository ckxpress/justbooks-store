-- Members' lists first said 出版者不詳 for a publisher that is missing, and since
-- 29 December 2026 say 不詳. Changes the books saved before that, and those that
-- wait for approval. Imported records keep the words of their source.
--
-- worker.yml runs it after every deploy; there is nothing left to do after the
-- first.
UPDATE books SET publisher = '不詳' WHERE publisher = '出版者不詳' AND dataset = 'community';
UPDATE community_docs SET doc = json_set(doc, '$.publisher', '不詳') WHERE json_extract(doc, '$.publisher') = '出版者不詳';
UPDATE list_books SET doc = json_set(doc, '$.publisher', '不詳') WHERE json_extract(doc, '$.publisher') = '出版者不詳';
