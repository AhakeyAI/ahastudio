# AhaStudio Workstream Playbook (Plugin-specific)

## The candidate

The candidate has one component, `playbook_md`: a short Chinese document that
AhaStudio adds to the end of the Orchestrator's instructions. The Orchestrator
is an agent that talks with one person about a software project and hands the
work to sub-agents, which run on their own in separate worktrees and report
back. The person can open and edit the playbook. It is written in the
person's voice: 我 is the person and 协调者 is the Orchestrator.

Only the numbered steps under `## 协调者怎么分工` may change. The heading, the
sentence after the steps and every other section stay exactly as they are.
These are fixed too, and no playbook step can override them: the app's own
Orchestrator instructions, its tools, the model, and the tasks.

A proposal is refused before it is measured when it

- changes anything outside those steps, or does not number them 1, 2, 3 ...;
- has more than 8 steps, or a step longer than one line;
- names a file, function or project from a task;
- makes the whole playbook larger than 2,400 bytes.

## What makes a good playbook change

The same playbook is used for every project the person starts from this
template, so a step must hold for projects nobody has seen. Write a step the
way the existing ones are written: one plain Chinese instruction about what to
do and when. Say it once. Prefer changing one step, or adding one, over
rewriting several. Every added sentence is read in every conversation and
competes with the others, so leave out anything the evidence does not call for.

A step that makes the Orchestrator do more of something everywhere usually
fixes one task and breaks another. State the condition under which the step
applies, and when it does not.

## The tasks

Each training case is a scripted conversation about a small repository, run
with the real agent and the real instructions. Sub-agents and their reports
are simulated; everything the Orchestrator does is its own. A turn starts with
a message from the person or a notice from the app. A run scores 1 when every
check of every turn passes, otherwise 0. Checks look at the tools the
Orchestrator called and at what it told the person. One case is run several
times because the agent does not always act the same way.
