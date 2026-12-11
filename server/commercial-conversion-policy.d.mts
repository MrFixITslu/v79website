export function requiresDurableCommitment(
  reference: unknown,
  prior: { commitmentId?: unknown; payload?: unknown } | null | undefined,
  enabled: boolean,
): boolean;

export function allowsNewConversionDelivery(
  reference: unknown,
  handoff: { state?: string } | null | undefined,
): boolean;
