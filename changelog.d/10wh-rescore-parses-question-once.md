**Re-scoring search results on Postgres reads the question's vector once instead of twice for every passage.**

### Fixed

- After five searches on one connection, Postgres reuses one plan for the statement that re-scores the top passages. That plan converted the whole question vector (about 30 KB of text) from text two times for each passage. The statement now converts it once and sends it once, so the server does much less work per search and a remote client uploads half as much for this step. The scores are the same.
