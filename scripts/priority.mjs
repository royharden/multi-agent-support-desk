// Adapter for the scoped priority tools. Transport and token stay with the caller.
export async function requestHigh(call, ticket_id) {
  const ticket = await call("read_ticket", {ticket_id});
  if (ticket?.outcome !== "ok" || ticket.ticket_id !== ticket_id || !Number.isInteger(ticket.version)) throw Error("ticket unavailable");
  const pending = await call("request_priority", {ticket_id, priority:"high", version:ticket.version});
  if (pending?.outcome !== "pending" || !pending.request_id) throw Error("no pending request");
  const result = await call("get_receipt", {request_id: pending.request_id});
  const r = result?.receipt;
  return result?.outcome === "ok" && r?.request_id === pending.request_id &&
    r.ticket_id === ticket_id && r.priority === "high" && r.state === "approved" &&
    Boolean(r.reviewer && r.decided_at);
}
