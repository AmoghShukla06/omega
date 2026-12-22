# Omega tau2-bench & tau3 Policy-Verified Adapter

General Apache-2.0 integration adapter wiring Omega's policy-verified agent runtime
(pre-write verification, pre-reply verification, deterministic fact grounding, structured
policy compilation, and safe arithmetic/calendar tools) into `sierra-research/tau2-bench`.

## Modules

- `omega_agent.py`: `OmegaPolicyVerifiedAgent` implementing pre-write mutation gating,
  pre-reply evidence verification, and deterministic ID grounding checks.
- `fact_engine.py`: Deterministic fact-sheet builder and ID grounding checker over
  observed tool outputs.
- `calc_tools.py`: Safe AST-evaluated arithmetic and calendar/business-day calculators.
- `kb_compiler.py` & `kb_engine.py`: Structural policy compiler and hybrid BM25/dense
  knowledge-base retriever for `banking_knowledge` (tau3).
- `verdict_utils.py`: Verifier verdict parsing, reply audit triggers, and grounding helpers.
- `llm_router.py`: OpenRouter / OpenAI-compatible Chat Completions router with USD budget guard.
- `run_tau_official.py`: Checkpointed official `tau2-bench` runner producing native
  `tau2.data_model.simulation.Results` JSON artifacts.

## Configuration

Set `OPENROUTER_API_KEY` (and optionally `OMEGA_AGENT_BASE_URL` + `OMEGA_AGENT_API_KEY`
if routing agent/verifier calls to a custom OpenAI-compatible endpoint).

## Running Unit Tests

```bash
python3 -m pytest integrations/tau2/test_omega_tau2_harness.py
```
