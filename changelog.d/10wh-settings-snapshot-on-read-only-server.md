**A read-only server answers the memory hook of every prompt in a little over half the time.**

### Fixed
- `gbrain serve --access read-only` reads the settings once per request. It read them one key at a time, about 20 round trips for a prompt, because the snapshot a request takes was never recognized through the read-only view of the database. A changed setting is seen by the next request, as on a server that can write, and the read-only view still refuses every write.
- The turn context of a prompt sends the reads that do not need each other together: page names beside aliases, the check for closed sources beside the settings, and the withdrawals of all shown pages at once instead of page after page. What it shows is the same, and a withdrawn fact, a page under the trust floor or a closed source stays out as before.
