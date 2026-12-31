# Playbook Selection Contract (Plugin-specific)

Read `.autosaddler/session_context.json` for the accepted candidate IDs and
`.autosaddler/history/` for what each one says and how it was measured. Each
`.autosaddler/history/candidates/*.json` holds the whole playbook.

There is a single component, so combining candidates is never useful: return
exactly one ID in `parent_ids` and an empty `component_sources`. Scores come
from few runs and vary by chance. Prefer the original unless another
candidate's advantage is supported by its measurements.
