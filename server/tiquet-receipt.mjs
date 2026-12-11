// Match the versioned Tiquet approved-conversion acknowledgement.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isVerifiedTiquetReceipt(status, expectedEventId, body) {
  if (typeof expectedEventId !== 'string' || !expectedEventId.startsWith('v79-crm-') ||
      !UUID.test(expectedEventId.slice(8))) return false;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      body.success !== true || body.eventId !== expectedEventId) return false;
  if (typeof body.jobId !== 'string' || !UUID.test(body.jobId) ||
      typeof body.clientId !== 'string' || !UUID.test(body.clientId)) return false;
  return (status === 201 && body.action === 'created') ||
         (status === 200 && body.action === 'already_processed');
}
