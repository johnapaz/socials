-- A send to Voy claims its action row first, so two tabs can't send one card at once. The claim
-- token lets only the request that holds it record the outcome.
ALTER TABLE actions ADD COLUMN claim TEXT;
