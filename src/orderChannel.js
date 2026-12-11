// Called only by trusted creation handlers, never with request body values.
export function orderChannelFor(workflow) {
  if (workflow === "website-checkout") return "Online";
  if (workflow === "admin-order") return "Offline"; // Reserved; no creation API yet.
  throw new Error("Unknown order creation workflow");
}
export function orderChannelDetails(value) {
  const channel = ["Online", "Offline"].includes(value) ? value : "Unverified";
  const orderSource =
    channel === "Online" ? "Website" : channel === "Offline" ? "Admin" : null;
  return {
    channel,
    orderSource,
    channelLabel: orderSource ? `${channel} / ${orderSource}` : "Unverified",
  };
}
