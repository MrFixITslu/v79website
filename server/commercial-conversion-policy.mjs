// New Hub portal conversions always require the durable authority receipt.
// The Hub alone may issue a new commitment; when its pilot is off it can
// return an exact existing commitment but refuses new commitments.
export function requiresDurableCommitment(reference, prior, enabled) {
  return typeof reference === 'string' && reference.startsWith('hub-portal:') &&
    (enabled === true || Boolean(prior?.commitmentId) || !prior?.payload);
}
export function allowsNewConversionDelivery(reference, handoff) {
  return typeof reference === 'string' &&
    (!reference.startsWith('hub-portal:') || handoff?.state === 'committed');
}
