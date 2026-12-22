/** Deterministic roles for a host-provided society roster. */

import type { SocietyCandidate, SocietyRole } from "./society-emergence.js";

const MAX_ROLE_NAME_CHARS = 64;
const MAX_ROLE_DESCRIPTION_CHARS = 220;

/**
 * Gives each roster member one role described by its own capabilities.
 *
 * Named teams already provide the members and their capabilities, so asking a
 * model to propose roles before the planner runs only adds a serial round trip.
 * Keeping this derivation deterministic also lets the capability bidder seat
 * each member locally without another model call.
 */
export function deriveRosterRolesFromCandidates(
  candidates: readonly SocietyCandidate[],
): readonly SocietyRole[] {
  const usedNames = new Set<string>();
  return candidates.map((candidate) => {
    const baseName = (candidate.name.trim() || candidate.id).slice(0, MAX_ROLE_NAME_CHARS);
    let name = baseName;
    if (usedNames.has(name.toLowerCase())) {
      name = `${baseName.slice(0, Math.max(1, MAX_ROLE_NAME_CHARS - candidate.id.length - 3))} (${candidate.id})`;
    }
    usedNames.add(name.toLowerCase());
    const description = candidate.capabilities.replace(/\s+/g, " ").trim();
    return {
      name,
      description:
        description.length > MAX_ROLE_DESCRIPTION_CHARS
          ? `${description.slice(0, MAX_ROLE_DESCRIPTION_CHARS - 3)}...`
          : description,
      required: false,
    };
  });
}
