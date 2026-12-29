**A search finds the saved facts that match it much faster on a brain with many facts.**

### Fixed
- `search` and `query` look for saved facts that share the question's words. On a brain with more than 100,000 facts this read took about 0.4 seconds on average and more than a second for long questions, because it built the searchable text of every fact that shared even one word. It now reads the keyword index once per word and looks only at the facts that hold enough of the words. The facts returned, their order and who may read them stay the same.
- A search with a cutoff date no longer takes several seconds in that same step.
