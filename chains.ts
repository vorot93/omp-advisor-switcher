import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";

const modelId = /^[^\s/#]+\/[^\s#]+$/;

function mapping(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path}: expected a mapping`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string): unknown[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value) || !value.length) throw new Error(`${path}: expected a model or nonempty list`);
  return value;
}

export function effortOf(candidate: string) {
  const suffix = candidate.indexOf("#");
  if (suffix === -1) return undefined;
  const value = candidate.slice(suffix + 1);
  return THINKING_EFFORTS.find(effort => effort === value);
}

export function parseChains(input: unknown): Map<string, string[][]> {
  const result = new Map<string, string[][]>();
  if (input === undefined) return result;
  const options = mapping(input, "advisorSwitcher");
  for (const key of Object.keys(options)) {
    if (key !== "chains") throw new Error(`advisorSwitcher.${key}: unknown option`);
  }
  if (options.chains === undefined) return result;
  const chains = mapping(options.chains, "advisorSwitcher.chains");
  for (const [writer, chain] of Object.entries(chains)) {
    const path = `advisorSwitcher.chains.${writer}`;
    if (!modelId.test(writer)) throw new Error(`${path}: expected provider/model without an effort`);
    result.set(writer, list(chain, path).map((slot, index) => {
      const slotPath = `${path}[${index}]`;
      const seen = new Set<string>();
      return list(slot, slotPath).map((candidate, position) => {
        const at = `${slotPath}[${position}]`;
        if (typeof candidate !== "string" || !modelId.test(candidate.split("#", 1)[0]) ||
            (candidate.includes("#") && !effortOf(candidate))) {
          throw new Error(`${at}: expected provider/model with optional #effort`);
        }
        if (seen.has(candidate)) throw new Error(`${at}: duplicate candidate ${candidate}`);
        seen.add(candidate);
        return candidate;
      });
    }));
  }
  return result;
}
