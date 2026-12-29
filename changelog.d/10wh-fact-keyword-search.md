**Searching saved facts by their words takes about a third of the database time on a large brain.**

### Fixed
- `query` and `recall` rank every saved fact that holds any searched word, and they parsed the text of each one again for every check. Now each text is parsed once after the match, and only ids and ranks are sorted. The facts found and their order are the same. On a brain with more than 100,000 facts, this step went from 760 ms to 250 ms on average over 140 questions.
