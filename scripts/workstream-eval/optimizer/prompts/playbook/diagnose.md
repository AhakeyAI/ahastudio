# Playbook Mutation Task (Plugin-specific)

Read these files, in this order:

1. `.autosaddler/history/manifest.json` and the files it points to. A round's
   `failed_checks_before` and `failed_checks_after` show what an earlier change
   fixed and what it broke, run by run; trust them over a lesson that guesses;
2. `.autosaddler/training_evidence.json`: every run of the training batch, the
   checks it failed, and the path of its transcript;
3. the transcripts, of failed runs and of runs of the same case that passed;
4. `.autosaddler/orchestrator_instructions.md`: everything the Orchestrator was
   told, with the current playbook at the end.

In a transcript `>>>` starts a turn, `[host] Tool {...}` is a tool call the
Orchestrator made to the app, and `<<<` is what it told the person.

The current playbook is in `.autosaddler/playbook.md`. Do not edit any file.
Return the complete new playbook as `updates.playbook_md`, unchanged except for
the steps you mean to change, and the causal `diagnosis` that explains why this
wording changes what the Orchestrator does. If no wording of the steps can
plausibly fix the failures, return an empty `updates` object and say why.
Before returning, check the new text against every rule in the system context.
