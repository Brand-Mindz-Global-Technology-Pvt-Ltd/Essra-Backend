// Called only by trusted creation handlers, never with request body values.
export function orderChannelFor(workflow) {
  if (workflow === "website-checkout") return "Online";
  if (workflow === "admin-order") return "Manual";
  throw new Error("Unknown order creation workflow");
}
export function orderChannelDetails(value) {
  const channel = ["Online", "Manual", "Others"].includes(value) ? value : "Others";
  const orderSource =
    channel === "Online" ? "Website" : channel === "Manual" ? "Admin" : null;
  return {
    channel,
    orderSource,
    channelLabel: channel,
  };
}
