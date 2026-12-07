-- The answers an agent proposes with a question or request (`intercom ask "…" --option A --option B`): the person
-- picks one in the Respond drawer or writes something else. Null when none were given.
ALTER TABLE messages ADD COLUMN options text[] NULL;
