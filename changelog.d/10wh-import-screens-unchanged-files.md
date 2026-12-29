**`gbrain import` of a folder finds the files that did not change in batches, so a repeated import far from its database takes seconds instead of minutes.**

### Fixed
- On a brain without managed persistence, `gbrain import <folder>` compared one file at a time: every file that was already stored cost about 20 database round trips and a transaction that locked its page and wrote nothing. The files are now compared 100 at a time, with 8 round trips for each 100 files and no page lock. A file that did change, or that the comparison cannot decide, is imported as before, and the counts, warnings and exit code are the same. An import of one or two files is unchanged.
