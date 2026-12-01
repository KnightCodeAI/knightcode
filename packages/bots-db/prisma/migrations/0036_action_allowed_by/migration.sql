-- Why an action ran without a card, in the owner's terms: their Always allow rule, Never ask, a routine's grant, or
-- Auto-Review against their own words (quoted). An action the owner approved on its card has its approval instead.
ALTER TABLE actions ADD COLUMN allowed_by text;
