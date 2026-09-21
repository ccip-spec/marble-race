-- =====================================================================
-- Migration: add brightness (C) channel to color fingerprints
--            + update all 6 marble fingerprints from new calibration
-- =====================================================================
-- Run this from psql or pgAdmin:
--   psql -h localhost -U postgres -d marble_race -f update_fingerprints.sql
-- Or paste it into pgAdmin's Query Tool.
--
-- It is safe to run more than once.
-- =====================================================================

-- Step 1: add `c` column if it doesn't exist
ALTER TABLE color_fingerprints ADD COLUMN IF NOT EXISTS c INTEGER NOT NULL DEFAULT 0;

-- Step 2: update fingerprints from latest 50-roll calibration
UPDATE color_fingerprints SET r = 1684, g = 1065, b = 378,  c = 3124
 WHERE marble_id = (SELECT id FROM marbles WHERE name = 'Yellow');

UPDATE color_fingerprints SET r = 1226, g = 333,  b = 217,  c = 1679
 WHERE marble_id = (SELECT id FROM marbles WHERE name = 'Orange');

UPDATE color_fingerprints SET r = 978,  g = 795,  b = 312,  c = 2049
 WHERE marble_id = (SELECT id FROM marbles WHERE name = 'Green');

UPDATE color_fingerprints SET r = 1847, g = 1333, b = 853,  c = 3988
 WHERE marble_id = (SELECT id FROM marbles WHERE name = 'White');

UPDATE color_fingerprints SET r = 599,  g = 160,  b = 136,  c = 808
 WHERE marble_id = (SELECT id FROM marbles WHERE name = 'Red');

UPDATE color_fingerprints SET r = 468,  g = 658,  b = 506,  c = 1610
 WHERE marble_id = (SELECT id FROM marbles WHERE name = 'Blue');

-- Step 3: verify
SELECT m.name, cf.r, cf.g, cf.b, cf.c
  FROM marbles m
  JOIN color_fingerprints cf ON cf.marble_id = m.id
 WHERE m.name IN ('Yellow','Orange','Green','White','Red','Blue')
 ORDER BY m.name;
