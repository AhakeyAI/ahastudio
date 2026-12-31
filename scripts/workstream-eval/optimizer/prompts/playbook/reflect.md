# Playbook Reflection Contract (Plugin-specific)

Read `.autosaddler/session_context.json` for the change that was tried, its
diagnosis, the scores of each training case before and after, whether the
change was kept and why, and development scores when available. The two
playbooks are in `.autosaddler/history/candidates/`.

`.autosaddler/training_evidence.json` lists every training run of this round,
`before` and `after` the change, with the checks it failed and the path of its
transcript. Compare what failed before with what failed after. A score that did
not move can hide a change that fixed one failure and caused another: say which
part worked and what got in its way, so that the next round can keep the first
and repair the second.

Return up to three lessons, or none when the measurements support none. Each
says what wording or kind of step helped or hurt which behavior, and how sure
that is, given how few runs there are. `evidence_case_ids` may contain only
training case IDs supplied in the current context.
