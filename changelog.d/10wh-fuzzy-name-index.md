**Finding a page by an inexact name written in Latin letters reads only the pages with a close name, not every page in the brain.**

### Fixed
- When a person or company is written differently from their page title ("Example, Alice" for the page "Alice Example"),
  the fuzzy name lookup compared the lowercased title, which the trigram index on titles cannot serve, so each lookup
  read every page of the source. It now uses that index. The ranking is unchanged and it finds the same pages, except in
  rare letter cases: on a Postgres database with ICU language rules, a title with a Turkish capital `İ`, or with a Greek
  word that ends in a capital `Σ`, can be missed when the reference writes the name in another form. An exact name still
  matches. A name without Latin letters or digits still reads every page of the source, as before.
