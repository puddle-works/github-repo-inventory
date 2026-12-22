# Change plan: repo-inventory, for another request

Request: GitHub repo, branch and backlog snapshot across an owner (version 2)

http://127.0.0.1:3002/requests/c4be858e-ebf0-4d93-a527-d4bd820e03d2

repo-inventory is already built. This request changes it; it does not replace it, and everything the app does for the requests before this one must keep working.

## What the request asks for

Problem: To get a picture of a GitHub owner's repos I list them with gh repo list, then for each I look up the default branch, branch heads, recent commits, open issues and PRs and TODO items by hand, sometimes cloning them to count commits and files. Doing it across puddle-works or octo-org takes a long loop of commands.

Desired outcome: A new version of @puddleworks/repo-inventory with a second read-only method that, for one repo or every repo of an owner, reads GitHub and records a typed snapshot: default branch, branch heads (optionally only those whose names start with a given prefix), recent commits, commit count and first and last commit dates, open issue and PR counts and lists, and open TODO items. A second recipe answers "github inventory for puddle-works" without calling a model: each ask reads GitHub, stores a new snapshot and answers from it. Archived repos are in the snapshot but left out of the answer, which says how many there are. The extension's existing answer, "repo inventory for OWNER", stays as it is.

In scope:

- One repo (owner/name) or all repos of one owner, such as puddle-works or octo-org. The phrase covers a whole owner; one repo, and the branch prefix, are inputs of the method
- All of an owner's repos means those it owns that the caller's gh sign-in can see, forks and archived ones included
- Per repo: visibility, whether it is archived, description, default branch, and every branch's name and head SHA, optionally only branches whose names start with a prefix such as draft/ or revise/
- Per repo: the 10 most recent commits on the default branch, its commit count, and its first and last commit dates. A repo with no commits is recorded and shown as having none
- Per repo: exact counts of open issues and open PRs, and a list of each with number, title, created and updated dates. A list holds at most the 100 most recently updated, and the snapshot says when it was cut
- Per repo: unchecked items in TODO.md at the root of the default branch
- Storing each snapshot as swamp data and answering from the one just taken
- The answer: one line per repo that is not archived, then a line saying how many archived repos were left out, when there are any

Out of scope:

- Changing anything on GitHub: creating, deleting or restoring branches (#109, #124)
- Extension release and registry state (#99)
- Cloning repositories to disk: it reads through the GitHub API
- Triage or ranking of issues
- Changing the existing answer "repo inventory for OWNER"
- Showing branch names, issues, PRs, commits or TODO items in the phrase's answer: they are in the snapshot

Constraints:

- Read-only: it changes nothing but its own swamp data
- Answered without calling any model
- Uses the caller's existing gh sign-in; credentials are never recorded
- An answer is complete or not given: if GitHub fails or takes too long for the recipe's 10 seconds, the run fails, says why and stores no snapshot

Assumptions:

- The caller's gh sign-in can read the owner's repos, including private ones

## Acceptance criteria

- AC1: Asked "github inventory for puddle-works", it reads GitHub, stores a snapshot and answers one line per puddle-works repo that is not archived, with visibility, default branch, branch count, open issue and PR counts and the last commit date, then says how many archived repos were left out
- AC2: Exact open issue and PR counts match gh issue list and gh pr list for the same repo at the time of the snapshot
- AC3: With a branch prefix of draft/, only branches whose names start with draft/ are listed
- AC4: When the owner has no repos the caller can see, the answer is "No repositories found for that owner."
- AC5: It writes nothing outside swamp data and clones nothing
- AC6: The snapshot holds every repo the caller can see, archived ones included, each with its branch heads, recent commits, commit count, first and last commit dates, open issues and PRs, and unchecked TODO.md items
- AC7: Given one repo as owner/name, the snapshot holds only that repo
- AC8: Asked again, it reads GitHub again: a repo's new branch, issue or PR shows in the next answer
- AC9: When GitHub fails, does not answer in time or does not know the owner, the run fails with a message saying so, and no snapshot is stored
- AC10: Both agreed phrases answer within 10 seconds
- AC11: "repo inventory for" still answers as it did before

## Phrases to answer

- "github inventory for puddle-works": One line per puddle-works repo that is not archived: visibility, default branch, branch count, open issues and PRs, and last commit date. Then how many archived repos were left out.
- "github inventory for octo-org": The same for octo-org: one line per repo that is not archived, then how many archived repos were left out.

With nothing to show, the answer is: No repositories found for that owner.

## The app as it is

Purpose: For one GitHub owner, organisation or user, list every repo the gh login can see with its visibility, archived state, last push and description, and the name and version from the manifest.yaml on its default branch when there is one, newest push first.

Out of scope today:

- Branches, issues, PRs, commit history and TODOs (see #100)
- Release, CI and registry status (see #99)
- Cloning repos
- Creating or changing repos

## What it affects

- Agree with the user any change to the purpose, inputs, settings, output, out of scope or delivery in spec/app-spec.json; do not guess. Something this request puts in scope may be on the app's out-of-scope list today: agree taking it off.
- Write a test (or a manual check) for each acceptance criterion first. The reviewer maps them in spec/requests/c4be858e-ebf0-4d93-a527-d4bd820e03d2/acceptance.json; the requests before this one keep their own maps.
- A phrase needs a recipe that answers it: a recipe workflow of its own for a new method, listed in the manifest, or a wider pattern on one that is there. Readiness checks this request's phrases, and its build result reports the recipes that answer them.
- Update the app's section of CLAUDE.md (purpose, inputs, settings, out of scope) and the README to match.
- Keep repo-inventory.app-definition.json, at the repo's root, in step with the app's settings: it lists each one and whether it is secret, ships in the package (the manifest's additionalFiles), and readiness checks it against the type. An app built before app definitions has none: write it as docs/contracts/app-definition.md in the Factory says, and list it in additionalFiles.
- Bump the manifest's version.
- Change the finished code only where this request needs it; keep everything else as it is.
