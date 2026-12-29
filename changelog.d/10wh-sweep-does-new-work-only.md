**The background maintenance sweep finishes new work instead of repeating old work, and costs the database far less.**

### Fixed
- The maintenance sweep of `gbrain serve` and `gbrain sweep --once` takes the recent pages whose `## Facts` table changed since their last reconcile. Before, every sweep took the same newest pages again, so on a brain with more recent pages than one batch the older ones never got their turn.
- Before it reconciles a page, the sweep no longer reads every unfenced fact and every reused page name of the brain to learn that there is nothing to do. On a brain without a local folder this spent most of the sweep's time budget.
- Several agents that start at the same time no longer extract the links of the same pages at once. One sweep does it at a time. The others wait up to 3 seconds for their turn and take only the pages that are left, or report `links_timeline_busy`, so saving such a page does not wait for all of them.
- A fact row that someone changes directly in the database is still put back by the sweep, and so are the rows of a page that lost all of them. A single row that is deleted, added, moved to another page or detached from its page there no longer is: run `gbrain dream --phase extract_facts`, or change the page text and save it. Saving the same text again repairs nothing.
