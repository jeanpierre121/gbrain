**A chat in Claude Code now reads a long search reply whole, instead of a 2 KB preview of it.**

### Fixed
- Claude Code gives the model only a 2 KB preview of a tool reply over 50,000 characters, unless the tool declares a larger size. `search`, `query`, `recall`, `get_page` and `search_exact` now declare 200,000 characters. The replies are the same as before; a chat that got a preview now reads the whole reply, which takes more of its context. A smaller `limit` keeps a reply short, and so does `snippet_chars` on the full surface. An agent sees the new size after it reconnects.
