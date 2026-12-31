# Records tests/fixtures/autosaddler-random/runs.json from AutoSaddler V3 itself (`cdaab12`), for
# tests/workstream-optimizer-parity.test.mjs, which plays the same scripted scores and answers.
# Run with AutoSaddler installed: python record.py runs.json
import dataclasses, hashlib, json, re, sys, tempfile
from pathlib import Path
from autosaddler.v3.core import policies as P
from autosaddler.v3.core.domain import Case, Cost, Evaluation, ArtifactRef, Observation, canonical_json, sha256_digest
from autosaddler.v3.methods.autosaddler import autosaddler_recipe
from autosaddler.v3.orchestrator import Orchestrator
from autosaddler.v3.plugins.fake import FakeScenarioSettings, build_fake_components
from autosaddler.v3.prompting.models import SessionResult, Usage
from autosaddler.v3.providers.fake import PaidWorkLedger
from autosaddler.v3.storage.local import LocalRunStore

def chance(*parts):
    return int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:8], 16) / 2**32

class Interrupted(RuntimeError): pass

def answer(seed, kind, op, ctx):
    r = lambda *p: chance(seed, op, *p)
    ids = ctx.get("candidate_ids", [])
    if kind == "evolve":
        first = ids[int(r("parent") * len(ids))]
        out = {"parent_ids": [first], "component_sources": {}, "rationale": "picked"}
        others = [i for i in ids if i != first]
        if others and r("compose") < 0.4:
            other = others[int(r("other") * len(others))]
            out = {"parent_ids": [first, other], "component_sources": {"a": other}, "rationale": "combined"}
        if r("bad") < 0.15: out["parent_ids"] = ["sha256:unknown"]
        return out
    if kind == "diagnose_patch":
        x = r("shape")
        updates = {"a": f"a{int(r('a') * 5)}\nshared\nline"} if x < 0.5 else {"b": f"b{int(r('b') * 5)}"} if x < 0.85 else {} if x < 0.93 else {"c": "unknown"}
        return {"updates": updates, "diagnosis": "because"}
    cited = ctx["train_case_ids"][:1] if r("bad") < 0.7 else ["dev-1"]
    return {"lessons": [{"scope": "global", "statement": "learned", "evidence_case_ids": cited}]}

def run_one(seed, run_dir):
    ntrain, ndev = 3 + seed % 4, 2 + seed % 2
    batch, reps, iters = 2 + seed % 2, 1 + seed % 3, 4 + seed % 3
    baseline = {"a": "a-start\nshared", "b": "b-start"}
    strength = lambda c: 0.25 + 0.6 * chance(seed, "strength", c["a"], c["b"])
    interrupt = int(chance(seed, "stop") * 150) + 5 if seed % 2 else None
    results = []
    for stop in ([interrupt, None] if interrupt else [None]):
        count = 0
        def hook(event):
            nonlocal count
            count += 1
            if count == stop: raise Interrupted()
        store = LocalRunStore(run_dir=run_dir, run_id=f"random-{seed}", transition_hook=hook)
        store.initialize(resolved_config={}, resolved_entities={})
        scenario = build_fake_components(settings=FakeScenarioSettings(baseline=baseline, target_component="a", improved_text="x",
            train_case_ids=tuple(f"train-{i}" for i in range(ntrain)), development_case_ids=tuple(f"dev-{i}" for i in range(ndev))),
            run_dir=run_dir, store=store, ledger=PaidWorkLedger(run_dir / "audit.jsonl"))
        space = scenario.harness_space
        class Eval:
            fingerprint = "scripted"
            async def evaluate(self, candidate, cases, context):
                parts = space._load(candidate.candidate_id); obs = []
                for case in cases:
                    for rep in range(context.repetitions):
                        done = context.attempt_sink.completed(candidate_id=candidate.candidate_id, case_id=case.case_id, repetition=rep)
                        if done: obs.append(done); continue
                        aid, n = context.attempt_sink.start(candidate_id=candidate.candidate_id, case_id=case.case_id, repetition=rep)
                        ok = chance(seed, context.operation_id, case.case_id, rep) < strength(parts)
                        o = Observation.create(candidate_id=candidate.candidate_id, case_id=case.case_id, split=case.split, repetition=rep,
                            disposition="success" if ok else "task_failure", score=1.0 if ok else 0.0, evaluator_fingerprint="scripted", attempts=n, cost=Cost(rollouts=1))
                        context.attempt_sink.complete(aid, o, Cost(rollouts=1)); obs.append(o)
                eid = sha256_digest(context.operation_id)
                prefix = {"train": "evaluations", "development": "quarantine/dev"}[context.split]
                return Evaluation(evaluation_id=eid, candidate_id=candidate.candidate_id, split=context.split, purpose=context.purpose, iteration=context.iteration,
                    requested_case_ids=tuple(c.case_id for c in cases), observations=tuple(obs), artifact_dir=ArtifactRef(uri=f"{prefix}/{eid[7:]}", kind="evaluation-directory"))
        pack = scenario.prompt_pack
        class Pack:
            def session(self, kind, ctx):
                return dataclasses.replace(pack.session(kind, ctx), output_schema={"type": "object"}, workspace_files={"ctx.json": canonical_json(ctx)})
        class Provider:
            async def run(self, request):
                out = answer(seed, request.spec.kind, request.operation_id, json.loads(request.spec.workspace_files["ctx.json"]))
                return SessionResult(status="completed", structured_output=out, raw_response=canonical_json(out), tool_calls=(), usage=(Usage(input_tokens=5, output_tokens=3),), cost=Cost(sessions=1))
        Provider.__name__ = "Scripted"
        scenario = dataclasses.replace(scenario, evaluator=Eval(), prompt_pack=Pack(), evaluation_repetitions=reps)
        pol = P.PolicyBundle(task_selection=P.EpochShuffledTaskSelectionPolicy(batch_size=batch, seed=seed), gate=P.MatchedValidStrictImprovement(),
            development=P.FullOnAcceptDevelopment(), final_selection=P.MeanDevelopmentRanking(tie_break="earliest" if seed % 2 else "latest"), budget=P.BudgetPolicy(max_rollouts=40 + 10 * (seed % 5), max_iterations=iters))
        try:
            res = Orchestrator(store=store, scenario=scenario, provider=Provider(), recipe=autosaddler_recipe(pol), budget=pol.budget,
                session_timeouts={"evolve": 30, "diagnose_patch": 30, "reflect": 30}).run()
            results.append({"selected": res.selected_candidate_id, "development_score": res.development_score, "iterations": res.iterations})
        except Interrupted: results.append("interrupted")
        except Exception as e: results.append(type(e).__name__)
    return results, store.events()

def comparable(v):
    if isinstance(v, (list, tuple)): return [comparable(i) for i in v]
    if isinstance(v, float) and v.is_integer(): return int(v)
    if not hasattr(v, "items"): return v
    art = isinstance(v.get("uri"), str) and v.get("kind") != "component-map"
    return {k: comparable(i) for k, i in v.items() if k not in ("wall_seconds", "run_invocation_id") and not (art and k in ("sha256", "bytes"))}

runs = []
for seed in range(40):
    with tempfile.TemporaryDirectory() as d: results, events = run_one(seed, Path(d))
    rows = [[e.event_type, re.sub(r"(:run:)[0-9a-f]{32}(:)", r"\1<invocation>\2", e.operation_id), comparable(e.payload)] for e in events]
    rows = [r for r in rows if r[0] not in ("RunFailed",)]
    outcomes = [e.payload["outcome"] for e in events if e.event_type == "IterationCompleted"]
    runs.append({"seed": seed, "results": json.loads(json.dumps(comparable(results))), "outcomes": outcomes, "events": len(rows), "digest": hashlib.sha256(canonical_json(rows).encode()).hexdigest()})
Path(sys.argv[1]).write_text("[\n" + ",\n".join("  " + json.dumps(r) for r in runs) + "\n]\n")
from collections import Counter
print(Counter(o for r in runs for o in r["outcomes"]), Counter(str(x) if isinstance(x, str) else "ok" for r in runs for x in r["results"]))
