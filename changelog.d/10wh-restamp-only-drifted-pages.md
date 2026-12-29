**The maintenance step that repairs outdated embedding marks no longer spends its time on pages that are already right.**

### Fixed
- The embed phase first looks for pages whose embedding signature is missing or names another model although their vectors are current. It read `pages` 500 rows at a time and saved its place after each step, so a brain with 90,000 correct pages needed 200 database round trips a run, and over a slow connection the 15-second limit stopped it before the run was done. A step now passes up to 5,000 pages and ends at the 500th page that may need a repair: 20 round trips for the same 50,000 pages. The same pages are repaired, and the limits per run stay as they were.

### To take advantage
- Nothing to do after upgrading.
