-- Two magazines that were added before the catalogue kept ISSNs (2 January 2027),
-- with the barcodes they were listed under.
--
-- worker.yml runs it after every deploy; there is nothing left to do after the
-- first. The records first: they are only changed while `issns` lacks the book.
UPDATE community_docs SET doc = json_set(doc, '$.issn', '2415-4385', '$.barcode', '9772415438297')
  WHERE id = (SELECT id FROM book_numbers WHERE n = 146372) AND json_extract(doc, '$.title') = 'SAMPLE 樣本 29'
    AND id NOT IN (SELECT id FROM issns);
UPDATE community_docs SET doc = json_set(doc, '$.issn', '2708-9940', '$.barcode', '977270899400401')
  WHERE id = (SELECT id FROM book_numbers WHERE n = 146369) AND json_extract(doc, '$.title') = '美紙 ISSUE 21'
    AND id NOT IN (SELECT id FROM issns);
INSERT OR IGNORE INTO issns (id, issn, code)
  SELECT id, json_extract(doc, '$.issn'), json_extract(doc, '$.barcode') FROM community_docs
  WHERE id IN (SELECT id FROM book_numbers WHERE n IN (146372, 146369)) AND json_extract(doc, '$.barcode') IS NOT NULL;
