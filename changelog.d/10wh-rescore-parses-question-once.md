**The step that re-scores the best search results reads the question's vector once instead of twice for every passage.**

### Fixed

- When the database reuses one plan for the statement that re-scores the top passages, as it does on a long-lived connection after a few searches, that plan converted the whole question vector from text two times for each passage. The statement now converts it once on both engines, and `gbrain` sends it to the database once instead of twice. The scores are the same.
