-- R-ELG-03, FPO arts 48(2)(a) and 50A(1)(a): a statement counts only if signed "within the period of twelve months ending with the
-- day on which the communication is made", so it runs out at 00:00 London on the anniversary of the UK date it was signed on
-- (29 February: on 28 February). Up to 0.4.1 the app wrote the signing instant a year on, in UTC, which kept it for part of the
-- anniversary. Statements already stored get the new end, and only where it is earlier: no end moves later. The signing instant
-- is the stored end a year back, in UTC: it was written from the app's clock, which created_at (the database's) need not match.
-- signed_on stays as signed (it is part of the signed payload's hash).
UPDATE eligibility_statement
   SET expires_at = ((((expires_at AT TIME ZONE 'UTC') - interval '1 year') AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/London')::date + interval '1 year')::timestamp AT TIME ZONE 'Europe/London'
 WHERE expires_at > ((((expires_at AT TIME ZONE 'UTC') - interval '1 year') AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/London')::date + interval '1 year')::timestamp AT TIME ZONE 'Europe/London';
