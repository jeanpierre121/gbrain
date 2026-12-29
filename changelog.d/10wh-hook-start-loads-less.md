**The memory hook that runs on every prompt starts in about a quarter of the time when gbrain runs from source, and in about two thirds of the time as a compiled program.**

### Fixed
- `gbrain hook user-prompt`, `session-start`, `stop` and `session-end` load the 264 modules they use instead of 2,020. The command no longer goes through the full command dispatcher, and four imports that pulled in the database engines, the migrations and the git commit code for one constant or one function are gone. What the hook prints, records and sends is the same.
- On a thin client, session start now starts the background refresh of the served agent policy that it was meant to start. Before, the hook could end while that code was still loading.
