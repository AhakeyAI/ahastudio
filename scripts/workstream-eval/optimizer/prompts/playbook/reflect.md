# Playbook Reflection Contract (Plugin-specific)

Read `.autosaddler/session_context.json` for the change that was tried, its
diagnosis, the scores of each training case before and after, whether the
change was kept and why, and development scores when available. The two
playbooks are in `.autosaddler/history/candidates/`.

Return up to three lessons, or none when the measurements support none. Each
says what wording or kind of step helped or hurt which behavior, and how sure
that is, given how few runs there are. `evidence_case_ids` may contain only
training case IDs supplied in the current context.
