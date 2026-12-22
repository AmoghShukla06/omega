# Copyright 2026 Future AGI. Licensed under the Apache License, Version 2.0.
"""General-purpose tool-contract runtime primitives for BFCL and OpenAI-compatible tool callers."""

from .omega_tool_harness import (
    DEFAULT_MAX_TOOL_OUTPUT_CHARS,
    OMEGA_MEMORY_QUERY_CONTRACT,
    OMEGA_MEMORY_WRITE_CONTRACT,
    OMEGA_MULTI_TURN_CONTRACT,
    OMEGA_SINGLE_TURN_CONTRACT,
    OMEGA_WEB_RESEARCH_CONTRACT,
    GoalFrame,
    OmegaAntiThrashGuard,
    OmegaExecutionLedger,
    OmegaGoalStack,
    OmegaHarnessSession,
    OmegaToolContractValidator,
    clip_tool_output,
    detect_tool_execution_error,
    detect_tool_surface,
    merge_system_prompt,
    omega_failure_signature,
    omega_jaccard,
)

__all__ = [
    "DEFAULT_MAX_TOOL_OUTPUT_CHARS",
    "OMEGA_MEMORY_QUERY_CONTRACT",
    "OMEGA_MEMORY_WRITE_CONTRACT",
    "OMEGA_MULTI_TURN_CONTRACT",
    "OMEGA_SINGLE_TURN_CONTRACT",
    "OMEGA_WEB_RESEARCH_CONTRACT",
    "GoalFrame",
    "OmegaAntiThrashGuard",
    "OmegaExecutionLedger",
    "OmegaGoalStack",
    "OmegaHarnessSession",
    "OmegaToolContractValidator",
    "clip_tool_output",
    "detect_tool_execution_error",
    "detect_tool_surface",
    "merge_system_prompt",
    "omega_failure_signature",
    "omega_jaccard",
]
